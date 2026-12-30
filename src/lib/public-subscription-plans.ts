import { isIP } from 'node:net'
import { prisma } from '@/lib/db'
import { SUBSCRIPTION_BENEFITS } from '@/lib/subscription-benefits'

// Lógica de GET /api/public/subscription-plans (HS-20). La consume el agente de
// n8n, que necesita distinguir un fallo de una respuesta válida: aquí nunca se
// devuelven planes de fallback ni una lista vacía con 200.

const CACHE_TTL_MS = 300_000
const RATE_LIMIT_MAX = 60
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_IPS = 5_000
const DEFAULT_BASE_URL = 'https://comunidad.happysapiens.co'

type PublicPlanRow = {
  slug: string
  title: string
  price: { toNumber(): number }
  currency: string
  isActive: boolean
}

export type PublicSubscriptionPlan = {
  id: string
  slug: string
  nombre: string
  productos_incluidos: string[]
  precio_mensual: number
  moneda: string
  url_suscripcion: string
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  // Sin esto, un cliente en navegador no puede leer Retry-After en un 429.
  'Access-Control-Expose-Headers': 'Retry-After',
}

// Consulta propia, separada de getSubscriptionPlans (/subscribe): lee solo las
// columnas públicas y propaga los errores en vez de usar planes de fallback.
export async function loadPublicPlanRows(): Promise<PublicPlanRow[]> {
  return prisma.subscriptionPlanConfig.findMany({
    select: { slug: true, title: true, price: true, currency: true, isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { slug: 'asc' }],
  })
}

// Identifica el commit desplegado en un preview. Sin HS_PREVIEW_COMMIT (o si no
// es un SHA) no se envía el header.
function getDeployHeaders(): Record<string, string> {
  const commit = process.env.HS_PREVIEW_COMMIT
  return commit && /^[0-9a-f]{7,40}$/i.test(commit) ? { 'X-Deploy-Commit': commit } : {}
}

function errorResponse(
  status: number,
  error: string,
  message: string,
  headers: Record<string, string> = {}
): Response {
  return Response.json(
    { error, message },
    {
      status,
      headers: {
        ...CORS_HEADERS,
        ...getDeployHeaders(),
        'Cache-Control': 'no-store',
        ...headers,
      },
    }
  )
}

// Solo se usa configuración del servidor, nunca Host / X-Forwarded-Host: la URL
// se cachea y se comparte, así que un header falsificado envenenaría la respuesta.
function getPublicBaseUrl(): string {
  const candidates = [
    process.env.NEXTAUTH_URL,
    process.env.AUTH_URL,
    process.env.NEXT_PUBLIC_APP_URL,
  ]
  for (const value of candidates) {
    if (!value || !URL.canParse(value)) continue
    const url = new URL(value)
    if (url.protocol === 'https:' && url.hostname !== 'localhost') return url.origin
  }
  return DEFAULT_BASE_URL
}

function toPublicPlan(row: PublicPlanRow, baseUrl: string): PublicSubscriptionPlan {
  return {
    id: row.slug,
    slug: row.slug,
    nombre: row.title,
    // No existe un campo de productos en la BD: son los beneficios que
    // /subscribe muestra para todos los planes.
    productos_incluidos: [...SUBSCRIPTION_BENEFITS],
    precio_mensual: row.price.toNumber(),
    moneda: row.currency,
    url_suscripcion: `${baseUrl}/subscribe?product=${encodeURIComponent(row.slug)}`,
  }
}

// Se lee un único header, el que escribe el proxy de cada entorno:
// - Netlify: x-nf-client-connection-ip.
// - EC2: x-real-ip. nginx DEBE sobrescribirlo con
//   `proxy_set_header X-Real-IP $remote_addr;`; si no, el cliente podría
//   inventarlo y evadir el límite.
// Si falta o no es una única IP válida, no se prueba con otro header (y nunca con
// X-Forwarded-For), porque ese valor podría controlarlo el cliente: todas esas
// peticiones comparten el límite de la clave 'unknown'.
function getClientIp(headers: Headers): string {
  const onNetlify = Boolean(process.env.NETLIFY || process.env.SITE_ID)
  const ip = headers.get(onNetlify ? 'x-nf-client-connection-ip' : 'x-real-ip')
  return ip && isIP(ip) ? ip : 'unknown'
}

// Ventana fija en memoria, por proceso. Devuelve los segundos de espera si se
// superó el límite, o null si la petición se permite.
function createRateLimiter() {
  const windows = new Map<string, { count: number; resetAt: number }>()

  return (key: string): number | null => {
    const now = Date.now()
    const current = windows.get(key)
    if (current && current.resetAt > now) {
      current.count++
      if (current.count <= RATE_LIMIT_MAX) return null
      return Math.ceil((current.resetAt - now) / 1000)
    }

    // Se borra antes de insertar para que el Map quede ordenado por inicio de
    // ventana: la primera entrada es siempre la más antigua.
    windows.delete(key)
    if (windows.size >= RATE_LIMIT_MAX_IPS) {
      const oldest = windows.keys().next()
      if (!oldest.done) windows.delete(oldest.value)
    }
    windows.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS })
    return null
  }
}

// Caché propia en lugar de unstable_cache: esta última sirve el dato vencido
// mientras la revalidación falle, y ocultaría una caída de la BD sin límite de
// tiempo. Aquí el dato vence de verdad a los 300 s y los fallos no se guardan.
function createPlansCache(loadRows: () => Promise<PublicPlanRow[]>) {
  let cached: { plans: PublicSubscriptionPlan[]; expiresAt: number } | null = null
  let pending: Promise<{ plans: PublicSubscriptionPlan[]; expiresAt: number }> | null = null

  async function load() {
    const active = (await loadRows()).filter((row) => row.isActive)
    if (active.length === 0) throw new Error('No hay planes de suscripción activos')
    const baseUrl = getPublicBaseUrl()
    cached = {
      plans: active.map((row) => toPublicPlan(row, baseUrl)),
      expiresAt: Date.now() + CACHE_TTL_MS,
    }
    return cached
  }

  return async () => {
    if (cached && cached.expiresAt > Date.now()) return cached
    // Las peticiones concurrentes comparten una sola consulta.
    pending ??= load().finally(() => {
      pending = null
    })
    return pending
  }
}

export function createSubscriptionPlansGetHandler(loadRows: () => Promise<PublicPlanRow[]>) {
  const checkRateLimit = createRateLimiter()
  const getPlans = createPlansCache(loadRows)

  return async function GET(request: Request): Promise<Response> {
    const retryAfter = checkRateLimit(getClientIp(request.headers))
    if (retryAfter !== null) {
      return errorResponse(
        429,
        'rate_limited',
        'Demasiadas solicitudes. Intenta de nuevo más tarde.',
        { 'Retry-After': String(retryAfter) }
      )
    }

    try {
      const { plans, expiresAt } = await getPlans()
      // Se anuncia el tiempo restante, no 300 fijo, para que la caché del CDN no
      // se sume a la del proceso.
      const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
      return Response.json(
        { plans },
        {
          headers: {
            ...CORS_HEADERS,
            ...getDeployHeaders(),
            'Cache-Control': `public, max-age=${maxAge}, s-maxage=${maxAge}`,
          },
        }
      )
    } catch (err) {
      console.error('GET /api/public/subscription-plans:', err)
      return errorResponse(
        503,
        'plans_unavailable',
        'Los planes de suscripción no están disponibles en este momento.'
      )
    }
  }
}

export function subscriptionPlansOptions(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS_HEADERS,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  })
}

export function subscriptionPlansMethodNotAllowed(): Response {
  return errorResponse(405, 'method_not_allowed', 'Método no permitido.', {
    Allow: 'GET, HEAD, OPTIONS',
  })
}

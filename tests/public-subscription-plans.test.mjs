// Prueba la ruta real con un Prisma falso (src/lib/db.ts reutiliza
// globalThis.prisma si existe). Requiere Node >= 22.18 (type stripping).
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { afterEach, beforeEach, mock, test } from 'node:test'

const SRC = new URL('../src/', import.meta.url)

// Resuelve el alias "@/*" de tsconfig, que Node no conoce.
registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier.startsWith('@/')
      ? nextResolve(new URL(`${specifier.slice(2)}.ts`, SRC).href, context)
      : nextResolve(specifier, context)
  },
})

process.env.MERCADOPAGO_ACCESS_TOKEN = 'test'

const findMany = mock.fn()
globalThis.prisma = { subscriptionPlanConfig: { findMany } }

const { getActiveSubscriptionPlans } = await import('@/lib/mercadopago')

const ENV_KEYS = [
  'NEXTAUTH_URL',
  'AUTH_URL',
  'NEXT_PUBLIC_APP_URL',
  'NETLIFY',
  'SITE_ID',
  'HS_PREVIEW_COMMIT',
]
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))

const row = (slug, overrides = {}) => ({
  slug,
  title: `Plan ${slug}`,
  description: `Descripción ${slug}`,
  price: { toNumber: () => 159800 },
  currency: 'COP',
  taxExempt: true,
  isActive: true,
  shopifyVariantId: 'SHOPIFY-SECRET-1',
  shopifyFirstOrderVariantId: 'SHOPIFY-SECRET-2',
  ...overrides,
})

// El query string fuerza una instancia nueva: caché y rate limit vacíos.
let instance = 0
const loadRoute = () =>
  import(new URL(`app/api/public/subscription-plans/route.ts?i=${instance++}`, SRC).href)

const request = (headers = {}) =>
  new Request('http://attacker.example/api/public/subscription-plans', {
    headers: { 'x-real-ip': '203.0.113.1', ...headers },
  })

async function assertUnavailable(response) {
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  const body = await response.json()
  assert.deepEqual(Object.keys(body), ['error', 'message'])
  assert.equal(body.error, 'plans_unavailable')
  assert.doesNotMatch(JSON.stringify(body), /secret-host|activos/)
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  findMany.mock.resetCalls()
  findMany.mock.mockImplementation(async () => [row('happy-blend')])
  mock.method(console, 'error', () => {})
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
})

afterEach(() => {
  mock.timers.reset()
  console.error.mock.restore()
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key]
    else process.env[key] = originalEnv[key]
  }
})

test('200: solo los campos permitidos, sin ids de Shopify', async () => {
  const { GET } = await loadRoute()
  const response = await GET(request({ 'x-forwarded-host': 'evil.example' }))

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'public, max-age=300, s-maxage=300')
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.get('access-control-allow-credentials'), null)
  assert.deepEqual(await response.json(), {
    plans: [
      {
        id: 'happy-blend',
        slug: 'happy-blend',
        nombre: 'Plan happy-blend',
        productos_incluidos: [
          'Producto entregado mensualmente',
          'Acceso completo a la plataforma Happy Sapiens',
          'Cancela cuando quieras',
        ],
        precio_mensual: 159800,
        moneda: 'COP',
        url_suscripcion: 'https://comunidad.happysapiens.co/subscribe?product=happy-blend',
      },
    ],
  })
})

test('Prisma lee solo las columnas públicas, con el orden de siempre', async () => {
  const { GET } = await loadRoute()
  await GET(request())
  assert.deepEqual(findMany.mock.calls.map((call) => call.arguments), [
    [
      {
        select: { slug: true, title: true, price: true, currency: true, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { slug: 'asc' }],
      },
    ],
  ])
})

test('/subscribe muestra los beneficios del módulo compartido, sin copias propias', async () => {
  const { SUBSCRIPTION_BENEFITS } = await import('@/lib/subscription-benefits')
  const form = await readFile(
    new URL('components/subscription/subscription-form.tsx', SRC),
    'utf8'
  )
  assert.match(form, /SUBSCRIPTION_BENEFITS\.map\(/)
  for (const benefit of SUBSCRIPTION_BENEFITS) assert.ok(!form.includes(benefit), benefit)
})

test('X-Deploy-Commit: solo con HS_PREVIEW_COMMIT válido y sin cambiar el JSON', async () => {
  const sha = '38b0759aa11bb22cc33dd44ee55ff66778899001'
  const { GET } = await loadRoute()
  const base = await GET(request())
  assert.equal(base.headers.has('x-deploy-commit'), false)
  const body = await base.json()

  process.env.HS_PREVIEW_COMMIT = sha
  const preview = await GET(request())
  assert.equal(preview.headers.get('x-deploy-commit'), sha)
  assert.deepEqual(await preview.json(), body)

  // También en los errores, para saber qué commit está fallando.
  findMany.mock.mockImplementation(async () => [])
  const failed = await (await loadRoute()).GET(request())
  assert.equal(failed.headers.get('x-deploy-commit'), sha)
  await assertUnavailable(failed)

  for (const invalid of ['', 'no-es-sha', `${sha}\nX-Otro: 1`]) {
    process.env.HS_PREVIEW_COMMIT = invalid
    const response = await GET(request())
    assert.equal(response.status, 200)
    assert.equal(response.headers.has('x-deploy-commit'), false)
  }
})

test('solo devuelve planes activos y conserva el orden', async () => {
  findMany.mock.mockImplementation(async () => [
    row('b'),
    row('inactivo', { isActive: false }),
    row('a'),
  ])
  const { GET } = await loadRoute()
  const { plans } = await (await GET(request())).json()
  assert.deepEqual(plans.map((plan) => plan.id), ['b', 'a'])
})

test('url_suscripcion usa la URL configurada solo si es HTTPS', async () => {
  const urlFor = async (configured) => {
    process.env.NEXTAUTH_URL = configured
    const { GET } = await loadRoute()
    return (await (await GET(request())).json()).plans[0].url_suscripcion
  }
  assert.equal(
    await urlFor('https://staging.example/'),
    'https://staging.example/subscribe?product=happy-blend'
  )
  for (const invalid of ['http://localhost:3000', 'no-es-url']) {
    assert.equal(
      await urlFor(invalid),
      'https://comunidad.happysapiens.co/subscribe?product=happy-blend'
    )
  }
})

test('fallo de BD: 503 genérico, sin cachear, y se recupera', async () => {
  const { GET } = await loadRoute()
  findMany.mock.mockImplementation(async () => {
    throw new Error("Can't reach database server at secret-host:5432")
  })
  await assertUnavailable(await GET(request()))

  findMany.mock.mockImplementation(async () => [row('happy-on')])
  assert.equal((await GET(request())).status, 200)
})

test('tabla vacía o sin planes activos: 503, nunca lista vacía ni fallbacks', async () => {
  for (const rows of [[], [row('x', { isActive: false })]]) {
    findMany.mock.mockImplementation(async () => rows)
    const { GET } = await loadRoute()
    await assertUnavailable(await GET(request()))
  }
})

test('caché de 300 s: una sola consulta y no oculta un fallo al vencer', async () => {
  const { GET } = await loadRoute()
  await Promise.all([GET(request()), GET(request())])
  assert.equal(findMany.mock.callCount(), 1)

  findMany.mock.mockImplementation(async () => {
    throw new Error('db caída')
  })
  mock.timers.tick(299_000)
  const cached = await GET(request())
  assert.equal(cached.status, 200)
  assert.equal(cached.headers.get('cache-control'), 'public, max-age=1, s-maxage=1')
  assert.equal(findMany.mock.callCount(), 1)

  mock.timers.tick(1_000)
  await assertUnavailable(await GET(request()))
})

test('rate limit: 60/min por IP, 429 con Retry-After', async () => {
  const { GET } = await loadRoute()
  for (let i = 0; i < 60; i++) assert.equal((await GET(request())).status, 200)

  mock.timers.tick(20_000)
  const limited = await GET(request())
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '40')
  assert.equal(limited.headers.get('cache-control'), 'no-store')
  assert.equal((await limited.json()).error, 'rate_limited')

  assert.equal((await GET(request({ 'x-real-ip': '203.0.113.2' }))).status, 200)
  mock.timers.tick(40_000)
  assert.equal((await GET(request())).status, 200)
})

// Agota el límite variando los headers con `headersFor(i)` y devuelve el último status.
async function statusAfter61(headersFor) {
  const { GET } = await loadRoute()
  let response
  for (let i = 0; i <= 60; i++) {
    const headers = headersFor(i)
    response = await GET(new Request('http://localhost/', { headers }))
  }
  return response.status
}

// Valores que no son una única IP; undefined = header ausente.
const INVALID_IPS = [undefined, '', 'no-es-ip', '203.0.113.1, 203.0.113.2', '203.0.113.1:443']
const withHeader = (name, value) => (value === undefined ? {} : { [name]: value })

test('IP del cliente: rotar X-Forwarded-For no evade el límite', async () => {
  assert.equal(await statusAfter61((i) => ({ 'x-forwarded-for': `198.51.100.${i}` })), 429)
  assert.equal(
    await statusAfter61((i) => ({ 'x-forwarded-for': `203.0.113.1, 198.51.100.${i}` })),
    429
  )
})

test('IP del cliente (EC2): solo cuenta X-Real-IP, sin alternativas', async () => {
  for (const realIp of ['203.0.113.1', ...INVALID_IPS]) {
    const status = await statusAfter61((i) => ({
      ...withHeader('x-real-ip', realIp),
      'x-forwarded-for': `198.51.100.${i}`,
      'x-nf-client-connection-ip': `198.51.100.${i}`,
    }))
    assert.equal(status, 429, `x-real-ip: ${realIp}`)
  }
})

test('IP del cliente (Netlify): solo cuenta x-nf-client-connection-ip, sin alternativas', async () => {
  for (const envKey of ['NETLIFY', 'SITE_ID']) {
    process.env[envKey] = 'true'
    for (const nfIp of ['203.0.113.1', ...INVALID_IPS]) {
      const status = await statusAfter61((i) => ({
        ...withHeader('x-nf-client-connection-ip', nfIp),
        'x-real-ip': `198.51.100.${i}`,
        'x-forwarded-for': `198.51.100.${i}`,
      }))
      assert.equal(status, 429, `${envKey}, x-nf-client-connection-ip: ${nfIp}`)
    }
    delete process.env[envKey]
  }
})

test('IP del cliente: los valores inválidos o ausentes comparten un mismo límite', async () => {
  const status = await statusAfter61((i) =>
    withHeader('x-real-ip', i % 2 ? undefined : `198.51.100.${i}, 203.0.113.1`)
  )
  assert.equal(status, 429)
})

test('IP del cliente: cada IP legítima tiene su propio límite', async () => {
  for (const [env, header] of [
    [{}, 'x-real-ip'],
    [{ NETLIFY: 'true' }, 'x-nf-client-connection-ip'],
  ]) {
    Object.assign(process.env, env)
    const { GET } = await loadRoute()
    const get = (ip) => GET(new Request('http://localhost/', { headers: { [header]: ip } }))
    for (let i = 0; i < 60; i++) await get('203.0.113.1')
    assert.equal((await get('203.0.113.1')).status, 429)
    assert.equal((await get('203.0.113.2')).status, 200)
    assert.equal((await get('2001:db8::1')).status, 200)
  }
})

test('rate limit: la memoria está acotada a 5000 IPs', async () => {
  const { GET } = await loadRoute()
  for (let i = 0; i <= 60; i++) await GET(request())
  assert.equal((await GET(request())).status, 429)
  for (let i = 0; i < 5000; i++) {
    await GET(request({ 'x-real-ip': `10.0.${i >> 8}.${i & 255}` }))
  }
  // La entrada más antigua fue desalojada.
  assert.equal((await GET(request())).status, 200)
})

test('OPTIONS responde el preflight CORS', async () => {
  const { OPTIONS } = await loadRoute()
  const response = await OPTIONS()
  assert.equal(response.status, 204)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.get('access-control-allow-methods'), 'GET, OPTIONS')
  assert.equal(response.headers.get('access-control-allow-credentials'), null)
})

test('métodos de escritura: 405 JSON', async () => {
  const route = await loadRoute()
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const response = await route[method]()
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET, HEAD, OPTIONS')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal((await response.json()).error, 'method_not_allowed')
  }
  assert.equal(findMany.mock.callCount(), 0)
})

test('/subscribe sigue leyendo descripción, impuestos e ids de Shopify', async () => {
  const plans = await getActiveSubscriptionPlans()
  assert.deepEqual(plans, [
    {
      id: 'happy-blend',
      title: 'Plan happy-blend',
      description: 'Descripción happy-blend',
      price: 159800,
      currency: 'COP',
      taxExempt: true,
      isActive: true,
      shopifyVariantId: 'SHOPIFY-SECRET-1',
      shopifyFirstOrderVariantId: 'SHOPIFY-SECRET-2',
    },
  ])
  // Sin `select`: Prisma devuelve todas las columnas.
  assert.deepEqual(findMany.mock.calls[0].arguments, [
    { orderBy: [{ sortOrder: 'asc' }, { slug: 'asc' }] },
  ])
})

test('/subscribe conserva sus fallbacks ante fallo de BD o tabla vacía', async () => {
  const fallbackIds = ['happy-blend', 'happy-on', 'happy-off']
  findMany.mock.mockImplementation(async () => [])
  assert.deepEqual((await getActiveSubscriptionPlans()).map((p) => p.id), fallbackIds)
  findMany.mock.mockImplementation(async () => {
    throw new Error('db caída')
  })
  assert.deepEqual((await getActiveSubscriptionPlans()).map((p) => p.id), fallbackIds)
  // Con todos los planes inactivos, /subscribe sigue recibiendo una lista vacía.
  findMany.mock.mockImplementation(async () => [row('x', { isActive: false })])
  assert.deepEqual(await getActiveSubscriptionPlans(), [])
})

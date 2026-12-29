import { getSubscriptionPlansFromDb } from '@/lib/mercadopago'
import {
  createSubscriptionPlansGetHandler,
  subscriptionPlansMethodNotAllowed,
  subscriptionPlansOptions,
} from '@/lib/public-subscription-plans'

// Endpoint público de solo lectura (sin sesión). El rate limit lee headers, así
// que la ruta es dinámica; la caché de 300 s está en el handler.
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export const GET = createSubscriptionPlansGetHandler(getSubscriptionPlansFromDb)
export const OPTIONS = subscriptionPlansOptions

export const POST = subscriptionPlansMethodNotAllowed
export const PUT = subscriptionPlansMethodNotAllowed
export const PATCH = subscriptionPlansMethodNotAllowed
export const DELETE = subscriptionPlansMethodNotAllowed

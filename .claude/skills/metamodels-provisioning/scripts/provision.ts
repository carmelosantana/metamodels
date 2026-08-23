/**
 * Idempotent MetaModels provisioner: flock → paddock → fence → key, using the SAME services
 * the operator console uses (so validation + audit behave exactly like a human's clicks).
 * There is no REST API on the control-plane; this is the scriptable surface.
 *
 * Runs INSIDE the control-plane container (it ships the source + tsx, like `pnpm seed`).
 * The relative imports below resolve because it executes from the container's bin/ dir:
 *
 *   CP=metamodels-control-plane-1
 *   docker cp .claude/skills/metamodels-provisioning/scripts/provision.ts \
 *     "$CP":/app/apps/control-plane/bin/provision.ts
 *   docker exec -e OPERATOR_EMAIL=… -e OPERATOR_PASSWORD=… -e MM_BASE_URL=… (see below) \
 *     "$CP" sh -lc 'cd /app/apps/control-plane && pnpm exec tsx bin/provision.ts'
 *
 * Required env:
 *   OPERATOR_EMAIL, OPERATOR_PASSWORD   the seeded operator (used to resolve the actor)
 *   MM_FLOCK_NAME                       flock display name (idempotency key within the org)
 *   MM_BASE_URL                         upstream URL, reachable FROM the data-plane container
 *                                       (a LAN IP, never localhost)
 *   MM_PADDOCK_SLUG                     public /p/<slug> handle: [a-z0-9-], no lead/trail hyphen
 *   MM_KEY_NAME                         API-key name (idempotency key within the org)
 *
 * Optional env (with defaults):
 *   MM_BREED=ollama                     'ollama' | 'comfyui'
 *   MM_PADDOCK_NAME=<slug>              paddock display name
 *   MM_UPSTREAM_AUTH                    bearer token sent TO the upstream (default: none)
 *   MM_TLS_TRUST=0                      '1' to trust the upstream's TLS cert
 *   MM_ROUTES=chat,read                 ollama route classes: chat|generate|embed|read
 *                                       (mutate is never exposable)
 *   MM_MODELS                           comma list of allowed models; empty ⇒ any model
 *   MM_RATE=60/60                       "max/windowSec"
 *   MM_CONSTRAINT_JSON                  raw fence constraint JSON (escape hatch; overrides
 *                                       MM_ROUTES/MM_MODELS — use for comfyui/advanced fences)
 *   ROTATE_KEY=0                        '1' to revoke an existing key of this name and re-mint
 */
import { and, eq } from 'drizzle-orm'
import { apiKey, flock, paddock } from '@metamodels/schema'
import { getDb } from '../src/server/db'
import { seedAdmin } from '../src/server/seed'
import { saveFlock } from '../src/server/flocks-service'
import { savePaddock } from '../src/server/paddocks-service'
import { saveFence } from '../src/server/fences-service'
import { buildBreedRegistry } from '../src/server/flock-health'
import { createKey, revokeKey } from '../src/server/keys-service'

function req(name: string): string {
  const v = process.env[name]
  if (!v || !v.trim()) {
    console.error(`Missing required env ${name}. See the header of provision.ts for the full list.`)
    process.exit(1)
  }
  return v.trim()
}

function list(name: string): string[] {
  return (process.env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

async function main() {
  const email = req('OPERATOR_EMAIL')
  const password = req('OPERATOR_PASSWORD')

  const breed = process.env.MM_BREED?.trim() || 'ollama'
  const flockName = req('MM_FLOCK_NAME')
  const baseUrl = req('MM_BASE_URL')
  const slug = req('MM_PADDOCK_SLUG')
  const keyName = req('MM_KEY_NAME')
  const paddockName = process.env.MM_PADDOCK_NAME?.trim() || slug
  const upstreamAuth = process.env.MM_UPSTREAM_AUTH?.trim() || null
  const tlsTrust = process.env.MM_TLS_TRUST === '1'
  const routes = list('MM_ROUTES').length ? list('MM_ROUTES') : ['chat', 'read']
  const models = list('MM_MODELS')
  const [maxStr, winStr] = (process.env.MM_RATE?.trim() || '60/60').split('/')
  const rateLimit = { max: Number(maxStr), windowSec: Number(winStr) }
  const rotate = process.env.ROTATE_KEY === '1'

  // Fence constraint: explicit JSON wins; otherwise build the ollama shape. For non-ollama
  // breeds with no explicit JSON, omit it so saveFence applies the breed default.
  let constraintJson: unknown
  if (process.env.MM_CONSTRAINT_JSON?.trim()) {
    constraintJson = JSON.parse(process.env.MM_CONSTRAINT_JSON)
  } else if (breed === 'ollama') {
    constraintJson = { allowedRoutes: routes, allowedModels: models.length ? models : null }
  } else {
    constraintJson = undefined // breed default (e.g. comfyui → { templates: [] })
  }

  const db = getDb()
  const { actor } = await seedAdmin(db, { email, password })

  // 1. Flock (idempotent by name within the org).
  const priorFlock = (
    await db.select().from(flock).where(and(eq(flock.orgId, actor.orgId), eq(flock.name, flockName)))
  ).at(0)
  const fl = await saveFlock(db, actor, {
    ...(priorFlock ? { id: priorFlock.id } : {}),
    breed, name: flockName, baseUrl, upstreamAuth, tlsTrust,
  })

  // 2. Paddock (idempotent by slug within the org).
  const priorPaddock = (
    await db.select().from(paddock).where(and(eq(paddock.orgId, actor.orgId), eq(paddock.slug, slug)))
  ).at(0)
  const pad = await savePaddock(db, actor, {
    ...(priorPaddock ? { id: priorPaddock.id } : {}),
    flockId: fl.id, name: paddockName, slug, status: 'active', theme: 'plain',
  })

  // 3. Fence (saveFence upserts the single fence per paddock; needs the breed registry).
  await saveFence(db, actor, buildBreedRegistry(), {
    paddockId: pad.id,
    ...(constraintJson !== undefined ? { constraintJson } : {}),
    rateLimit,
    quota: null,
  })

  // 4. Key — plaintext shown only at mint, so a plain re-run keeps the existing key.
  const priorKey = (
    await db.select().from(apiKey).where(and(eq(apiKey.orgId, actor.orgId), eq(apiKey.name, keyName)))
  ).at(0)
  let keyReport: string
  if (priorKey && !rotate) {
    keyReport = `Key "${keyName}" already exists (prefix ${priorKey.prefix}, status ${priorKey.status}). ` +
      `Plaintext is only shown at mint — re-run with ROTATE_KEY=1 to revoke and issue a fresh one.`
  } else {
    if (priorKey && rotate) await revokeKey(db, actor, priorKey.id)
    const minted = await createKey(db, actor, { name: keyName, paddockIds: [pad.id] })
    keyReport = `MINTED KEY (store now — shown once): ${minted.plaintext}`
  }

  const proxy = `/p/${slug}` // prefix under the data-plane host:port
  console.log(JSON.stringify({
    flock: { id: fl.id, name: fl.name, breed, baseUrl },
    paddock: { id: pad.id, slug: pad.slug, status: pad.status },
    fence: breed === 'ollama'
      ? { allowedRoutes: routes, allowedModels: models.length ? models : 'any', rateLimit: `${rateLimit.max}/${rateLimit.windowSec}s` }
      : { constraint: constraintJson ?? 'breed default', rateLimit: `${rateLimit.max}/${rateLimit.windowSec}s` },
    contract: {
      openaiBaseUrl: `<data-plane>${proxy}/v1`,
      chatCompletions: `<data-plane>${proxy}/v1/chat/completions`,
      ollamaNativeChat: `<data-plane>${proxy}/api/chat`,
      authHeader: 'Authorization: Bearer <key>  (or x-api-key: <key>)',
      models: models.length ? models : 'any',
      directBaseline: `${baseUrl}/v1/chat/completions`,
    },
  }, null, 2))
  console.log('\n' + keyReport)
  process.exit(0)
}

void main()

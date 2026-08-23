/**
 * Idempotent provisioning of the persistent `timeinvoice` proxy for the TimeInvoice
 * Kanboard plugin. Creates (or updates) a flock → paddock → fence, and mints one scoped
 * API key, using the SAME services the operator console uses — so validation and the audit
 * log behave exactly as a human operator's clicks would.
 *
 * This is deliberately the seed for later automation: everything here is a plain call into
 * `*-service.ts`, which is the surface a future skill / MCP server would drive.
 *
 * Run inside the control-plane container (it ships the source + tsx, same as `pnpm seed`):
 *
 *   docker cp apps/control-plane/bin/provision-timeinvoice.ts \
 *     metamodels-control-plane-1:/app/apps/control-plane/bin/
 *   docker exec -e OPERATOR_EMAIL=admin@example.com -e OPERATOR_PASSWORD=change-me \
 *     metamodels-control-plane-1 sh -lc 'cd /app/apps/control-plane && pnpm exec tsx bin/provision-timeinvoice.ts'
 *
 * Env knobs:
 *   TI_OLLAMA_URL  upstream Ollama, reachable from the data-plane container (default LAN box)
 *   TI_MODEL       the single allowed model (default qwen3.8:latest)
 *   ROTATE_KEY=1   revoke an existing timeinvoice key and mint a fresh one (plaintext is
 *                  only ever shown at mint time, so re-runs otherwise keep the old key)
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

const UPSTREAM = process.env.TI_OLLAMA_URL ?? 'http://192.168.1.140:11434'
const MODEL = process.env.TI_MODEL ?? 'qwen3.8:latest'
const ROTATE = process.env.ROTATE_KEY === '1'

const FLOCK_NAME = 'timeinvoice-ollama'
const PADDOCK_NAME = 'TimeInvoice'
const PADDOCK_SLUG = 'timeinvoice'
const KEY_NAME = 'timeinvoice-e2e'

async function main() {
  const email = process.env.OPERATOR_EMAIL
  const password = process.env.OPERATOR_PASSWORD
  if (!email || !password) {
    console.error('Set OPERATOR_EMAIL and OPERATOR_PASSWORD (the seeded operator).')
    process.exit(1)
  }

  const db = getDb()
  const { actor } = await seedAdmin(db, { email, password })

  // 1. Flock (idempotent by name within the org).
  const priorFlock = (
    await db.select().from(flock).where(and(eq(flock.orgId, actor.orgId), eq(flock.name, FLOCK_NAME)))
  ).at(0)
  const fl = await saveFlock(db, actor, {
    ...(priorFlock ? { id: priorFlock.id } : {}),
    breed: 'ollama',
    name: FLOCK_NAME,
    baseUrl: UPSTREAM,
    upstreamAuth: null,
    tlsTrust: false,
  })

  // 2. Paddock (idempotent by slug within the org).
  const priorPaddock = (
    await db.select().from(paddock).where(and(eq(paddock.orgId, actor.orgId), eq(paddock.slug, PADDOCK_SLUG)))
  ).at(0)
  const pad = await savePaddock(db, actor, {
    ...(priorPaddock ? { id: priorPaddock.id } : {}),
    flockId: fl.id,
    name: PADDOCK_NAME,
    slug: PADDOCK_SLUG,
    status: 'active',
    theme: 'plain',
  })

  // 3. Fence (saveFence upserts the single fence per paddock).
  await saveFence(db, actor, buildBreedRegistry(), {
    paddockId: pad.id,
    constraintJson: { allowedRoutes: ['chat', 'read'], allowedModels: [MODEL] },
    rateLimit: { windowSec: 60, max: 60 },
    quota: null,
  })

  // 4. Key. Plaintext is shown only at mint, so a plain re-run keeps the existing key;
  //    ROTATE_KEY=1 revokes and re-mints.
  const priorKey = (
    await db.select().from(apiKey).where(and(eq(apiKey.orgId, actor.orgId), eq(apiKey.name, KEY_NAME)))
  ).at(0)

  let keyReport: string
  if (priorKey && !ROTATE) {
    keyReport = `Key "${KEY_NAME}" already exists (prefix ${priorKey.prefix}, status ${priorKey.status}). ` +
      `Plaintext is only shown at mint — re-run with ROTATE_KEY=1 to revoke and issue a fresh one.`
  } else {
    if (priorKey && ROTATE) await revokeKey(db, actor, priorKey.id)
    const minted = await createKey(db, actor, { name: KEY_NAME, paddockIds: [pad.id] })
    keyReport = `MINTED KEY (store now — shown once): ${minted.plaintext}`
  }

  const proxyBase = 'http://localhost:8787/p/' + PADDOCK_SLUG
  console.log(JSON.stringify({
    flock: { id: fl.id, name: fl.name, baseUrl: fl.baseUrl },
    paddock: { id: pad.id, slug: pad.slug, status: pad.status },
    fence: { allowedRoutes: ['chat', 'read'], allowedModels: [MODEL], rateLimit: '60/60s' },
    contract: {
      openaiBaseUrl: proxyBase + '/v1',
      chatCompletions: proxyBase + '/v1/chat/completions',
      ollamaNativeChat: proxyBase + '/api/chat',
      authHeader: 'Authorization: Bearer <key>  (or x-api-key: <key>)',
      model: MODEL,
      directComparison: UPSTREAM + '/v1/chat/completions',
    },
  }, null, 2))
  console.log('\n' + keyReport)
  process.exit(0)
}

void main()

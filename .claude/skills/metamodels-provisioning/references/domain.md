# MetaModels domain model (for provisioning)

## The four objects

| Object | What it is | Key fields | Idempotency key |
|--------|-----------|-----------|-----------------|
| **Flock** | An upstream AI server | `breed` (ollama\|comfyui), `name`, `baseUrl`, `upstreamAuth?`, `tlsTrust` | `name` within org |
| **Paddock** | A published `/p/<slug>` endpoint on a flock | `flockId`, `name`, `slug`, `status`, `theme` | `slug` within org |
| **Fence** | The policy on a paddock | `constraintJson`, `rateLimit`, `quota` | one per paddock |
| **API key** | A scoped consumer credential | `name`, `prefix`, `hash`, links to paddock(s) | `name` within org |

A consumer calls `ANY http://<data-plane>/p/<slug>/<upstream-path>` with
`Authorization: Bearer <key>` or `x-api-key: <key>`. Data-plane path handling lives in
`apps/data-plane/src/app.ts` (`app.all('/p/:slug/*')`): authenticate key → resolve paddock →
scope-check → rate-limit → quota → breed `guard(fence)` → proxy upstream → meter. Keys are
prefixed `mm_live_`.

## Ollama route classes (the fence's `allowedRoutes`)

From `packages/connectors/src/ollama/constraint.ts` — the connector passes through BOTH the
native and OpenAI-compatible paths, mapping them to the same class:

| Class | Paths (native / OpenAI) | Exposable? |
|-------|-------------------------|-----------|
| `chat` | `/api/chat` · `/v1/chat/completions` | yes |
| `generate` | `/api/generate` · `/v1/completions` | yes |
| `embed` | `/api/embed`, `/api/embeddings` · `/v1/embeddings` | yes |
| `read` | `/api/tags`, `/api/show`, `/api/ps`, `/api/version` · `/v1/models` | yes |
| `mutate` | `/api/pull`, `/api/delete` | **never** — 403 even to a valid key |

Fence constraint shape for ollama:
`{ "allowedRoutes": ["chat","read"], "allowedModels": ["<model>"] | null }`
(`null` allowedModels = any model). `rateLimit`: `{ "max": N, "windowSec": S }`.

## ComfyUI (advanced)

ComfyUI fences are template-driven, not route/model lists — the breed default constraint is
`{ templates: [] }`, and consumers submit through a template flow, never raw `/prompt`. Pass
a raw `MM_CONSTRAINT_JSON` to `provision.ts` for comfyui; the ollama routes/models builder
does not apply. See `packages/connectors/src/comfyui/breed.ts`.

## Where things live (defaults on a compose stack)

| Piece | Default | Notes |
|-------|---------|-------|
| Control-plane (console) | `:3000` (host may remap, e.g. `CONTROL_PLANE_PORT=3200`) | Next.js App Router |
| Data-plane (the proxy) | `:8787` (`PORT`) | what consumers call |
| Container names | `metamodels-control-plane-1`, `metamodels-data-plane-1`, `-postgres-1`, `-redis-1` | check `docker ps` |
| Operator | `OPERATOR_EMAIL` / `OPERATOR_PASSWORD` (seeded) | resolves the provisioning actor |

## Why a script and not an API call

The control-plane has **no REST/JSON API** (only `/api/healthz`); everything is Next.js
server actions backed by `apps/control-plane/src/server/*-service.ts`. Those services are the
scriptable surface. Signatures (all take `(db, actor, …)`):

- `saveFlock(db, actor, input)` — `{ breed, name, baseUrl, upstreamAuth?, tlsTrust }`
- `savePaddock(db, actor, input)` — `{ flockId, name, slug, status, theme }`
- `saveFence(db, actor, registry, input)` — **note the `registry` arg**; get it from
  `buildBreedRegistry()` in `server/flock-health.ts`
- `createKey(db, actor, input)` → `{ id, name, prefix, plaintext }` — `{ name, paddockIds[] }`
- `revokeKey(db, actor, id)`

`seedAdmin(db, { email, password })` returns `{ actor }` (idempotent — reuses the existing
operator). This service surface is the natural seam for a future automation layer (skill →
API/MCP over these calls).

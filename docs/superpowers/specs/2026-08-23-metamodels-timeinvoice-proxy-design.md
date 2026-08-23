# MetaModels → TimeInvoice proxy: design & runbook

**Date:** 2026-08-23
**Status:** Phase 1 in progress
**Author:** metamodels agent (with Carmelo)

## Problem

The TimeInvoice Kanboard plugin (`~/Projects/Kanboard/kanboard-plugins/TimeInvoice`, v1.0.0)
is adding an optional AI cover-note / invoice-narrative feature. It wants to test that
feature end-to-end **two ways**:

1. **Directly** against Ollama, and
2. **Through the MetaModels proxy**, so LLM calls are authenticated, policy-fenced, and
   metered instead of hitting an unprotected Ollama.

We need to expose a governed endpoint that points at our Ollama and hand TimeInvoice a
concrete contract (URL + auth + model id).

## Environment (verified 2026-08-23)

| Fact | Value | How confirmed |
|---|---|---|
| Ollama upstream | `http://192.168.1.140:11434` (the ComfyUI/GPU LAN box) | `GET /api/version` → `{"version":"0.32.14"}`; `qwen3.8:latest` present in `/api/tags` |
| Reachability rule | Must be reachable **from inside the data-plane container** → LAN IP, never `localhost` | `apps/e2e/specs/helpers/env.ts` |
| MetaModels stack | Fully up: control-plane `:3200`, **data-plane proxy `:8787` (healthy)**, worker, scheduler, postgres, redis | `docker ps` |
| Existing flocks | `3090RTX` (`http://192.168.1.140`) + `3r` (`http://192.168.1.140:11434`), both `ollama`; paddocks `default`, `metaboy`; **no API keys yet** | `psql` dump |

Note: the dev host also answers on `host.docker.internal:11434`, but the authoritative
upstream is the LAN box `192.168.1.140:11434`. Use the LAN IP.

## Key discovery — no new code required

The Ollama connector already passes through **both** surfaces. From
`packages/connectors/src/ollama/constraint.ts`, `routeGroup()` maps:

- `/api/chat` **and** `/v1/chat/completions` → `chat`
- `/api/generate` **and** `/v1/completions` → `generate`
- `/api/embed` / `/api/embeddings` **and** `/v1/embeddings` → `embed`
- `/api/tags`, `/api/show`, `/api/ps`, `/api/version`, `/v1/models` → `read`
- `/api/pull`, `/api/delete` → `mutate` (**never exposable**)

So an **OpenAI-compatible** contract works today with zero changes. The "proxy" is not new
software — it is a configuration of existing domain objects:

**Flock** (upstream connection) → **Paddock** (published slug) → **Fence** (policy) →
**API key** (scoped consumer credential). Consumers call the data-plane at
`ANY http://localhost:8787/p/<slug>/<upstream-path>` (see `apps/data-plane/src/app.ts:223`),
authenticating with `Authorization: Bearer <key>` or `x-api-key: <key>`.

## Decisions

| # | Decision | Choice |
|---|---|---|
| 1 | Primary contract surface | **OpenAI-compatible** `/v1/chat/completions` (least-surprise for Kanboard AiConnector; direct↔proxy is a base-URL swap) |
| 2 | Fence routes | `["chat","read"]` (`read` exposes `/v1/models` for client probes; `mutate` stays locked) |
| 2 | Fence model allowlist | `["qwen3.8:latest"]` (proves the fence is real: any other model → 403) |
| 2 | Rate limit | 60/min (built-in default) |
| 3 | Provisioning vehicle | Operator console at `:3200` (audit-logged; key minted plaintext-once) — mirrors the e2e path |

## The contract handed to TimeInvoice

| Field | Value |
|---|---|
| Base URL | `http://localhost:8787/p/timeinvoice/v1` |
| Endpoint | `POST …/v1/chat/completions` |
| Auth header | `Authorization: Bearer <key>` (or `x-api-key: <key>`) |
| Model id | `qwen3.8:latest` |
| Direct-Ollama comparison | `http://192.168.1.140:11434/v1/chat/completions`, same model, no auth |

The base-URL swap (`192.168.1.140:11434` → `localhost:8787/p/timeinvoice`, plus a Bearer
key) is the **only** difference between the direct and through-proxy E2E runs.

## Phase 1 — two tracks

### Track A — prove the mechanism with the existing e2e suite

The `@metamodels/e2e` Playwright suite drives the console like an operator, then calls the
proxy as a consumer. It is **ephemeral by design** — fixtures are namespaced per run
(`e2e-ollama-<id>`, `e2e-paddock-<id>`) and removed on teardown. It proves the chain; it
leaves nothing behind.

```bash
OLLAMA_TEST_URL=http://192.168.1.140:11434 \
OLLAMA_TEST_MODEL=qwen3.8:latest \
E2E_BASE_URL=http://localhost:3200 \
OPERATOR_EMAIL=admin@example.com \
OPERATOR_PASSWORD=change-me \
pnpm --filter @metamodels/e2e test:e2e
```

Enforcement asserted (the heart of it):

| Request | Expected |
|---|---|
| allowed model + allowed route | **200** (real completion) |
| model outside allowlist | **403** |
| `POST /api/pull` (mutate) | **403** |
| no key | **401** |
| past rate limit | **429** |

### Track B — provision the persistent `timeinvoice` handoff

Because Track A tears down, create durable objects that survive, via the operator console:

1. **Flock** `timeinvoice-ollama` (or reuse `3r`) → `ollama`, `http://192.168.1.140:11434`.
2. **Paddock** slug `timeinvoice`, active.
3. **Fence** — routes `["chat","read"]`, models `["qwen3.8:latest"]`, 60/min.
4. **API key** `timeinvoice-e2e`, scoped to the `timeinvoice` paddock, no expiry (dev).

Then verify the persistent endpoint directly with `curl` (200 for qwen3.8:latest chat, 403
for a stray model, 401 without key) and hand the contract to TimeInvoice.

## Phase 2 — automation (separate brainstorm, not this spec)

Follow-on `superpowers:brainstorming`: how does something like Claude (or Ollama) automate
adding/editing MetaModels setup against the existing API? Skill vs plugin vs MCP server over
the control-plane API. Out of scope here; captured so it isn't lost.

## Verification (evidence, 2026-08-23)

**Track A — proven e2e suite:** `8 passed (14.7s)`, including step 6 (fence enforcement:
200 / 403 / 403 / 401 / 429) with a real `qwen3.8:latest` completion. Command:

```bash
OLLAMA_TEST_URL=http://192.168.1.140:11434 OLLAMA_TEST_MODEL=qwen3.8:latest \
E2E_BASE_URL=http://localhost:3200 OPERATOR_EMAIL=admin@example.com \
OPERATOR_PASSWORD=change-me pnpm --filter @metamodels/e2e test:e2e
```

**Track B — persistent endpoint** (`apps/control-plane/bin/provision-timeinvoice.ts`, run in
the control-plane container). Live `curl` against `http://localhost:8787/p/timeinvoice/...`:

| Request | Result |
|---|---|
| `POST /v1/chat/completions` allowed model + Bearer key | **200** — `"proxy-ok"`, OpenAI shape w/ `usage` |
| stray model | **403** `model not allowed` |
| `POST /api/pull` | **403** `model-management endpoints are not permitted` |
| no key | **401** `missing api key` |
| `GET /v1/models` | **200** — lists `qwen3.8:latest` |

Provisioned objects: flock `timeinvoice-ollama` → `http://192.168.1.140:11434`; paddock
`timeinvoice` (active); fence `chat`+`read` / `qwen3.8:latest` / 60-per-60s; key
`timeinvoice-e2e` (`mm_live_…`, minted once — **plaintext is not stored in git**; it was
handed to the operator in the session and belongs in the plugin's settings only).

Client notes: first call cold-loads the ~27B model (~50s); warm calls are fast — use a
generous timeout. `qwen3.8:latest` is a reasoning model, so responses carry a `reasoning`
field beside clean `content`.

### Re-provision / rotate

```bash
docker cp apps/control-plane/bin/provision-timeinvoice.ts \
  metamodels-control-plane-1:/app/apps/control-plane/bin/
docker exec -e OPERATOR_EMAIL=admin@example.com -e OPERATOR_PASSWORD=change-me \
  metamodels-control-plane-1 sh -lc \
  'cd /app/apps/control-plane && pnpm exec tsx bin/provision-timeinvoice.ts'
# add -e ROTATE_KEY=1 to revoke the existing key and mint a fresh one
```

## P0 standing flag (operator-only, unresolved)

Plaintext GitHub PAT(s) in `~/.bash_history` still need rotating. Not touched here.

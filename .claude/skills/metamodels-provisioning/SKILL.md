---
name: metamodels-provisioning
description: >-
  Provision and verify a governed MetaModels proxy in front of a local AI server (Ollama or
  ComfyUI): connect a flock, publish a paddock, draw a fence (allowed routes/models/rate),
  mint a scoped API key, verify enforcement, and hand off an OpenAI-compatible contract.
  Use this WHENEVER someone wants to expose, connect, proxy, govern, meter, or put auth in
  front of a local Ollama/ComfyUI through MetaModels; set up or edit a flock / paddock /
  fence / key; give an app (e.g. a Kanboard plugin) a scoped LLM endpoint to point at;
  rotate or re-provision a MetaModels key; or run the e2e acceptance proof — even if they
  only say "point my app at Ollama through metamodels", "add a new connection/proxy in
  metamodels", or "give TimeInvoice a key" without naming the objects.
---

# MetaModels provisioning

MetaModels puts auth, policy, and metering in front of an otherwise-open Ollama/ComfyUI. A
"proxy" or "connection" here is not new code — it is four existing objects:

**Flock** (the upstream server) → **Paddock** (a published `/p/<slug>` handle) → **Fence**
(the policy) → **API key** (a scoped consumer credential). Consumers call the data-plane at
`ANY http://<data-plane>/p/<slug>/<upstream-path>` with `Authorization: Bearer <key>` (or
`x-api-key: <key>`). The Ollama connector passes through **both** `/api/chat` and the
OpenAI-compatible `/v1/chat/completions` (same `chat` route class), so an OpenAI-style
contract works with zero code changes.

There is **no REST/JSON API** on the control-plane (it's Next.js server actions). Provision
by running the bundled script inside the control-plane container — it calls the same
services the console uses, so validation and the audit log behave exactly like an operator's
clicks. Read `references/domain.md` for the object model and `references/verify.md` for the
proof commands.

## Workflow

Do these in order. Don't skip verification — the whole point is a policy you can trust, so
prove it with real HTTP before handing anything off (evidence before assertions).

| # | Step | How |
|---|------|-----|
| 1 | **Confirm the ground truth** | Stack up? (`docker ps` → control-plane, data-plane healthy, postgres, redis). Upstream reachable **from inside the data-plane container** (a LAN IP, never `localhost`)? Target model present? See `references/verify.md#environment`. |
| 2 | **Set the parameters** | Decide breed, upstream URL, paddock slug, allowed routes + models, rate, key name. Defaults in `scripts/provision.ts` target an Ollama chat paddock. |
| 3 | **Provision** | Copy `scripts/provision.ts` into the running control-plane container and run it with `tsx` (idempotent; audit-logged). Exact commands below. |
| 4 | **Verify enforcement** | Run the curl matrix from `references/verify.md#matrix`: allowed → 200, stray model → 403, `/api/pull` → 403, no key → 401. Never claim done without these. |
| 5 | **Hand off the contract** | Give the consumer the base URL, path, auth header, and model id (table below). The key is shown once — it goes in the consumer's settings, never into git. |
| 6 | **(Optional) Prove end-to-end** | The `@metamodels/e2e` suite builds an ephemeral copy of this and asserts the same matrix + 429. See `references/verify.md#e2e`. |

## Provision (step 3)

The control-plane image ships the source + `tsx` (that's how `pnpm seed` works), so copy the
script in and run it. The script's relative imports (`../src/server/...`) resolve because it
runs from the container's `bin/` directory.

```bash
CP=metamodels-control-plane-1   # your control-plane container name (check `docker ps`)
docker cp .claude/skills/metamodels-provisioning/scripts/provision.ts \
  "$CP":/app/apps/control-plane/bin/provision.ts
docker exec \
  -e OPERATOR_EMAIL=admin@example.com -e OPERATOR_PASSWORD=change-me \
  -e MM_BREED=ollama \
  -e MM_FLOCK_NAME='local-ollama' \
  -e MM_BASE_URL='http://192.168.1.140:11434' \
  -e MM_PADDOCK_NAME='My App' -e MM_PADDOCK_SLUG='my-app' \
  -e MM_ROUTES='chat,read' -e MM_MODELS='qwen3.8:latest' \
  -e MM_RATE='60/60' -e MM_KEY_NAME='my-app-key' \
  "$CP" sh -lc 'cd /app/apps/control-plane && pnpm exec tsx bin/provision.ts'
```

Re-running is safe: the flock (by name), paddock (by slug), and fence (by paddock) are
upserted. The key is minted only if one with `MM_KEY_NAME` doesn't already exist — plaintext
is shown only at mint, so add `-e ROTATE_KEY=1` to revoke the old key and issue a fresh one.

The script prints the full contract as JSON plus the minted key. Every env knob and its
default is documented at the top of `scripts/provision.ts`.

## The hand-off contract (step 5)

```
OpenAI base URL : http://<data-plane-host>:<port>/p/<slug>/v1
Endpoint        : POST …/v1/chat/completions   (native: POST …/api/chat)
Auth header     : Authorization: Bearer <key>   (or x-api-key: <key>)
Model id        : <one of MM_MODELS>
Direct baseline : http://<upstream>/v1/chat/completions   (no auth, same model)
```

Direct-vs-proxy is a pure base-URL swap plus a Bearer key — ideal for A/B testing a
consumer both ways.

## Gotchas that bite (say them out loud in the hand-off)

- **`localhost` is a lie in two places.** The flock `MM_BASE_URL` must be reachable from the
  *data-plane container* (use the LAN IP). And `<data-plane-host>` in the contract is
  `localhost` only if the consumer runs on the same host — a consumer in another container
  needs `host.docker.internal:<port>` or the host's LAN IP.
- **Model management is never exposable.** `/api/pull`, `/api/delete` (mutate class) return
  403 even to a valid key. This is a guarantee, not a config — don't try to enable it.
- **First call cold-loads the model** (tens of seconds for a big model); warm calls are
  fast. Tell the consumer to use a generous timeout.
- **Reasoning models** (e.g. `qwen3.x`) return a `reasoning` field beside clean `content`;
  the consumer should read `choices[0].message.content`.
- **The key is shown once.** Keep the plaintext out of git; hand it over in the settings/UI
  it belongs in.

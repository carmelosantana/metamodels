# Verifying a MetaModels proxy

Evidence before assertions: never report a paddock "done" without the HTTP proof. All of
this is cheap and fast once the model is warm.

## environment

Before provisioning, confirm the ground truth:

```bash
# 1. Stack up and healthy?
docker ps --format '{{.Names}}\t{{.Status}}\t{{.Ports}}' | grep metamodels

# 2. Upstream reachable FROM the data-plane container (LAN IP, not localhost)?
#    (the container often lacks curl/wget; probe from the host to the same URL,
#     and trust the compose extra_hosts mapping for host.docker.internal)
curl -s -m5 http://<upstream>/api/version          # ollama → {"version":"…"}

# 3. Target model present upstream?
curl -s -m6 http://<upstream>/api/tags | grep -o '"<model>"'
```

If the model is large, **pre-warm it** so the first proxied call doesn't pay cold-load time:

```bash
curl -s -m180 http://<upstream>/api/generate \
  -d '{"model":"<model>","prompt":"ok","stream":false,"keep_alive":"30m","options":{"num_predict":4}}' >/dev/null
```

## matrix

Run against the live data-plane after provisioning. Expect exactly these codes — they are
the guarantee the fence exists.

```bash
KEY=mm_live_…                       # the minted plaintext
BASE=http://localhost:8787          # data-plane (adjust host/port)
SLUG=my-app                         # your paddock slug
MODEL=qwen3.8:latest

# 1. ALLOWED: OpenAI chat, allowed model + key  → 200 (real completion, OpenAI shape + usage)
curl -s -m90 -w '\nHTTP %{http_code} (%{time_total}s)\n' -X POST $BASE/p/$SLUG/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with: proxy-ok\"}],\"stream\":false}"

# 2. STRAY MODEL  → 403 "model not allowed"
curl -s -m20 -w '  HTTP %{http_code}\n' -X POST $BASE/p/$SLUG/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"definitely-not-allowed:70b","messages":[{"role":"user","content":"hi"}]}'

# 3. MUTATE /api/pull  → 403 "model-management endpoints are not permitted"
curl -s -m20 -w '  HTTP %{http_code}\n' -X POST $BASE/p/$SLUG/api/pull \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"model":"'$MODEL'"}'

# 4. NO KEY  → 401 "missing api key"
curl -s -m20 -w '  HTTP %{http_code}\n' -X POST $BASE/p/$SLUG/v1/chat/completions \
  -H 'content-type: application/json' -d '{"model":"'$MODEL'","messages":[{"role":"user","content":"hi"}]}'

# 5. READ /v1/models  → 200 (only if 'read' is in allowedRoutes)
curl -s -m20 -w '  HTTP %{http_code}\n' $BASE/p/$SLUG/v1/models -H "Authorization: Bearer $KEY"
```

A cold first call can take tens of seconds (model load). If #1 times out, pre-warm (above)
and retry — it is almost never a proxy fault.

## e2e

The `@metamodels/e2e` Playwright suite is the canonical, independent proof: it drives the
console like an operator to build an **ephemeral** flock→paddock→fence→key (namespaced
`e2e-*`, torn down on exit), then calls the proxy and asserts 200 / 403 / 403 / 401 / 429.
It proves the mechanism; it leaves nothing behind (so it does not replace provisioning a
persistent paddock).

```bash
docker compose up -d
docker compose run --rm control-plane pnpm seed              # first run only
pnpm --filter @metamodels/e2e exec playwright install chromium   # first run only

OLLAMA_TEST_URL=http://<upstream> OLLAMA_TEST_MODEL=<model> \
E2E_BASE_URL=http://localhost:<control-plane-port> \
OPERATOR_EMAIL=admin@example.com OPERATOR_PASSWORD=change-me \
pnpm --filter @metamodels/e2e test:e2e
```

`OLLAMA_TEST_URL` must be reachable from inside the data-plane container (LAN IP). Without
it the suite skips rather than fails. Regenerated `docs/screenshots/*.png` are a by-product
— don't commit them unless you intend to update the documentation.

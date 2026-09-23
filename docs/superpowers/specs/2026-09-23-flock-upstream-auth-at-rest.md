# Flock `upstreamAuth` at rest: encrypted, write-only, one auth contract

**Status:** design settled; ready to plan. **Date:** 2026-09-23.
**Wayfinding map:** Kanboard #4511 (project 142). Cruxes Kanboard #4512–#4519 are all closed.
**Split out of:** M2, the admin API (Kanboard #4489). M2 ships this exposure *documented*; this
milestone fixes it.

---

## 1. Why

A flock is an upstream model server, such as an Ollama box. `flock.upstream_auth` holds the credential
the data plane presents to it. Today it is:

- **Plaintext at rest.** The column is `upstreamAuth: text('upstream_auth')` in
  `packages/schema/src/schema.ts:53`. A database dump, a backup or a read-only SQL session yields
  every upstream credential.
- **Returned verbatim** on the M2 branch. `GET /api/admin/v1/flocks` and `GET /flocks/{id}` return it
  to any token that holds only `read`. `apps/control-plane/src/server/openapi.ts:562` flags this with a
  ⚠ as a known exposure.
- **A PUT footgun.** `PUT /flocks/{id}` is a full replace, so leaving out `upstreamAuth` writes `null`
  and clears the credential (`docs/api/openapi.json:281`). While clients can read the value back, they
  can resend it. Once they can't, every such PUT would silently wipe it.
- **Undefined in meaning.** The call sites disagree about what the stored string is:

  | Call site | What it sends today |
  | --- | --- |
  | `apps/data-plane/src/proxy/proxy.ts:80` | `Authorization: Bearer <value>` |
  | `packages/connectors/src/ollama/breed.ts:89` (`listModels`) | `Authorization: <value>`, raw. Its test stores `'Bearer t0ken'`. |
  | `ollamaBreed.health()`, `comfyuiBreed.health()` | nothing, so a flock behind auth reports unhealthy |
  | ComfyUI `upstreamRaw` (`apps/data-plane/src/app.ts:158`) | nothing |

The owner chose not to fix this as an M2 rider. Doing it properly takes a data migration, a console
change and a key-management decision, so it gets its own milestone.

### Destination (operator, 2026-09-22): full fix plus the auth contract

When this milestone closes:

1. `flock.upstream_auth` is encrypted at rest. Existing plaintext rows are migrated, and a rollback
   path exists.
2. The value is never returned, whether by the admin API or to the console. A full-replace `PUT` can
   no longer silently clear it.
3. Only the processes that present the credential upstream can decrypt it. The key reaches them and
   nothing else.
4. A documented key-rotation procedure exists that does not re-encrypt every row in one go.
5. The OpenAPI `Flock` schema and `info.version` reflect the change, and M2's ⚠ note is gone.
6. The stored value has one meaning, and every call site that talks to a flock sends it the same way.

### Constraints

- **Zero new runtime dependencies.** `node:crypto` covers AES-256-GCM. Any proposal to add a package
  first goes through `/powerup:supply-chain` and needs the owner's OK.
- **No hardcoded hosts.** Every URL is configuration.
- **Don't touch the operator stack.** It runs under compose project `metamodels` on host ports
  3000/8787/3200. Verification runs under its own `-p` with non-default ports.

---

## 2. Decisions

| # | Crux | Decision | Kanboard |
| --- | --- | --- | --- |
| D1 | Encryption scheme & key source | **AES-256-GCM** via `node:crypto`, using a dedicated 32-byte key from env that is validated at boot. Ciphertext goes in the **same text column** as `v1.<kid>.<iv>.<ct>.<tag>`. **AAD** = `flock:<orgId>:<flockId>`. No KMS, no pgcrypto, no HKDF from another secret. | #4512 |
| D2 | Rotation | **Keyring:** one active key plus decrypt-only previous keys, the same shape as M2's `OIDC_PREVIOUS_SIGNING_KEYS`. A batched, resumable **`rewrap`** command moves rows onto the active key and reports how many rows still use each old `kid`. An old key is retired once its count is 0. | #4513 |
| D3 | Who decrypts | `FLOCK_AUTH_KEY` and `FLOCK_AUTH_PREVIOUS_KEYS` go on **control-plane and data-plane only**. One shared seal/open module. Decryption happens only at the upstream-call boundary. | #4514 |
| D4 | Read shape | `upstreamAuth` is **never returned**. Responses carry **`hasUpstreamAuth: boolean`** instead, through a service-level view. Console: password input, a "credential set" marker, and per-row **Replace / Remove credential** and server-side **Test** actions. | #4515 |
| D5 | PUT semantics | `upstreamAuth` is a write-only tri-state: **omitted = keep**, string = replace, `null` = clear. It is the only documented exception to full replace. | #4516 |
| D6 | Migration & rollback | **No DDL.** On boot, the control plane encrypts legacy plaintext rows in batches. Readers accept plaintext for **one release** only. This release ships **`rewrap --to-plaintext`** as the mandatory step before a downgrade. | #4517 |
| D7 | Version | If M2 is already in a release tag when this lands, `info.version` becomes **2.0.0**. If not, it stays **1.0.0**. The path stays `/api/admin/v1`. | #4518 |
| D8 | Auth contract | The stored value is the **bare token**. One helper sends `Authorization: Bearer <token>` from every call site. Input with a scheme prefix, whitespace or CR/LF is rejected. The migration strips a legacy `Bearer ` prefix. | #4519 |

### 2.1 Encryption format (D1)

- **Algorithm:** AES-256-GCM, a fresh random 96-bit IV per encryption and a 128-bit tag.
- **Stored form:** `v1.<kid>.<iv>.<ct>.<tag>`, each part base64url. The `v1` prefix is how readers
  tell ciphertext from a legacy plaintext row. It also gives room for a future format without a
  schema change.
- **`kid`:** a short, stable SHA-256 prefix of the raw key, so a reader picks the right key from the
  ring without bookkeeping. This mirrors the RFC 7638 `kid` M2 puts on signing keys. Two keys in the
  ring with the same `kid` stop the process at boot, with an error naming the env var at fault.
- **AAD:** `flock:<orgId>:<flockId>`. If a ciphertext is copied onto another flock row, or into another
  org, authentication fails and nothing is sent upstream. So the flock id must exist *before*
  encryption. On create, the service generates it with `randomUUID()` instead of relying on the
  column's `defaultRandom()`.
- **Why not "envelope encryption":** a per-row data key would be as large as the secret it protects,
  and without an external key custodian it buys nothing. The keyring (D2) delivers the property
  envelope encryption is usually chosen for, which is rotation without a big-bang rewrite.
- **Rejected:**
  - KMS or Vault: a new runtime dependency, plus an external service every self-hosted operator
    would have to run.
  - HKDF from `SESSION_SECRET`: it couples two unrelated rotations.
  - `pgcrypto`: the key would travel in query text, into logs and `pg_stat_statements`.

### 2.2 Keyring and rotation (D2)

- **Env:**
  - `FLOCK_AUTH_KEY` is the active key: base64 of exactly 32 bytes. It encrypts every write.
  - `FLOCK_AUTH_PREVIOUS_KEYS` is a comma-separated list in the same format. These keys decrypt only.
- **Every save re-encrypts** under the active key, so the write path is always current.
- **`rewrap`** is an operator command in the control plane (`apps/control-plane/bin/rewrap.ts`, run
  as `pnpm rewrap`). It:
  - selects rows not on the active `kid` with `FOR UPDATE SKIP LOCKED LIMIT <n>`, one short
    transaction per batch, so it is safe with several replicas and resumable after a crash;
  - is idempotent;
  - prints the number of rows still on each non-active `kid`, and the number of legacy plaintext
    rows.
- **Rotation procedure** (for `.env.example` and `docs/DEPLOY.md`, modelled on M2's signing-key text):
  1. In one edit, move the current `FLOCK_AUTH_KEY` into `FLOCK_AUTH_PREVIOUS_KEYS` and set a new
     `FLOCK_AUTH_KEY`. Never let both variables hold the same key.
  2. Redeploy control-plane and data-plane.
  3. Run `rewrap` until it reports 0 rows on the old `kid`.
  4. Remove the old key from `FLOCK_AUTH_PREVIOUS_KEYS` and redeploy.
- **After a suspected key leak:** rotate, run `rewrap` to 0, retire the leaked key at once, **and
  rotate the upstream credentials themselves**. Whoever took ciphertext along with the old key can
  read it, so re-encrypting alone does not contain a leak. The runbook must say this.
- **Rejected:**
  - Lazy re-encrypt on write only: a flock nobody edits pins the old key forever, so the key can
    never be retired, even after a leak.
  - Rewrap everything at boot: this is the one-go rewrite the milestone exists to avoid.

### 2.3 Key distribution (D3)

- `FLOCK_AUTH_KEY` and `FLOCK_AUTH_PREVIOUS_KEYS` go on the **`control-plane` and `data-plane`
  services only**, in `docker-compose.yml`, `docker-compose.deploy.yml` and
  `docker-compose.portainer.yml`. They **never** go on `auth`, `worker`, `scheduler`, `migrate` or
  `seed`. The `scheduler` runs the control-plane image but gets its own environment block, which must
  stay key-free.
- `scripts/new-stack.sh` generates the key. In the Portainer and deploy compose files it is a
  required variable, using the same `${VAR:?…}` message style as the other secrets.
- Both processes parse the keyring at boot and **refuse to start** if the key is missing, the wrong
  length or a duplicate `kid`. There is **no ephemeral-key escape hatch**, unlike
  `OIDC_ALLOW_EPHEMERAL_KEY`: a random key would make every stored credential unreadable after a
  restart. Local dev and CI get a fixed dev key in `.env.example`, clearly labelled as such.
- **One shared module** in `@metamodels/connectors`, which both apps already depend on, owns keyring
  parsing, seal and open. The two processes can't drift on format.
- **Where decryption happens:**
  - Data plane: in `config-store.ts` when resolving a paddock. The in-process 30-second cache may hold
    plaintext, which is the same trust boundary as the process itself.
  - Control plane: in `flock-health.ts` only, just before a probe or model listing.
- **Rejected:**
  - An asymmetric scheme where only the data plane decrypts: it needs a new internal data-plane route
    for the console's model picker and probes, which is new attack surface on the public-facing
    service.
  - Data plane only: it breaks the console model picker for any flock behind auth.

### 2.4 Never returned (D4)

- `upstreamAuth` is removed from **every** response: admin API `GET /flocks`, `GET /flocks/{id}`,
  `POST /flocks` and `PUT /flocks/{id}`, and anything handed to the console. Responses gain
  **`hasUpstreamAuth: boolean`**. There is no hint, no last-4 and no set-at timestamp.
- This is **enforced in the service**, not per handler. `flocks-service.ts` returns a public
  `FlockView` with no `upstreamAuth` from `listFlocks`, `getFlock` and `saveFlock`, so a future handler
  can't leak the value by forgetting to strip it. The one way to reach plaintext is a separate,
  explicitly named server-side read that `flock-health.ts` uses. Tests assert that no serialized
  response or console prop contains the secret or its ciphertext.
- **Console** (`apps/control-plane/src/app/(app)/flocks/`):
  - On create, the credential input is `type=password` and never prefilled.
  - The list shows a "credential set" marker, driven by `hasUpstreamAuth`.
  - Each row gets **Replace credential** and **Remove credential** actions. The replace field is
    write-only.
  - Each row gets a **Test** action, which probes server-side with the stored secret.
  - There is **no general flock edit form**; that stays out of scope. Why: today, rotating a
    credential in the UI means delete and recreate, which cascades away the flock's paddocks.
- **Audit:** `flock.create` and `flock.update` detail records `upstreamAuth: "set" | "cleared" |
  "unchanged"` and never the value.

### 2.5 PUT with a write-only field (D5)

- On `PUT /flocks/{id}`:
  - `upstreamAuth` **omitted**: keep the stored credential.
  - a string: replace it.
  - explicit `null`: clear it.
- On `POST /flocks`, omitted and `null` both mean no credential.
- A client doing GET, then modify, then PUT is the natural loop, and once the value can't be read it
  is the only possible one. That loop now keeps the credential instead of wiping it.
- Every other field is still a full replace. The OpenAPI description names `upstreamAuth` as the single
  exception and says why: a write-only value can't round-trip. No PATCH is added, and there is no
  credential sub-resource.
- **Implementation notes:**
  - Zod's `.nullish()` already keeps `undefined` and `null` apart, but `saveFlock` must build its
    `set()` values conditionally. Today `data.upstreamAuth ?? null` collapses the two.
  - The console's `formToInput` must stop turning an empty field into `null`. On replace, empty means
    keep; on create, it means none.

### 2.6 Migration and rollback (D6)

- **No DDL.** The column stays `upstream_auth text`, and the `v1.` prefix tells the formats apart.
  A shadow column `upstream_auth_enc` was rejected because it keeps plaintext at rest through the
  transition, which is the thing being fixed.
- **The encrypt pass is not a drizzle migration.** `apps/migrate` never gets the key (D3). Instead,
  the control plane runs `rewrap`'s legacy-plaintext pass once per boot. It is kicked off from Next's
  `src/instrumentation.ts` `register()` hook, runs in the background, and doesn't block readiness.
  It uses the same batching and `SKIP LOCKED` as `rewrap`.
- **Each legacy value is normalised before sealing:** a leading `Bearer ` (case-insensitive) is
  stripped, to match D8.
- **Transition read, for this release only:**
  - Readers still use a legacy plaintext value (no `v1.` prefix).
  - The control plane logs a count-only warning, never the value, while any remain.
  - **The next release removes this tolerance.** From then on a non-`v1.` value is an error and is
    never sent upstream.
- **Rollback:** the previous release reads the column verbatim, so it would send `v1.…` ciphertext
  upstream as the token. This release therefore ships **`rewrap --to-plaintext`**, which decrypts every
  row back to the bare token. `docs/DEPLOY.md` makes it the mandatory step before a downgrade.
- **Backups:** database backups taken before the upgrade still hold plaintext credentials. If those
  backups aren't trusted, rotate the upstream credentials after migrating. `docs/DEPLOY.md` says so.

### 2.7 Admin API version (D7)

- Two parts of this change break the current contract:
  - Removing `upstreamAuth` from the `Flock` response is a breaking change in strict semver.
  - Flipping PUT's "omitted" from clear to keep changes behaviour.
- **If M2 (Kanboard #4489) is in a release tag** when this lands, `info.version` becomes **2.0.0**.
- **If M2 hasn't shipped in any release tag yet**, it stays **1.0.0**. No client has seen the exposing
  shape in a release, and M2's ⚠ note simply never ships. At the time of writing the latest tag is
  `v0.4.1`, which predates M2.
- Either way the path **stays `/api/admin/v1`**. M2's D2 already decoupled `info.version` from the path
  major. A new path major is for a wholesale redesign, not one field.
- The ⚠ description on `Flock.upstreamAuth` in `openapi.ts` is deleted:
  - The request schema documents `upstreamAuth` as `writeOnly`, with the tri-state PUT semantics.
  - The response schema drops the field and adds `hasUpstreamAuth` to `required`.
  - `docs/api/openapi.json` is regenerated and CI-diffed as usual.
  - The release note calls out the removed field and the new PUT semantics.

### 2.8 Auth contract (D8)

- **The stored value, the plaintext inside the ciphertext, is the bare token.**
- **One helper** in `@metamodels/connectors` (working name `upstreamAuthHeaders(flock)`) is the only
  place that builds the header, `Authorization: Bearer <token>`. These call sites use it:
  - data-plane `proxyToUpstream` (`proxy.ts:80`);
  - ComfyUI `upstreamRaw` (`apps/data-plane/src/app.ts:158`), which sends nothing today;
  - `ollamaBreed.listModels` (`ollama/breed.ts:89`), which sends the value raw today;
  - `health()` on both breeds, which send nothing today.
- **Input validation** in `saveFlockInput` and `flockConnectionInput` rejects a value that:
  - starts with a scheme (`Bearer `, `Basic `, case-insensitive);
  - contains whitespace;
  - contains any CR, LF or other control character. This blocks header injection.

  The error message tells the operator to paste the token only.
- `packages/connectors/test/ollama-listmodels.test.ts` currently stores `'Bearer t0ken'`. It moves to
  the bare-token contract.
- **Rejected (YAGNI):** storing a full header value or a `{scheme, value}` pair to support Basic or
  custom headers. No breed needs either today.

---

## 3. Changes

| Area | Change |
| --- | --- |
| `packages/connectors` | New shared module: keyring parse and validate, `seal(plaintext, aad)` / `open(stored, aad)` with legacy-plaintext detection, `upstreamAuthHeaders()`. Both breeds' `health()` and `listModels` use the helper. |
| `packages/schema` | No DDL. The `upstream_auth` column comment changes to "sealed, see spec". |
| `apps/control-plane/src/lib/flock-schema.ts` | Bare-token validation (D8). `upstreamAuth` stays `.nullish()`, and the tri-state is preserved. |
| `apps/control-plane/src/server/flocks-service.ts` | App-side flock id on create. Seal on write. Conditional `set()` (D5). Returns `FlockView` with `hasUpstreamAuth` (D4). Audit detail reports set, cleared or unchanged. Separate plaintext read for the health module only. |
| `apps/control-plane/src/server/flock-health.ts` | Opens the credential just before a probe or model listing. New "test saved flock" entry point. |
| `apps/control-plane/src/app/(app)/flocks/*` | Password input on create. "Credential set" marker. Per-row Replace, Remove and Test actions. `formToInput` keeps empty and `null` apart. |
| `apps/control-plane/bin/rewrap.ts` + `package.json` script | Batched, resumable rewrap with per-`kid` counts, a legacy-plaintext pass and `--to-plaintext`. |
| `apps/control-plane/src/instrumentation.ts` | New file. Kicks off the background legacy-plaintext pass at boot. |
| M2 admin API (`api/admin/v1/flocks/*`, `openapi.ts`, `docs/api/openapi.json`) | Responses are `FlockView`. PUT is tri-state. OpenAPI schema and description as in D7. `info.version` per D7. |
| `apps/data-plane/src/config/config-store.ts` | Opens the credential while resolving a paddock, and holds the keyring from boot config. |
| `apps/data-plane/src/proxy/proxy.ts`, `apps/data-plane/src/app.ts` | Use `upstreamAuthHeaders()`. ComfyUI `upstreamRaw` now authenticates. |
| Compose files, `scripts/new-stack.sh`, `.env.example`, `docs/DEPLOY.md` | Key env on control-plane and data-plane only. Key generation. Rotation, leak and rollback runbooks. Backup warning. |

---

## 4. Non-goals

- **KMS, Vault or HSM integration.** It can be revisited behind the same seal/open interface if a
  hosted tier needs it.
- **A general flock edit form in the console.** Only Replace, Remove and Test for the credential are
  added.
- **Upstream auth schemes other than Bearer:** no Basic and no custom header names.
- **Encrypting any other column.** Consumer API keys are already hashed, and licence and session
  secrets live in env.
- **A credential hint, last-4 or set-at timestamp.**
- **Removing the one-release plaintext tolerance.** That is the *next* release's job. It should be
  tracked as a follow-up ticket when this milestone closes.

---

## 5. Sequencing

The milestone depends on M2 (Kanboard #4489) for the admin API surface, and it can land before or
after M2's first release tag (D7). Suggested order, each step a test-first, independently mergeable
slice:

1. **Auth contract (D8).** Add the `upstreamAuthHeaders()` helper, use it at every call site
   including both `health()`s and ComfyUI `upstreamRaw`, and add bare-token validation. This fixes
   live behaviour on its own and has no crypto dependency.
2. **Crypto core (D1, D2).** Keyring parsing, seal/open, `kid`, AAD, and legacy detection in
   `@metamodels/connectors`, with unit tests: tamper, wrong AAD, unknown `kid`, duplicate `kid`, bad
   length.
3. **Key distribution (D3).** Boot validation in both apps, compose, `new-stack.sh`, `.env.example`.
4. **Write and read paths (D4, D5, D6 transition read).** Seal in `flocks-service`, open in
   `flock-health` and `config-store`, return `FlockView`, tri-state PUT, audit detail.
5. **Migration (D6).** `rewrap` (legacy pass, key rotation, `--to-plaintext`) and the
   `instrumentation.ts` boot pass. Real-Postgres tests cover a mixed table and a crash-resume.
6. **Console (D4).** Password input, marker, per-row Replace, Remove and Test.
7. **Admin API and OpenAPI (D7).** Schema, description, regenerate `docs/api/openapi.json`, version.
8. **Runbooks.** `docs/DEPLOY.md` rotation, leak, rollback and backup sections.
9. **End-to-end check** on an isolated compose project (own `-p`, non-default ports):
   - upgrade a stack that holds plaintext rows (including a `Bearer `-prefixed one) and confirm they
     are sealed and still proxy;
   - rotate a key and rewrap to 0;
   - run `--to-plaintext` and boot the previous image.

**Done means:** command output showing:

- the test suite green;
- a `psql` read of `flock.upstream_auth` on the e2e stack showing only `v1.` values;
- admin API `GET /flocks` bodies with `hasUpstreamAuth` and no `upstreamAuth`;
- `rewrap` reporting 0 legacy and 0 old-`kid` rows.

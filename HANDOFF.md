# Maintainer handoff

This repository is the product-neutral Platform Source for isolated mobile-app
deployments. Read `AGENTS.md`, `README.md`, `docs/ARCHITECTURE.md`, ADR 0013, and
ADR 0014, ADR 0017, and ADR 0018 before changing authentication, deployment, or request
portal behavior.

## Recovery experiment status

Recovery experiment status (2026-09-15): expansion is paused; retain the reviewed code and tests.
Use [the recovery delivery status](./docs/RECOVERY_DELIVERY.md) before resuming that work.
Existing v1 behavior and release/restore gates remain in force.

## Active invariants

The source pins the Worker auth library, auth CLI, Better Auth core and Expo
adapter to 1.7.29. The reference app and Expo client use Expo 58.1.2, React
Native 0.88.2 and SecureStore 58.0.4. The reference app uses Dev Client
58.0.22 and the Expo client uses WebBrowser 58.1.0. Host cookie reads and
prepared-session commits remain synchronous.
The account write hooks discard provider tokens. Follow the
[Google ID token cleanup procedure](docs/OPERATIONS.md#google-id-token-cleanup)
when adopting this revision.

2026-11-14 local dependency follow-up: the candidate uses jose 6.2.17 and
Nitro Modules 0.37.2, and pairs Vitest 5.1.0 with the supported Cloudflare
Vitest plugin 1.8.1. React DOM stays at the Expo-required 19.3.0. See
[PR review, compatibility decisions and checks](docs/DEPENDENCY_REVIEW_2026-11-14.md).
This does not change deployed source pins, installed apps or the native-device gate.

Source baseline on 2026-11-13: the reference app and Expo client used
Expo SDK 58.0.25, React Native 0.88.1, React 19.3.0 and their recommended
companion packages. The reference app uses Expo Dev Client 58.0.20. The Worker
pins Hono 4.13.18, which includes the earlier router fixes and the security fixes
in the [4.13.18 release](https://github.com/honojs/hono/releases/tag/v4.13.18).
AsyncStorage stays at 2.2.0, which SDK 58 still recommends;
PR #10 is closed without a storage migration. The root compiler is TypeScript
7.0.2; both Expo workspaces retain the SDK-recommended 6.0.3. CI checks Expo
dependency compatibility before the full workspace gate. The Better Auth
Expo adapter remains 1.6.23 and its synchronous storage contract is unchanged.
CI actions retain full SHA pins, pnpm 11.9.0 and Node 24; root Node types are
24.19.2 and Worker development types are 5.20261110.1. Worker runtime source,
compatibility date, bindings and migrations are unchanged. Product vendor
archives, installed applications and deployment source pins are not updated
by this source change. SDK 58 product adoption and signed-device sign-in /
restore validation remain separate gates. The reference app uses an explicit
Expo `registerRootComponent` entry point so both isolated and hoisted installs
resolve the application without a hard-coded `node_modules` path.

2026-11-11 local client security candidate: api-contract pins Zod 4.6.7;
expo-client pins Better Auth/core 1.7.7 while retaining Expo adapter 1.6.23
and its synchronous storage contract. Fetch 1.3.1 resolves to 1.3.2 to align
the plugin/client types. Package runtime source is unchanged. `pnpm check`
passed, including 40 Expo-client tests, 50 Worker tests and example web export.
All three archives were rebuilt for byeolsataro; exact hashes and local inputs
are in that product's `vendor/cloudflare-mobile-sync/security-update-20261111.json`.
The subsequent local Worker candidate pins Better Auth/auth CLI 1.7.7,
Hono 4.13.11, and Zod 4.6.7. Vitest 4.1.12, Vite 8.1.6, and source-map-js
1.2.2 remove the remaining Worker-path tool findings. `pnpm check` passes
with 51 Worker tests, including a fixed legacy-format signed cookie reading
existing records through real D1 authentication, cross-account/forged-cookie
denial, and unchanged stored account/record/mutation data. Normal session
expiry renewal remains allowed. Worker source, API and both migration sets
are unchanged from the deployed source. No remote deployment occurred.
The required whole-workspace gate also updates the reference app's SDK 57
patch/build dependencies and Worker test-tool dependencies. The expired
image-size exemptions are removed; the full audit has zero findings and the
peer check is clean. Wrangler remains 4.124.0 and the Workers test pool is
0.23.0; migration to its renamed plugin is separate from this security patch.
Product client archives and installed apps were not rebuilt or replaced.
Local checks do not establish GitHub-verified source/CI, remote deployment,
real Google sign-in/device restore, or human release approval.

- Android Google authentication is Credential Manager -> server-issued one-time
  nonce -> Google ID token -> Better Auth direct sign-in -> D1 session.
- Direct sign-in first creates an in-memory prepared session. A native host must
  commit it only inside its still-current serialized account operation, or
  abort it so only that attempt's server session is revoked. Do not expose the
  prepared token or cookie to product code.
- Only `{ token, nonce }` is accepted. Provider access/refresh tokens,
  caller-provided profiles, browser Google OAuth, callback routes, and explicit
  account linking are denied.
- Google Web client ID and Android application ID are public per-deployment
  metadata. No Google client secret is used.
- The Worker derives the user from the Better Auth session. Application data is
  always scoped to that user at the route and SQL boundary.
- Product/environment configuration lives in a private deployment repository,
  which pins a full source commit, tree, toolchain, and append-only migration
  hashes. Do not restore product Wrangler files here.
- Published migration files are immutable. `0004_mobile_auth_handoff.sql` is
  historical; do not edit or renumber it. The active nonce ledger begins at
  `0007_native_google_auth_attempt.sql`.
- Provider token storage is deliberately absent. Account deletion must not call
  server-side Google revoke with a nonexistent access token.
- Native hosts must use `revokeExpoSession`: revoke the exact authoritative
  Better Auth session before atomically comparing and clearing the Expo
  SecureStore cookie. Do not call `authClient.signOut` directly for host logout,
  and serialize sign-in/logout transitions so a replacement session cannot
  race local cleanup. The owned Expo adapter disables its persistent session
  cache and serializes complete response-application hooks; do not remove that
  stale-response fence or introduce a second account-bearing commit point.
- Do not deploy, mutate Cloudflare/D1/Google resources, publish packages, or
  change repository visibility without explicit owner authorization.
- The optional request portal is fail-closed by default. It uses `REQUEST_DB`,
  one-shot Google proof, Turnstile, Access JWT verification, and an append-only
  APP_DB request-purge ledger. Do not collapse the two databases, expose receipt
  secrets in URLs or logs, or let an operator manually complete an automated
  deletion case.

## Release gate

The pinned `react-native-nitro-google-signin` 2.3.1 adapter is conditional until
an Expo SDK 58 production-signed Android build verifies returning account, new
account picker, explicit button fallback, cancellation, nonce mismatch, expiry,
replay rejection, session restore, logout, and account deletion. Keep the
adapter seam so the native library can be replaced without changing Worker or
portable client contracts.

Run `pnpm check` and `git diff --check` for release candidates. Mark required
physical-device, signing, provider-console, DNS, D1, and deployment checks as
verified only with direct evidence.

Portal release evidence additionally includes the exact custom origin,
workers.dev/preview closure, Google JavaScript origin, Turnstile hostname,
Access audience and exact operator, both D1 migration sets and generations,
request-detail restore rehearsal, account-deletion restore rehearsal, retention
policy including the pending-age bound, and reject-only email routing. Keep both
portal feature flags false until their applicable evidence exists.

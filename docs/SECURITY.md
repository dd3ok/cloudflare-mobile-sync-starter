# Security model

Reviewed: 2026-08-26

## Trust boundaries

- The app, local data, request bodies, cursors, provider responses, and network
  failure states are untrusted.
- The Worker is the authorization boundary. It validates input and derives the
  user from a Better Auth session before application-data access.
- D1 and Worker secrets are server-side resources and never enter the app.
- Google signs identity tokens; Better Auth validates them. Email is profile
  data, not an account key.

## Principal controls

| Threat                       | Control                                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Stolen/replayed Google token | server-issued 256-bit nonce, five-minute TTL, digest-only D1 storage, atomic one-time consumption, Better Auth nonce and JWT verification |
| Browser OAuth bypass         | strict direct-ID-token body; callback and link routes return `404`                                                                        |
| Provider token exposure      | access/refresh token fields and caller profiles rejected; native branch stores no provider token in D1                                    |
| Cross-user access            | no application API accepts `userId`; every SQL operation is session-user scoped                                                           |
| Account takeover by email    | provider identity is `(google, sub)`; implicit email linking disabled                                                                     |
| Secret leakage               | only Better Auth keys are Worker secrets; logging excludes tokens, cookies, bodies, and provider profiles                                 |
| Oversized or malformed input | bounded streaming body parser plus strict Zod schemas and field limits                                                                    |
| Abuse                        | Cloudflare auth/sync rate-limit bindings and Better Auth route limits                                                                     |
| Account deletion race        | expected-subject header, fresh session, durable operation ID, cascading D1 deletion, recoverable PII-free receipt                         |
| Stale security rows          | once-per-minute cleanup for nonce attempts and deletion receipts                                                                          |
| Portal receipt theft         | 192-bit fragment then POST bearer, digest-only storage, constant-work comparison, uniform miss and rate limit                             |
| Portal account creation      | direct Google proof plus exact existing `(google, sub)` lookup; no portal session or sign-up                                              |
| Portal administrator bypass  | Access edge policy plus Worker-side signature, issuer, exact audience, time, type, and exact-email checks                                 |
| Restored request details     | append-only APP_DB purge ledger reapplied and verified before every portal response; failure returns maintenance `503`                    |
| Forgotten pending request    | immutable receipt-time maximum; text-bearing cases expire to `rejected/expired` before the existing seven-day terminal purge              |
| Support-email retention      | reject-only Email handler calls `setReject()` without reading message metadata or raw content                                             |

## Token policy

The client submits only the Google ID token and nonce required for authentication.
The Worker rejects access tokens, refresh tokens, expiry metadata, and
caller-supplied profiles. Better Auth passes the verified ID token to account
creation. The Worker's account create and update hooks set all three provider
token columns to NULL before the D1 write. See the
[upgrade procedure](./OPERATIONS.md#google-id-token-cleanup) for earlier rows.

The Better Auth session cookie is still a bearer secret. It is stored in Expo
SecureStore, sent only over HTTPS, never logged, and revoked on sign-out or
account deletion.

The optional request portal has no reusable user session. Google and Turnstile
tokens are transient, and Access is used only for operator routes. Application
logs must continue to exclude request text, response text, receipts, Google
subjects and fingerprints, Access emails, IP addresses, and user agents.

## Known conditional risk

`react-native-nitro-google-signin` 2.0.0 is new. It is isolated behind
`NativeGoogleCredentialProvider` and is not considered production-approved until
the signed physical-device gate passes. The replacement boundary is deliberately
small so a standalone Expo Module can replace it without changing server or
portable sync contracts.

The 2026-11-11 dependency update removes the expired Metro image-parser
exceptions. The remaining Metro dependency on `image-size` resolves to 2.0.4;
newer Metro uses its own parser. The whole-workspace audit has no ignored
advisories. Builds still accept only reviewed repository assets and CI keeps
its hard timeout. These build tools are not part of the deployed Worker.

The dependency audit also runs every Monday at 00:17 UTC and can be started
manually from GitHub Actions. Dependabot alerts remain open. The scheduled job
uses read-only repository permission, installs no workspace dependencies, and
fails once an exception expires, so a quiet repository cannot silently pass the
review deadline. Updates still require normal CI review; dependency changes are
not auto-merged.

## Historical migration

The old browser handoff runtime is gone. `0004_mobile_auth_handoff.sql` remains
unchanged only because migration history is append-only; its table is unused by
active code. ADR 0014 is the current security decision.

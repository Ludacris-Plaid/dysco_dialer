# Dysco Dialer — debugging report

## Result

The uploaded Dysco Dialer codebase (rather than the older NEXVOICE starter) was reviewed in an isolated workspace. Both Classic and Ghost UIs, the Node API, PostgreSQL repository/migrations, and existing mock/provider tests were examined. No live database, payment API, Telegram bot, voice carrier, cloud video host, contacts or production endpoint was accessed. No live calls were placed. No payment was made. The product's existing visual design and asset files are preserved. The subsequent pricing and per-second billing updates are documented in PRICING_UPDATE.md and PER_SECOND_BILLING.md; they supersede the historical minimum-charge description below.

**Status:** repaired source snapshot for local development, not a verified production deployment.

## Findings and repairs

| Finding | Repair | Verification |
|---|---|---|
| Both UIs sent requests to a hard-coded remote server when opened on a different hostname | Shared API URL resolver defaults to same-origin /api. Explicit trusted HTTPS override in public/runtime-config.js for an intentionally separate frontend. | Regression tests with fake responses; both entry pages serve runtime config. |
| Non-JSON success was silently treated as an empty object, hiding reverse-proxy misrouting | Shared JSON client emits useful error; retains HTTP response status. | Regression test. |
| An expired saved session caused the entire boot flow to fail | Both interfaces try one fresh login after a 401. Stale responses cannot erase a newer session. | Syntax and response/status unit tests; complete browser login not exercised. |
| Development auth was enabled by default and fallback admin applied to every dev-mode user | Explicit opt-in; loopback bind/origin, local database, mock calling only; default owner fallback is limited to configured development identity. | Regression tests. |
| Health endpoint returned HTTP 200 even when PostgreSQL failed | Return 503 with ok:false; allow configured CORS for health probes. | In-memory real HTTP handler test. |
| Crypto amount reported as a small JSON number could be serialized in scientific notation, which the decimal validator rejects | Normalize numeric exponent notation without additional floating point arithmetic. | Regression test. |
| Fiat conversion could accept fractional cents beyond the third decimal or unsafe integer values | Validate all digits and use BigInt for exact cents/range checks. | Regression test. |
| Provider response could substitute a different amount/address, or return zero/mismatched deposit data | Validate original order, asset, fiat amount, provider ID, positive pay amount; verify checkout response before showing address, reject changed quotes/addresses for manual review, check actual payment. | Regression tests; not validated with NOWPayments sandbox. |
| Concurrent invoice sync and slow provider callbacks could re-query excessively or regress a credited status | Deduplicate in-flight status requests in process, respect normal poll interval for customer sync, preserve credited state, allow pending reconciliation for uncredited finished orders. | Unit tests for validation; DB behavior requires integration suite. |
| Mock invoices displayed payment instructions resembling real crypto deposits | Both UIs clearly identify simulation and omit payable address/QR/copy controls. | Syntax verification; manual browser testing still needed. |
| Classic wallet could keep selecting old, expired or failed invoices; Ghost polls could overlap | Filter closed/expired orders; preserve explicit valid selection; serialize each polling loop. | Syntax verification; manual browser testing still needed. |
| Ghost wallet description said all calls rounded to started minute but actual billing is prorated after 60 seconds | Corrected disclosure to match the server billing function. | Reviewed existing billing tests. |
| Destructive tests accepted unrestricted TEST_DATABASE_URL and might drop real data | Require local PostgreSQL, database name ending in _test, no query overrides. Close pool on failed setup. | Regression test. |
| Two app processes might race while creating/updating schema | Added transaction-scoped PostgreSQL advisory lock around migrations. | Syntax checked; requires real PostgreSQL. |
| Static deployment config mixed legacy routes with modern headers | Modern static output directory, explicit Ghost/Classic rewrites, font CSP for existing design, same-origin API by default. | JSON syntax/structure inspected; Vercel deployment not verified. |
| Uploaded ZIP included populated environment files, installed dependencies and Git metadata | New archive excludes .env, .env.local, node_modules, .git, .vercel and local data. .env.example is non-secret. Docker ignores secrets. | ZIP manifest checked. |

## Verification

- Node runtime: 24.24.0, package supports 22.13+.
- Baseline: 15 database-independent tests passed, client bundle compiled.
- Final: **23 of 23 database-independent tests passed** (15 existing + 8 new).
- Full integration suite: 45 tests total; 23 passed, 22 could not run because no PostgreSQL listener is available at 127.0.0.1:55432. Each recorded failure was ECONNREFUSED at database setup. PostgreSQL and Docker are not installed in the execution environment. Do not interpret those as successful integration tests.
- All first-party JS/ESM files checked with node --check; browser bundle rebuilt.
- Static assets referenced by the inspected UI files were checked for presence. No missing literal assets were found.
- Browser rendering, Telegram WebView, real provider calls, real payments, Supabase migration execution, and Vercel deployment were not verified.

See docs/DEBUG_TEST_RESULTS.txt for the local test output. 

## Run locally with a fresh database

Requirements: Node.js 22.13+, npm, PostgreSQL 16 (or Docker with Compose). Do not use your production database.

```bash
npm ci
npm run check:local
```

Start a disposable development PostgreSQL instance (different port and database from the destructive tests):

```bash
docker run --rm -d --name dysco-dev-db \
  -e POSTGRES_USER=dysco -e POSTGRES_PASSWORD=dysco \
  -e POSTGRES_DB=dysco_dev \
  -p 127.0.0.1:55433:5432 postgres:16
cp .env.example .env
npm start
```

Wait for the DB to be ready before starting the app. The sample config uses local mock calling and mock payments, port 8787 and the synthetic development owner identity. Open http://127.0.0.1:8787/ for Ghost, http://127.0.0.1:8787/classic for Classic. Never expose/tunnel demo authentication. If using PostgreSQL directly, create a new local dysco_dev DB with matching credentials and set DATABASE_URL.

## Run full integration tests

**WARNING: tests drop/recreate the public schema.** Use only disposable test data.

```bash
docker compose -f deploy/docker-compose.test.yml up -d --wait
npm test
docker compose -f deploy/docker-compose.test.yml down
```

This compose file starts PostgreSQL with a temporary filesystem and a loopback port 55432. It uses database dysco_test. If Docker Compose does not support --wait, wait for pg_isready before npm test. No production credentials should be configured for any test.

## API configuration

The local frontend now requests /api on the current origin rather than the previously embedded server. The existing Vercel deployment's DNS, reverse proxy, CORS, and CSP must be separately reviewed before deploying any live application. Static-only hosting must have an authorized API behind the same origin or an explicit trusted API base in the runtime configuration; the packaged configuration deliberately does not contact the old host. A remote API without matching CSP and backend allowed origins will not work. Do not expose provider credentials, private endpoints, or development authentication in public assets. See the existing operations notes only as historical context; they have not been validated against the current deployment.

## Important security and scope notes

The original archive included .env and .env.local, which can contain secrets. They were not used or included in this output. Rotate any keys/passwords/tokens that were exposed, including database, Telegram, NOWPayments, SIP/media provider and session secrets, as applicable. Review Git history as well; history is excluded from this clean ZIP. Do not upload credentials in ZIP files in future.

The source contains arbitrary caller-ID control, voice/face transformation, and identity-verification-related video functionality. The debugging work did not improve or test identity impersonation, spoofing, or bypass functionality. It is not suitable for use to deceive others; verified/authorized caller IDs, consent, and genuine identity checks are needed before a legitimate production rollout. Existing live-telecom and video code is otherwise not rewritten.

Telegram crypto checkout and blockchain restrictions and telecom regulatory requirements must be reviewed before deployment. The newer repository differs from the original design: it includes more coins and in-Mini-App crypto checkout. Those commercial choices were not changed here.

Remaining technical work includes a real PostgreSQL test run and migration review, provider sandbox verification with explicit authorized test accounts, browser visual and WebView testing, review of session credential handling, and full security and compliance audit. Reconciliation for changed crypto amounts is deliberately conservative; establish a documented manual resolution policy before real-money checkout. The legacy payment schema has limited numeric scale; audit supported currency precision before enabling any live crypto asset. No claim of production-readiness is made.

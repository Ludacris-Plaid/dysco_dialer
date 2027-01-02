# Dysco maintenance audit — purple-branded baseline

## Scope

This is a conservative reliability patch on top of the previous purple-branded
source archive. It is not a redesign or a new calling system.

The previous archive's 317 files are retained. Only eight pre-existing source
or package files changed. Source files for pricing, repository and schema,
authentication, platform lists, video agent, media transport, CSS, HTML and
the logo asset are byte-for-byte unchanged. No environment files containing
live secrets were read or packaged, and no production deployment occurred.

Unchanged intended behavior:
- Ghost and Classic interfaces and purple logo.
- Standard voice rate: USD 0.50 per minute, billed per second.
- Existing token accounting and NOWPayments configuration, including BTC,
  LTC and USDT TRC20. Existing other configured currency options remain as
  they were; this maintenance release does not alter provider choices.
- Existing admin and tenant boundaries, routes, Android session workflow,
  supported app catalog, and cloud host configuration.
- Video sessions do not bill loading, warming, ringing or idle time.
  Charges rely on verified connected-call seconds, not session age.
- No Dysco-to-Dysco calling.

## Repairs

| Area | Issue | Repair |
| --- | --- | --- |
| Shared browser API client | Hung requests and response bodies could leave UI indefinitely busy | Abort stalled requests after 120 seconds, preserve caller cancellation and HTTP errors, do not automatically retry mutations |
| Ghost health polling | Health read could hang | Bound the health request to 10 seconds |
| Ghost media teardown | Closing an AudioContext is asynchronous; rejected close promises could escape cleanup | Catch close rejections, including repeated cleanup after a permission prompt |
| NOWPayments adapter | Invalid success JSON or interrupted response body could masquerade as a payment or throw a misleading error | Reject invalid response shape, normalize transport failures as provider errors, preserve failure details |
| Database migrations and transactions | Rollback failure could replace the actual exception and recycle the broken connection | Reuse transaction helper, preserve original error, discard connection if rollback fails |
| PostgreSQL pool | Idle client connection errors could emit an unhandled error | Attach a logging listener |
| Server start/shutdown | Workers could start before listen succeeded; shutdown could run twice | Start workers after successful listen, clean up on startup failure, make shutdown idempotent |
| Background maintenance | Slow reconciliation, cleanup and host checks could overlap; synchronous exceptions could escape | Single in-flight task per schedule; handle errors; stop and drain pending work before pool shutdown |
| Configuration | Infinity, NaN or oversized timer intervals could cause pathological timer behavior | Reject invalid interval and port configurations at startup; retain defaults and lower clamps |

These are intentionally narrow failure-path changes. A request timeout does
not prove the operation was canceled on the server. Refresh the current
operation status before retrying a payment or session creation. No mutation
is automatically retried by the new client.

## Test evidence

- 47 JavaScript files passed syntax checks.
- Frontend bundle built successfully.
- 47/47 local tests passed, including eight new reliability regression tests.
- Full test suite: 47 passed, 20 database tests blocked by connection refusal
  to the disposable PostgreSQL endpoint at 127.0.0.1:55432. No production
  database was accessed.
- The real Vast/Android host, genuine camera passthrough and native third-party
  call event adapter remain unverified. No live native call, carrier call or
  payment was made.

See docs/MAINTENANCE_LOCAL_TESTS.txt and docs/MAINTENANCE_INTEGRATION_TESTS.txt.

## Apply and finish acceptance

Use this source in your existing environment, retaining private deployment
configuration separately. Install dependencies with `npm ci`, run
`npm run check:local`, then start a disposable database using the existing
deploy/docker-compose.test.yml and execute `npm test` with the disposable
TEST_DATABASE_URL. Never point the destructive integration suite at a
production database. See FULL_AUDIT_AND_LIVE_ACCEPTANCE.md for the per-platform
acceptance checklist and scripts/cloud-host-diagnostics.sh for redacted
diagnostics.

The lack of genuine remote camera passthrough and independently verified native
call events in the current evidence remains a deployment blocker for
certifying paid third-party video calls. Keep the meter unconfigured until
verified. The earlier walkthrough remains included in
VIDEO_CALL_USER_EXPERIENCE.md. No new video calling functionality is claimed.

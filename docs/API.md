# HTTP API

All `/api` routes except `/api/config` and `/api/auth` require `Authorization: Bearer <session-token>`. Bodies are JSON. IDs are opaque. Errors return `{ "error": "message" }`.

| Method | Route | Purpose |
|---|---|---|
| GET | `/health` | Database and adapter health |
| GET | `/api/config` | Surface config, coins, carrier/payment adapter names |
| POST | `/api/auth` | Verify Telegram `initData`, create/load user and personal workspace, return session token |
| GET | `/api/me` | User, workspace, wallet, admin flag |
| POST | `/api/voice/credentials` | Short-lived SIP.js credentials for the current user |
| POST | `/api/quote` | `{destination}` returns tariff, max seconds, available balance, configured lines |
| GET | `/api/calls` | User/workspace call history |
| POST | `/api/calls` | `{callerId,destination,idempotencyKey}` creates wallet hold, call, job, and line lease atomically |
| GET | `/api/calls/:id` | Current call state and receipt fields |
| POST | `/api/calls/:id/end` | Cancel before origination or hang up live call |
| GET | `/api/wallet` | Balance, reserved amount, ledger entries |
| GET | `/api/packages` | Enabled credit packages |
| GET | `/api/orders` | Current user's orders |
| POST | `/api/orders` | `{packageId,coin}` creates order and NOWPayments payment instructions |
| GET | `/api/orders/:id` | Current order |
| POST | `/api/orders/:id/sync` | Force provider status lookup and exact reconciliation |
| GET/POST | `/api/contacts` | List or upsert contacts |
| GET | `/api/admin` | Owner overview: stats, devices, rates, packages, active calls, orders, mismatches |
| POST | `/api/admin/rates` | Upsert destination tariff |
| POST | `/api/admin/carrier/:id/provision` | Optional device fallback caller ID and capacity update |
| POST | `/api/admin/carrier/health` | Probe FreeSWITCH gateway registration state |
| POST | `/api/admin/cdr/sync` | Import recent paginated SIPUP CDR rows |
| POST | `/api/admin/calls/:id/resolve` | Settle a call held in `review` with operator-verified seconds |
| POST | `/hooks/nowpayments` | Signed IPN callback; same reconciliation as status sync |
| POST | `/freeswitch/xml` | Basic-authenticated XML-CURL directory and dialplan provider |

## Call creation

`callerId` accepts 3 to 32 digits with optional `+`. No verification list applies. `destination` must be E.164. The same user, idempotency key, caller ID, and destination returns the original call. Reusing the key for different inputs returns 409.

A tenant has one active call. Gateway allocation locks a line and counts unexpired leases atomically. Exhausted capacity rejects before a wallet hold is created.

## Order states

`creating`, `waiting`, `confirming`, `confirmed`, `sending`, `partially_paid`, `finished`, `failed`, `expired`, `refunded`, `review`.

Only `finished` with exact provider evidence credits the wallet. The order row and `payment:<order-id>` ledger reference are unique, so repeated polling and IPN callbacks are harmless.

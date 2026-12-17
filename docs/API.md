# HTTP API contract (starter)
All `/api` endpoints except config/auth require `Authorization: Bearer <token>`. Optional `X-Tenant-Id` must refer to authenticated membership; default personal. All token values are integer milli-NXT; times are Unix milliseconds unless `max_seconds` or `seconds`. Error format `{ "error": "..." }`. Endpoints are same-origin. IDs are opaque. Never send an admin flag from the client. Current call polling is 1s.

| Method | Endpoint | Input / result |
|---|---|---|
| GET | /health | `{ok:true}` |
| GET | /api/config | surface, demo, cryptoEnabled, voiceEnabled, botUsername |
| POST | /api/auth | `{initData}` Telegram or `{widget}` signed web login; demo `{}`; returns token |
| GET | /api/me | user, admin, membership, workspaces, wallet balance/reserved |
| GET | /api/rates | enabled rate rows |
| POST | /api/quote | `{callerId,destination}` → both normalized numbers, label, rate, maxSeconds, available; caller ID must be verified |
| POST | /api/calls | `{callerId,destination}` → `{call,voiceToken}`; revalidates caller ID and reserves wallet |
| GET | /api/calls | recent scoped calls |
| GET | /api/calls/:id | scoped call status; demo advances time |
| POST | /api/calls/:id/end | `{}`; release after verified termination, 202 pending live |
| GET | /api/wallet | balance, reserved, ledger |
| GET | /api/packages | configured packages on crypto-enabled web |
| GET | /api/orders | scoped orders on crypto-enabled web |
| POST | /api/orders | `{packageId,coin}`; create payment, web only |
| GET | /api/orders/:id | order status and payment fields, web only |
| POST | /api/orders/:id/simulate | `{}`; loopback demo only, idempotent |
| GET | /api/caller-ids | current user caller-ID inventory and verification status |
| POST | /api/caller-ids | `{number,displayName}`; creates a pending verification request |
| GET | /api/carrier/status | owner-only SIPUP API and FreeSWITCH ESL health probes |
| POST | /api/admin/caller-ids/:id/verify | `{method,evidence}`; owner-only verification with audit record |
| GET | /api/contacts | personal contacts in tenant |
| POST | /api/contacts | `{name,number}` upsert |
| GET | /api/admin | owner-only aggregate counts/rates/packages/orders/calls |
| POST | /api/admin/rates | `{prefix,label,rate,enabled}`; demo owner only |
| POST | /hooks/nowpayments | signed JSON, backend provider re-fetch; live web only |
| POST | /hooks/twilio/voice | signed form; sessionId; returns TwiML |
| POST | /hooks/twilio/child?id=... | signed form, child status |
| POST | /hooks/twilio/dial-end?id=... | signed form, final duration settlement |

Runtime persistence remains SQLite in this build; the Supabase migration is not yet wired into the running repositories. SIPUP API/FreeSWITCH utilities are included, but the active live call handler remains Twilio. Live integration contracts are subject to actual provider sandbox validation. Provider paths must match public origin exactly. Call charge calculated from finalized server duration. Order credit requires `finished` and matching provider data. No endpoint for client-side live balance modification.

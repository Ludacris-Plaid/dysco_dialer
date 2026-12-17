# Delivered vs. planned

| Feature | Status |
|---|---|
| Responsive animated Dysco Dialer UI | Implemented; browser visual QA pending |
| Separate Caller ID and Destination fields | Implemented |
| Tenant-scoped caller-ID inventory | Implemented in SQLite runtime; verified/pending/rejected/suspended states in schema |
| Caller-ID submission and owner verification workflow | Implemented; evidence/method required |
| Caller ID persisted in calls/history/receipt | Implemented |
| Demo call lifecycle, wallet, cap, history | Implemented and API-tested |
| Integer wallet reservations and immutable ledger | Implemented and tested in SQLite runtime |
| Telegram signed authentication | Implemented; live bot-domain test pending |
| NOWPayments checkout/IPN | Integration code; live/sandbox validation pending |
| SIPUP account/device/CDR API client | Implemented as server module; credentials and live API validation pending |
| FreeSWITCH ESL command client | Implemented as server module; live daemon validation pending |
| Four SIPUP gateway templates | Included; host-specific transport and secrets must be rendered |
| Four-line gateway pool allocator | Implemented and unit-tested |
| Supabase PostgreSQL migration, RLS, reserve/settle RPCs | SQL implemented; not applied to a live project or wired into app repositories |
| Supabase active persistence in Node runtime | Planned, not implemented |
| Browser WebRTC SIP.js registration and call media | Planned, not implemented |
| FreeSWITCH originate/event/settlement pipeline | Planned, not end-to-end wired |
| Active live voice adapter | Legacy Twilio path; SIPUP path not production-connected |
| Admin dashboard and caller-ID verification queue | Implemented in current SQLite runtime |
| Redis, WebSockets, production deployment | Planned |

All rates and demo credits are illustrative. Ten automated tests pass locally. No external carrier call, live payment, live Supabase migration, or browser media test was performed.

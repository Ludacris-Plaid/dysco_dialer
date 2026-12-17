# Implementation status

Active runtime is the MVP in this repository.

- Supabase PostgreSQL schema and migrations: active.
- Node API and Telegram Mini App: active.
- Arbitrary caller-ID spoofing on every call through FreeSWITCH channel variables: active.
- Four SIPUP gateway templates, ESL command client, persistent event client, XML-CURL directory: implemented.
- Browser SIP.js registration and call media: implemented in frontend; requires HTTPS/WSS FreeSWITCH host for live validation.
- NOWPayments BTC/LTC/USDT checkout, QR, status polling, IPN, active reconciliation, exact decimal checks: implemented.
- Wallet reservations, ledger, call state machine, durable jobs, gateway leases, hard cap, recovery, CDR import: implemented and tested.
- Local `.env` uses mock carrier and mock payments adapters because SIPUP, FreeSWITCH, Telegram bot, and NOWPayments credentials are not yet supplied. Supabase database is real.
- Production validation still required against real SIPUP, FreeSWITCH, NOWPayments, and Telegram clients.
- Voice FX pitch/gain preset panel and AudioWorklet are implemented for live browser media; recording/transcription are post-MVP.
- HLR validation add-ons and team/reseller roles are post-MVP.

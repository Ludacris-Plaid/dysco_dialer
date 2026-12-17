# SIPUP integration

SIPUP is the outbound SIP carrier. It does not originate calls through its REST API; FreeSWITCH registers each SIPUP device and originates the outbound leg.

## REST adapter

Implemented in `src/carriers/sipup-client.mjs`:

- `GET /api/v1/account/balance` -> `accountBalance()`
- `GET /api/v1/external/devices` -> `listDevices()`
- `GET /api/v1/external/devices/{id}` -> `device(id)`
- `PATCH /api/v1/external/devices/{id}/caller-id` with `{number,name}` -> `updateDeviceCallerId(id,number,name)`
- `PATCH /api/v1/external/devices/{id}/srtp-encryption` with `{enabled}` -> `updateDeviceSrtp(id,enabled)`
- `GET /api/v1/cdr` -> `cdr(params)`
- `GET /api/v1/cdr/export.csv` -> `cdrExport(params)`
- validation quote, jobs, items, export methods

Bearer authentication, per-key rate limits, error statuses, and full `Retry-After` seconds/HTTP-date support are implemented. GET requests retry on timeout, 429, and 5xx. Mutating PATCH requests are never blindly retried.

## Caller ID spoofing

SIPUP permits arbitrary caller-ID presentation on supported routes. Every customer call sends the entered caller ID on the outbound SIP channel using FreeSWITCH:

- From / `origination_caller_id_number` / `effective_caller_id_number`
- `sip_from_user` and `sip_from_host`
- `P-Asserted-Identity`
- `Remote-Party-ID`

No customer caller ID is pre-approved, stored as an allowlist, or matched to a device. The RIP route and receiving network can still override presentation.

The device API PATCH changes the provisioned fallback on a device. It is optional and only exposed through owner line provisioning. It is not part of the per-call path.

## Capacity

One FreeSWITCH gateway is configured per device. PostgreSQL leases reserve `max_concurrent` capacity atomically. Change device capacity in the Admin tab only to values supported by the SIPUP account and route.

## Gateway prerequisites

- `sipup_01` through `sipup_04`, each with its own SIPUP username, password, device API ID, and fallback caller ID.
- SIP realm/proxy `sip.sipup.org`; confirm transport, port, TLS/SRTP, codec, source-IP, and concurrent limits for the actual account.
- Health requires ESL gateway state `REGED`.
- Account balance must cover provider termination charges independently of customer wallets.

## CDR

`POST /api/admin/cdr/sync` reads recent JSON pages with cursor pagination. Rows are stored raw by provider ID and content hash. Matching by destination, caller ID, and duration marks the call `matched` or `mismatch`. Provider cost is used for margin reporting.

## Provider confirmation list

- Exact CLI header precedence on CLI, non-CLI, and TDM routes.
- Arbitrary CLI restrictions per destination country and number type.
- Transport/TLS/SRTP support and source-IP allowlist.
- Concurrent channel limit per device and account.
- Billing increment and CDR publication delay.
- Whether `source` in CDR identifies the gateway device or another leg identifier.

# SIPUP integration notes for Dysco Dialer

## Confirmed from SIPUP's published material

- SIPUP provides outbound SIP connectivity for a customer-owned softphone/PBX/calling platform; it does not provide a hosted PBX or emergency calling.
- SIPUP's documented softphone setup uses `sip.sipup.org` as the SIP server/domain. Confirm exact per-device transport and port in the account/device settings before production.
- The operator's four lines are four separate SIP credentials and must be represented as four independently registered FreeSWITCH gateways.
- SIPUP's REST API is documented at https://sipup.org/api-docs and authenticates with a Bearer API key.
- Documented REST operations include account balance, device listing/details, device Caller ID updates, CDR retrieval/export and number validation jobs.
- The API's device ID is the numeric ID returned by the device list, not the SIP username. Device API responses do not include SIP passwords.
- `PATCH /api/v1/external/devices/{deviceId}/caller-id` changes the Caller ID configured on a SIP device. This is device-level configuration, not a documented per-call originate argument.
- SIPUP's outbound-trunk page says Caller ID presentation depends on route and receiving network, and customers must use numbers they own or are authorized to present.
- The published API documentation does not describe a REST endpoint to originate a phone call. Origination is performed by the customer's PBX/softswitch over SIP.

## Integration rules

1. Use FreeSWITCH (or an equivalent PBX/softswitch) for SIP registration and call origination.
2. Configure one gateway per SIPUP device. Do not share credentials across gateways.
3. Keep SIP passwords and the SIPUP API token server-side.
4. Use the SIPUP API for documented device administration, balance and CDR tasks.
5. Do not update the shared device Caller ID for every call. Concurrent customer calls would race against one mutable device setting.
6. Dysco Dialer may expose a free-form Caller ID field, but backend validation must require a verified number assigned to the tenant/user and supported by the selected route.
7. Until SIPUP confirms a per-call CLI mechanism for the actual account/route, send only the device's provisioned Caller ID.
8. Import CDRs with pagination and deduplicate by provider record ID. Keep the raw provider record for reconciliation.
9. Respect API scopes and rate limits; handle 401/403/402/422/429/503 distinctly. Honor `Retry-After` for rate limiting and temporary service errors.

## Four-line configuration inventory

Fill these values from the SIPUP device panel. Do not put actual passwords in this document or commit them.

| Gateway | SIP username | Device API ID | Provisioned Caller ID | Secret reference | Enabled |
|---|---|---|---|---|---|
| sipup_01 | operator supplies | operator supplies | operator supplies | secret-manager ref | false until tested |
| sipup_02 | operator supplies | operator supplies | operator supplies | secret-manager ref | false until tested |
| sipup_03 | operator supplies | operator supplies | operator supplies | secret-manager ref | false until tested |
| sipup_04 | operator supplies | operator supplies | operator supplies | secret-manager ref | false until tested |

## API examples

List devices:

```sh
curl -sS https://sipup.org/api/v1/external/devices \
  -H "Authorization: Bearer ${SIPUP_API_KEY}" \
  -H 'Accept: application/json'
```

Read balance:

```sh
curl -sS https://sipup.org/api/v1/account/balance \
  -H "Authorization: Bearer ${SIPUP_API_KEY}" \
  -H 'Accept: application/json'
```

Read CDR (dates are interpreted in the account's configured timezone; one request covers up to 31 days):

```sh
curl -sS 'https://sipup.org/api/v1/cdr?date_from=2026-12-01&date_to=2026-12-02&limit=100' \
  -H "Authorization: Bearer ${SIPUP_API_KEY}" \
  -H 'Accept: application/json'
```

The API documentation shows Caller ID updates with a `number` and optional `name` body. Treat that as controlled device provisioning, not a customer call-time override:

```sh
curl -sS -X PATCH 'https://sipup.org/api/v1/external/devices/DEVICE_ID/caller-id' \
  -H "Authorization: Bearer ${SIPUP_API_KEY}" \
  -H 'Content-Type: application/json' \
  --data '{"number":"AUTHORIZED_NUMBER","name":"Approved business identity"}'
```

Do not run the update example against production as part of automated tests.

## Open questions to resolve with SIPUP support

- Exact SIP transport/port and whether TLS is available for these four devices.
- Whether IP authentication or source-IP allowlisting is supported for the account.
- Whether per-call asserted identity is supported for the selected route, and the exact SIP header/format required.
- Whether each device can present multiple pre-verified numbers, or only its configured device Caller ID.
- Route-level CLI restrictions by destination country and the expected billing increments.
- Expected CDR publication delay and whether provider CDRs expose a unique stable record ID for every call leg.
- Concurrent call capacity per device and any account-level traffic limits.

## Sources

- https://sipup.org/api-docs
- https://sipup.org/outbound-sip-trunks
- https://sipup.org/faqs
- https://sipup.org/instructions

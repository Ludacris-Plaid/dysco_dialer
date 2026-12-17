# FreeSWITCH SIPUP edge

This folder contains gateway and dialplan templates for four independent SIPUP registrations. Render the `.xml.template` files using a deployment secret manager. Do not commit rendered files or SIP passwords.

The four gateways are independent registrations. Their usernames, passwords, provider device IDs and provisioned caller IDs must remain distinct. Do not change a shared gateway's Caller ID during an active call. A caller identity must match the line's provisioned and approved identity before routing.

FreeSWITCH must have `mod_sofia`, `mod_event_socket`, `mod_xml_curl` and a WebRTC-capable internal profile configured. The application ESL port should bind to loopback/private networking only. The sample templates are not a complete WebRTC directory service; use `docs/OPERATIONS.md` for the remaining deployment checks.

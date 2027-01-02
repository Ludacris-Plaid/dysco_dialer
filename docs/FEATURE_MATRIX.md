# Feature matrix — V8

| Area | Feature | State |
|---|---|---|
| Auth | Telegram Mini App `initData` login, replay protection, owner role | Implemented |
| Dialer | Custom caller ID, destination, locks, recents and saved contacts | Implemented |
| Dialer | CNAM lookup with device-level toggle | Implemented |
| Modes | Voice calling and experimental KYC Studio | Implemented; KYC requires live host |
| Media | SIP.js over WSS to FreeSWITCH, OPUS/PCMU/PCMA | Implemented |
| Media | Authenticated TURN credentials per call | Implemented |
| Media | Fresh microphone capture at answer, Restore mic, silent-mic warning | Implemented |
| Calls | Timer, isolated status line, floating END, inline keypad/FX trays | Implemented |
| Calls | Mute, hold, speaker routing, DTMF | Implemented |
| Calls | Six telemetry boxes and packet-health warning | Implemented |
| Voice FX | Pitch, gain, clarity, drive, ring, wet/dry and presets | Implemented |
| IRIS | Outgoing processed-voice monitor with FX pitch and wet readout | Implemented |
| Billing | Per-second settlement, no one-minute minimum | Implemented |
| Billing | Standard voice rate $0.50/min with destination overrides | Implemented |
| Wallet | Crypto checkout, invoice polling, signed reconciliation | Implemented |
| Profile | Microphone volume, speaker volume, CNAM toggle | Implemented |
| Profile | Destructive sign-out with confirmation, placed last | Implemented |
| History | Call list, receipts, contacts, recordings, export | Implemented |
| Admin | Users, tenants, lines, rates, orders, service health | Implemented |
| KYC Studio | Cloud Android screen, touch, audio, presets | Experimental |
| Docs | In-app guide with interactive dialer replica | Implemented |
| Tests | Local source/build tests; isolated full suite | Implemented |
| Hardware | Live Telegram device audio across all Android WebViews | Pending field validation per device |

# Dysco user guide and dialer replica

This document mirrors the in-app guide. The live, interactive version is opened from **Profile → Instructions & user guide** and renders the same replica with tappable markers.

## The dialer, control by control

| Marker | Control | What it does |
|---|---|---|
| 1 | Balance | Shows available DTK. Opens Wallet for packages, invoices and history. |
| 2 | Recents | Saved contacts and recent destinations. Selecting one fills the destination; it never dials automatically. |
| 3 | Caller ID + lock | Number presented to the destination. The lock keeps it for future calls. Use only an identity you are authorised to present. |
| 4 | Destination + lock | International destination number. Backspace removes the default `+1` or any digit. The lock keeps it between calls. |
| 5 | Keypad | Enters caller ID or destination digits. During a live call, the Keypad control sends DTMF instead. |
| 6 | Voice / Script Studio | Voice places a phone call. Script Studio writes three AI call-script versions for 2.5 DTK. |
| 7 | Call button | Reserves credit, connects the carrier and opens the live call screen. Disabled until the destination is valid. |

### CNAM

When CNAM lookup is enabled in Profile, Dysco may resolve a caller name for the destination. Turn it off to prevent lookup requests; the dialer then shows `cnam off`.

## Live call screen

- **Timer** is its own block and never shares a row with billing.
- **Status line** sits directly beneath the timer: Connecting, Ringing, Connected or Ending.
- **Charge and rate** sit on separate rows below the status.
- **IRIS outgoing FX monitor** analyses your sender track, not the remote party. It shows input level, applied FX pitch and wet mix.
- **Six telemetry boxes** show packets in, packets out, latency, packet loss, jitter and negotiated codec.
- **Primary controls**: Mute, Hold, Speaker.
- **Tool tray**: Keypad and Voice FX. Opening one closes the other.
- **END CALL** floats at the bottom and remains reachable at every scroll position.
- **Restore mic** reopens capture after a permission or device interruption.
- **Enable sound** appears when WebView blocks remote playback.

## Voice FX

| Preset | Character |
|---|---|
| Clean | Light presence lift, mostly dry |
| Deep | Lower pitch, stronger body |
| Bright | Higher pitch, added clarity |
| Robot | Ring modulation plus drive |
| Monster | Very low pitch, heavy saturation |
| Alien | High pitch, hard ring |
| Reset | Dry, unprocessed voice |

Controls:

- **Pitch** `-24…+24` semitones
- **Gain** `0.1…5`
- **Clarity** `0…1`
- **Drive** `0…1` saturation
- **Ring** `0…1` metallic modulation
- **Wet / dry** `0…1`; lower values blend the dry voice back in

Heavy drive or ring reduces intelligibility. Start around 50–70% wet.

## Calling options in Profile

- **Microphone volume** `0–200%`, applied through the FX input gain.
- **Speaker volume** `0–100%`, applied live to remote playback.
- **Call authorization** `1–60 min`; credit is reserved against the selected limit, capped by balance and the server maximum.
- **CNAM caller lookup** on/off.
- Preferences persist on the device.

**Sign out of this session** is the final action at the bottom of Profile. It is styled as destructive and opens a confirmation dialog. Signing out ends an active call but keeps the account, credits and history.

## Script Studio

Script Studio takes three inputs — Context, Desired outcome, Additional details — and returns three AI call-script versions for **2.5 DTK**. Select a version, edit it in the plain-text editor, export `.txt`, or open the full-screen Reader with large text, autoscroll and spacebar pause/resume. During a live call, **Reader** opens the selected script without ending the call.

## Wallet and billing

- Standard voice rate: **$0.50/min**, billed per connected second.
- No mandatory one-minute minimum.
- Destination-specific rates may differ.
- A call reserves credit before connecting; settlement releases the hold.
- Crypto invoices support BTC, LTC, USDT TRC20, ETH, SOL and TRX through NOWPayments.

## Privacy and safety

- Allow Telegram microphone permission only when placing a call.
- Recordings start automatically when a call connects. **→ Telegram** converts the recording to playable MP3 and sends it into your chat with the bot. **Send CSV** exports call history and sends the CSV to the same chat.
- Never share Telegram login codes, wallet private keys or session tokens.
- Only call consenting recipients and present only authorised caller IDs.
- End a silent call quickly; packet counters prove media flow, not audible speech.

## Troubleshooting

| Symptom | First action |
|---|---|
| No microphone | Allow Telegram mic permission, close other mic apps, reopen the Mini App, then tap Restore mic |
| No incoming sound | Tap Enable sound, disconnect Bluetooth, check speaker route |
| Mic meter flat at `-120 dBFS` | Use Restore mic; if it persists, reset Telegram microphone permission in Android settings |
| Keypad or FX tray covers controls | Tap Done to close the tray; END floats above both |
| Call connects but carrier hears nothing | Check `signal_quality` packets and recording RMS before retrying |
| Invoice pending | Check status and network before sending again; use the invoice ID for support |

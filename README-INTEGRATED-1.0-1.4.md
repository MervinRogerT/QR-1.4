# WPT QR 1.0 → 1.4 Integrated Mobile Test Build

This package combines the existing QR/linking implementation into one local
test program covering the completed 1.0, 1.2, 1.3 and 1.4 work.

## What is included

- QR linking with a 60-second server-enforced token.
- Only the newest QR remains valid.
- Phone scans the QR; Web never asks the phone to display a code.
- Web receives its own independent device token after linking.
- Web can continue independently after the phone is offline.
- Chat/message path is retained from the independent Web build.
- Task 1.4 generic reconnect/catch-up mock:
  - phone offline
  - missed update is queued
  - phone online
  - queued update is delivered to Web
  - no Web-specific syncing state is rendered

## Test with your real mobile

1. On your PC, run `npm install` once.
2. Run `npm start`.
3. Open the LAN address printed in the terminal, for example:
   `http://192.168.x.x:3011`
4. Your PC and phone must be on the same Wi-Fi network.
5. Scan the QR on the PC using your phone.
6. On the phone, tap **Confirm & Link Web**.
7. Return to the PC. Web should become linked.
8. On the phone:
   - Tap **Simulate Phone Offline**
   - Tap **Create Missed Message**
   - Confirm the PC Web chat does NOT show the missed message yet.
   - Tap **Bring Phone Online + Catch Up**
9. Confirm the missed message simply appears in Web.

### Task 1.4 acceptance rule

The Web UI must show no:
- spinner
- “syncing…” text
- syncing banner
- reconnect modal

Only the newly caught-up message/data should appear.

## Important

This is a development/QA mock, not a production authentication or E2EE implementation.


## Mobile fix
The QR now automatically uses the computer's LAN IPv4 address instead of localhost. PC and phone must be on the same Wi-Fi. Never open localhost on the phone. If Windows Firewall asks, allow Node.js on Private networks.


## If the phone cannot open the QR URL

The QR must contain the PC's LAN IPv4 address, not `localhost`.
- PC and phone must be on the same Wi-Fi.
- On Windows, allow Node.js on the Private network in Windows Defender Firewall.
- If your network has client/AP isolation enabled, phone-to-PC access will be blocked; use another Wi-Fi/hotspot.
- You can verify the printed `Mobile/QR:` address from the PC terminal by opening that exact address on the phone.

## IMPORTANT: 192.168.56.1

If your phone QR shows `192.168.56.1:3000`, do not use it. That address is
typically a VirtualBox Host-Only adapter and your phone usually cannot reach it.

This build now ignores common virtual adapters and prefers the normal LAN/Wi-Fi
IPv4 address. Restart the server after extracting this build.

If needed, find the correct Windows LAN IPv4 with:

```powershell
ipconfig
```

Use the IPv4 address under your active **Wi-Fi** or **Ethernet** adapter, for example
`192.168.1.8`, and make sure the phone is on the same network.


## Final mobile flow

The QR now opens `/mobile?token=...`, a deliberately lightweight mobile page.
This avoids depending on the old `/phone/link/...` page.

1. PC: `npm start`
2. PC: open `http://localhost:3000`
3. Phone: scan the new QR.
4. Phone: **Confirm & Link Web**
5. Phone: **Simulate Phone Offline**
6. Phone: **Create Missed Message**
7. PC Web: verify the message is NOT visible yet.
8. Phone: **Bring Phone Online + Catch Up**
9. PC Web: verify the message appears with no syncing UI.


## V5 clean-run rule
Use port 3011. This intentionally avoids any old Node process that may still be using port 3000. Verify `http://192.168.1.7:3011/health` on the phone; it should return JSON with `version: "1.4-mobile-v5"`. Then generate a NEW QR.


## V6 network fix
The QR URL is generated from the real LAN IPv4 address. VirtualBox Host-Only 192.168.56.x is explicitly excluded. V6 uses port 3011 to avoid stale port-3010 pages.

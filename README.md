# Sealine Messaging App — QR-only Web Linker

The Web UI intentionally displays ONLY:

- Sealine Messaging App
- One QR code
- 60-second expiration timer

No dashboard, status panel, device details, copyable code, or secondary Web UI is displayed.

## Exact flow

1. Web generates a one-time QR.
2. QR is valid for 60 seconds.
3. Server terminates the QR when it expires.
4. Web automatically generates a fresh QR.
5. If a fresh QR is generated early, the previous QR is immediately terminated.
6. Phone scans the Web QR.
7. Phone displays `Link this account?`
8. Phone displays `Linking account…`
9. Phone displays `Account linked`.
10. Phone NEVER displays a code/QR for the Web to scan.

## Run

Node.js 18+:

```bash
npm install
npm start
```

Open:

```text
http://localhost:3000
```

## Real phone

Set `PUBLIC_BASE_URL` to a URL the phone can reach:

```powershell
$env:PUBLIC_BASE_URL="http://YOUR-LAN-IP:3000"
npm start
```

For production use HTTPS/WSS.

## Production requirements

Replace the demo phone authentication and demo device registration with the real authenticated account/device flow.

The server must remain authoritative for:

- 60-second expiration
- old QR termination
- one-time use
- replay prevention
- authenticated phone confirmation
- device/account registration
- authenticated linking-channel token delivery

Never place access tokens or refresh tokens in the QR.


## V6 network fix
The QR URL is generated from the real LAN IPv4 address. VirtualBox Host-Only 192.168.56.x is explicitly excluded. V6 uses port 3011 to avoid stale port-3010 pages.

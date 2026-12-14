Secure Connection to Wire — Guide

This guide depends on how the server is configured. The setup page will tell you which mode your server is using.

Mode 1: The server has a domain (automatic HTTPS with Let's Encrypt)

You don't need to do anything. Just open the address:

https://chat.example.com

Your browser or desktop app will connect without any warnings — exactly like any other website.

Mode 2: The server only uses WireGuard (no domain)

First, make sure you're connected to WireGuard, just like you normally would. Then you have two options, depending on whether you're using a browser or the Electron desktop app.

If you're using a browser (Chrome/Firefox/Safari)

Open the address using https:// (not http://):

https://10.10.0.7

You'll see a warning such as "Your connection is not private" or something similar.

This is expected because the certificate wasn't issued by a publicly trusted CA — not because the connection is actually unsafe.

Click Advanced, then Proceed to 10.10.0.7 (unsafe) (or the equivalent option in your browser).

That's it.

After doing this once, everything will work normally — including E2EE and voice features, because the connection is genuinely using HTTPS. The browser is simply warning you that it doesn't recognize the certificate as being issued by a trusted CA.

Why do I need to use https://?

Because browser features such as end-to-end encryption and voice communication require a secure context (HTTPS). This is a browser security requirement, not a limitation imposed by Wire.

If you're using the Electron desktop app

The desktop app has two modes. The default (server-loaded) client relies on normal certificate validation: it installs no `certificate-error` override, no trust prompt and no certificate pinning, so a server with a self-signed or private-CA certificate is rejected. The bundled desktop client (`--wire-bundled-client`, roadmap 10.2) supports self-signed servers by pinning the server's SPKI: the admin gives you a fingerprint (`npm run admin -- tls fingerprint`, `sha256/...`) that you paste into the connect screen field "Server fingerprint (SPKI pin, from the admin)". The client accepts the pinned key even if the certificate is expired, not-yet-valid or not matching the hostname, and refuses a different key with a blocking "Server identity changed — do not enter your password" message; the only way forward is pasting the new fingerprint from the admin. There is no accept-anyway button and no trust-on-first-use prompt. Evidence: `electron-client/tests/main-pinning-wiring.test.mjs` ("bundled: correct pin connects, is persisted, and pins only the server session") and the live acceptance suite `electron-client/e2e/run-spki-pinning-test.js` (run on Electron 45.4.1; acceptance evidence, not part of `npm test`). With a certificate from a public CA (such as Let's Encrypt) nothing changes.
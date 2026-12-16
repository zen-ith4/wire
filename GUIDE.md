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

You'll see a warning such as "Your connection is not private" or something similar. That warning is expected here, because the certificate was not issued by a publicly trusted CA. It is **not** proof that the connection is unsafe — but it is also not proof that it is safe. A browser cannot pin certificates, so it cannot tell you whether the server on the other end is really your server or someone else's.

To make the click-through mean something, compare the fingerprint before you proceed:

1. On the server, run `npm run admin -- tls fingerprint`. It prints two values; take the **Certificate SHA-256** (the one a browser dialog shows).
2. In the browser's certificate warning/dialog, view the certificate and find its SHA-256 fingerprint.
3. Proceed only if the two values match exactly, and you got the server's value over a channel you trust (for example, you are reading it on the server's own console).

If you compare and they match, you have checked — out-of-band — that this browser profile is talking to that server's certificate. If you skip the comparison, anyone who can intercept the connection could present a different certificate and the browser would let you through just the same; that is exactly what the warning is about. Proceeding without comparing is clicking through blind, not a safe default.

After the comparison (and only then), click Advanced, then Proceed to 10.10.0.7 (unsafe) (or the equivalent option in your browser). Everything will then work normally — including E2EE and voice features, because the connection is genuinely using HTTPS. Remember the comparison covers only this browser profile: a different browser or device needs its own comparison.

Why do I need to use https://?

Because browser features such as end-to-end encryption and voice communication require a secure context (HTTPS). This is a browser security requirement, not a limitation imposed by Wire.

If you're using the Electron desktop app

The desktop app has two modes. The default (server-loaded) client relies on normal certificate validation: it installs no `certificate-error` override, no trust prompt and no certificate pinning, so a server with a self-signed or private-CA certificate is rejected. Pinning exists **only** in the bundled desktop client (`--wire-bundled-client`, roadmaps 10.2–10.3).

In the bundled client there is one connect field. Paste the **connection string** your administrator gave you — an address carrying the server fingerprint, for example `https://10.10.0.7/#pin=sha256%2F...` — or a plain server address. With the correct connection string the first connection succeeds with no certificate warning at all. The client accepts the pinned key even if the certificate is expired, not-yet-valid or not matching the hostname, and refuses a different key with a blocking "Server identity changed — do not enter your password" message; the only way forward is a new connection string (or the new fingerprint) from the admin. There is no accept-anyway button.

If you enter a plain address with no fingerprint and the certificate is not publicly trusted, the client shows a first-contact screen with the key the server actually presented, as a readable fingerprint. Compare it with the server's value from `npm run admin -- tls fingerprint` (the grouped uppercase hex, same bytes) through a second channel before you tick the confirmation box. That first connection is only as safe as the comparison you really make: an attacker who is intercepting your very first connection can present their own key, and confirming without comparing pins the attacker's key. Using the connection string from the admin avoids this weaker path.

Two related behaviours, so nothing surprises you later: if you paste a fingerprint for a server whose certificate a public CA already trusts, the client refuses it (`PIN_NOT_NEEDED`) and stores nothing — pinning a CA-issued key would lock you out when the CA rotates it. And the connect screen's **Forget server** keeps this device's local data for that server, while the separate **Forget and erase local data** action (typed-host confirmation) deletes it; see `docs/TLS_PINNING_DESIGN.md`. Evidence: `electron-client/tests/main-pinning-wiring.test.mjs` ("bundled: correct pin connects (after one restart), is persisted, and probes on a throwaway session", "default: a stored pin is ignored (strict CA validation)") and the live acceptance suite `electron-client/e2e/run-spki-pinning-test.js` (run on Electron 45.4.1; acceptance evidence, not part of `npm test`). With a certificate from a public CA (such as Let's Encrypt) nothing changes.

Forgotten password? Use your Recovery Key

If you set up a Recovery Key in Settings → Security, you can replace a forgotten password yourself; the admin cannot do it for you. On the login page choose "Forgot password? Use your Recovery Key", enter your username and the key, answer the second factor if your account has one, and choose a new password. Your encrypted messages stay readable because the Recovery Key restores the same identity key.

The Recovery Key is shown only once, so keep it offline somewhere safe. After a recovery the key you used is spent: the app blocks until you either save a new Recovery Key or explicitly accept "I understand I will have no way back". If you accept and later forget the new password too, nobody — including the admin — can recover your encrypted history. If your server has no Recovery Key for your account, ask an admin to reset the password instead (that resets the login, not your encrypted history).

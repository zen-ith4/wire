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

The desktop app relies on normal certificate validation. It installs no `certificate-error` override and no trust prompt, and it has no certificate pinning (verified by code inspection: there is no `certificate-error` handler or `setCertificateVerifyProc` in `electron-client/`). A server with a self-signed or private-CA certificate is therefore expected to be rejected — the connection fails and the app returns to the connect screen — but note this is a code-inspection claim, not a live self-signed handshake experiment (that experiment was not isolated here). A server with a certificate from a public CA (such as Let's Encrypt) works normally.

If the fingerprint changes and you don't know why

Don't connect.

Contact the server administrator through a separate channel — not through the Wire app itself — such as another messaging app or a phone call.

If the server was genuinely reinstalled (for example, the OS was replaced), get the new fingerprint from the administrator and compare it.

If the administrator doesn't know why the fingerprint changed, don't connect and notify them about it.
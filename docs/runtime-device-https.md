# HTTPS for phones and browsers

Turn on Devices access for the network. Install a certificate trusted by the client devices and set up private DNS for its hostname. Runtime listens on the configured private IPv4 address on port 3170 and shows that HTTPS address in Devices.

Add these files to the Runtime data directory.

| File | Contents |
| --- | --- |
| `web-https.json` | For example `{"hostname":"runtime.example.test","address":"100.64.0.10"}`. Use an address assigned to this computer and a DNS name the devices can resolve to that address. |
| `web-https-cert.pem` | PEM certificate chain with the configured DNS name in its leaf certificate. |
| `web-https-key.pem` | Matching PEM private key, readable only by the Runtime account. |

Restart Runtime or toggle Devices access after provisioning or renewing the certificate. Open the HTTPS address shown in Devices and pair there. Browsers that paired on a different origin need to pair on this address once.

The computer link still uses its pinned certificate on its existing link port. Older desktop Runtime nodes use that port as before. Local programs keep their loopback HTTP address. Without the three files, Runtime uses its existing network access settings.

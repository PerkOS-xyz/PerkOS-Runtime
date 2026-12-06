# Runtime transport inventory

On 2026-12-06, the laptop used Node 24.22.1 with OpenSSL 3.5.9 to connect to the public TLS endpoints below. The probe validated server certificates and sent no HTTP requests or credentials. The results describe the endpoint reached from that laptop. A CLI, proxy, tunnel, or different region can negotiate differently.

| Surface | Observed or documented transport | How to check |
| --- | --- | --- |
| GitHub | TLS 1.3 with X25519 on the Git and API HTTPS endpoints | `probe_tls github.com` and `probe_tls api.github.com`. For an SSH Git remote, use `ssh -v -T -o BatchMode=yes git@github.com` and look for `kex: algorithm:`. |
| Tailscale | The tunnel uses WireGuard. Tailscale SSH and HTTPS Serve have their own handshakes. Their negotiated settings were not measured. | `tailscale status` and `tailscale ping <node>` check the overlay. For an enabled SSH or Serve endpoint, use `ssh -v <node>` or `probe_tls <node>.<tailnet>.ts.net`. |
| Model endpoints in the Runtime catalog | TLS 1.3 with X25519MLKEM768 on all eight hostnames below | Run the catalog loop below. |
| Claude Code | TLS 1.3 with X25519MLKEM768 on the public API endpoint. The CLI process was not observed. | `claude --version` and `probe_tls api.anthropic.com`. |
| Codex | TLS 1.3 with X25519MLKEM768 on both public endpoints. The CLI process was not observed. | `codex --version`, `probe_tls api.openai.com`, and `probe_tls chatgpt.com`. |
| Grok | TLS 1.3 with X25519MLKEM768 on the public API endpoint. The CLI process was not observed. | `grok --version` and `probe_tls api.x.ai`. |
| Runtime sign-in | TLS 1.3 with X25519MLKEM768 on the sign-in service hostname | `probe_tls oauth.perkos.xyz`. |

Tailscale documents the [WireGuard tunnel](https://tailscale.com/docs/concepts/wireguard), [SSH service](https://tailscale.com/docs/features/tailscale-ssh) and [HTTPS Serve endpoints](https://tailscale.com/docs/features/tailscale-serve).

```sh
probe_tls() {
  node --input-type=module - "$1" <<'JS'
import { connect } from 'node:tls';
const host = process.argv[2];
const socket = connect({ host, port: 443, servername: host, minVersion: 'TLSv1.3' });
socket.setTimeout(6000, () => socket.destroy(new Error('timeout')));
socket.once('secureConnect', () => {
  console.log(host, socket.getProtocol(), socket.getEphemeralKeyInfo()?.name ?? 'unknown');
  socket.end();
});
socket.once('error', error => {
  console.error(host, error.code ?? error.message);
  process.exitCode = 1;
});
JS
}

for provider in api.kilo.ai api.groq.com api.deepseek.com ollama.com \
  api.cerebras.ai generativelanguage.googleapis.com api.mistral.ai openrouter.ai
do
  probe_tls "$provider"
done
```

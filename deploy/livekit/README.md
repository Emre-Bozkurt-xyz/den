# LiveKit (calls) — deployment

Calls (docs/CALLS.md) use a self-hosted LiveKit SFU. **In production it runs on
the VPS, not in the compose stack**: call media needs a public IP and UDP, and
the mini PC is only reachable through the HTTP-only frp tunnel.

```
browser ──WSS den.ems-place.com/rtc──▶ Cloudflare ─▶ VPS Caddy ─▶ 127.0.0.1:7880 LiveKit
browser ──UDP 7882 / TCP 7881 / TURN-UDP 3478──▶ 143.110.212.191 (droplet IP, direct)
LiveKit ──HTTPS webhook──▶ den.ems-place.com/api/calls/livekit-webhook ─▶ (frp) ─▶ Den API
Den API ──HTTPS den.ems-place.com/twirp/* (API-key JWT)──▶ LiveKit RoomService
```

## What is installed on the VPS (2026-12-03)

| Thing | Where |
|---|---|
| Binary (v1.13.11, sha256-verified against the release `checksums.txt`) | `/usr/local/bin/livekit-server` |
| Config (template: `livekit.prod.yaml.example`) | `/etc/livekit/livekit.yaml` — `root:livekit 0640` |
| API key + secret | `/etc/livekit/keys.env` — `0600`; copied into the mini PC's `/opt/apps/den/secrets/.env` |
| systemd unit (copy: `livekit.service`) | `/etc/systemd/system/livekit.service` — runs as the `livekit` system user |
| UDP buffers | `/etc/sysctl.d/99-livekit.conf` (`net.core.{r,w}mem_max=5000000`) |
| Firewall | `ufw allow 7881/tcp 7882/udp 3478/udp` (7880 stays closed — Caddy proxies it locally) |
| Caddy | `den.ems-place.com` block: `@livekit path /rtc /rtc/* /twirp/*` → `127.0.0.1:7880`, everything else → frp as before |

`systemctl status livekit` · `journalctl -u livekit -f`

## Checks

```sh
curl -s https://den.ems-place.com/rtc/validate   # → 401 "no permissions to access the room" (= routed to LiveKit)
```
From any outside machine, a STUN binding request to `143.110.212.191:3478/udp`
must get a reply, and `143.110.212.191:7881/tcp` must accept a connection.

## Upgrading LiveKit

```sh
V=1.x.y
cd /tmp && curl -sSLO https://github.com/livekit/livekit/releases/download/v$V/livekit_${V}_linux_amd64.tar.gz \
  && curl -sSLO https://github.com/livekit/livekit/releases/download/v$V/checksums.txt \
  && grep linux_amd64.tar.gz checksums.txt | sha256sum -c - && tar xzf livekit_${V}_linux_amd64.tar.gz \
  && install -m 0755 livekit-server /usr/local/bin/livekit-server && systemctl restart livekit
```
A restart drops live calls (clients reconnect); Den's reconciler repairs call
state within 15s. Keep `deploy/docker-compose.yml`'s dev image tag in step.

## Rotating the key pair

Generate a new pair, put it in `/etc/livekit/keys.env` **and** both places in
`livekit.yaml` (`keys:` and `webhook.api_key`), restart LiveKit, then update
`LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET` in the mini PC's env file and redeploy
the api. Calls in progress drop.

## ⚠️ Gotchas

- **`node_ip` is the droplet IP (143.110.212.191), not the reserved IP
  (174.138.112.215).** If the reserved IP is ever moved to a new droplet,
  `node_ip` must change to the new droplet's own IP.
- **TURN/TLS is not enabled.** It needs a hostname that resolves *directly* to
  the VPS (a Cloudflare **DNS-only / grey-cloud** record, e.g.
  `rtc.ems-place.com`) plus a certificate for it; `den.ems-place.com` is
  Cloudflare-proxied, which carries WSS signaling fine but not TURN. Without
  it, a network that blocks all UDP *and* all non-443 TCP can't call.
  To enable: create the record, give LiveKit a cert (e.g. copy Caddy's for that
  name), add `turn.domain`, `turn.tls_port: 5349`, `turn.cert_file`,
  `turn.key_file`, and `ufw allow 5349/tcp`.
- The VPS has 1 vCPU / 1 GB RAM. LiveKit is capped at 450 MB by the unit;
  forwarding (no transcoding) for a friend circle is far below either limit.

# Self-hosting the relay

Concurext on one machine needs no server. A relay only matters when teammates on different machines want their agents to know about each other. There is no hosted relay: each team runs its own. It is one small Node process with no database.

## What you need

- One machine every teammate's computer can reach: a spare box, a small VPS, or any machine on the same LAN or [Tailscale](https://tailscale.com) tailnet.
- Node.js 22.13 or newer on it, and Concurext installed (`npm install -g github:EricFinland/concurext`).
- For anything beyond a trusted network: a domain name and a TLS reverse proxy (the Caddy example below).

The relay does not need git, GitHub access, or a copy of any repository.

## Run it

```bash
concurext relay --host 0.0.0.0 --port 8787
```

| Flag | Environment variable | Default | Meaning |
|---|---|---|---|
| `--host` | | `127.0.0.1` | Interface to listen on. The default only accepts connections from the same machine. Use `0.0.0.0` to accept other machines, or keep `127.0.0.1` behind a reverse proxy |
| `--port` | `PORT` | `8787` | TCP port |
| `--token` | `CONCUREXT_RELAY_TOKEN` | none | When set, a client must present it to connect |

`GET /healthz` answers `ok` with HTTP 200. Everything else is a WebSocket upgrade. `concurext doctor`, run in a team repo, uses `/healthz` to tell whether the relay is reachable.

### Access token

Without a token, anyone who can reach the relay can connect. They still cannot read anything (see below), but they can use your relay's bandwidth. To restrict that, start the relay with a token:

```bash
CONCUREXT_RELAY_TOKEN=<long random string> concurext relay --host 0.0.0.0
```

Every teammate then needs the same value in `CONCUREXT_RELAY_TOKEN` in the environment their Concurext daemon starts from. The daemon is started by the first hook call, so it inherits the environment of Claude Code. Set the variable in your shell profile (or in the `env` block of your Claude Code settings), then restart the daemon so it picks it up:

```bash
concurext daemon stop
```

The next hook call starts it again with the new environment. Over plain `ws://` the token travels unencrypted, so use it together with TLS.

## Point the team at it

In the repo, once, by anyone who can push to the default branch:

```bash
concurext team init --relay wss://relay.example.com
```

Commit and push `concurext.toml`. On a LAN or tailnet without TLS the address is `ws://<host>:8787` instead. Then each teammate runs `concurext login` once, and `concurext doctor` in the repo to confirm sign-in and relay reachability.

## TLS with Caddy

[Caddy](https://caddyserver.com) obtains and renews certificates by itself and proxies WebSockets with no extra settings. Run the relay on loopback:

```bash
concurext relay --host 127.0.0.1 --port 8787
```

and give Caddy this `Caddyfile`:

```
relay.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Point a DNS record for `relay.example.com` at the machine and open ports 80 and 443. The team's relay address is `wss://relay.example.com`. Any other reverse proxy that passes WebSocket upgrades (nginx, Traefik, a cloud load balancer) works the same way.

On a Tailscale tailnet you can skip the domain: `tailscale serve` can put HTTPS in front of the port, or teammates can use `ws://<machine name>:8787` directly, since tailnet traffic is already encrypted.

## Keep it running

The relay is a foreground process. Use whatever your machine already uses to keep services alive: a systemd unit, a `launchd` agent, a Windows scheduled task, or `tmux` for a quick trial. A minimal systemd unit looks like this (adjust the user and the path to `concurext`):

```ini
[Unit]
Description=Concurext relay
After=network-online.target

[Service]
User=concurext
Environment=CONCUREXT_RELAY_TOKEN=<long random string>
ExecStart=/usr/local/bin/concurext relay --host 127.0.0.1 --port 8787
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

## What the relay can and cannot see

Daemons send signed envelopes. The snapshot inside is encrypted separately for each member, with keys the relay never has.

| The relay sees | The relay cannot see |
|---|---|
| Opaque channel and member ids | Which repository a channel is for |
| Sequence numbers, sizes, timing, client IP addresses | Which GitHub users are on it |
| How many recipients an envelope has | Intents, symbols, signatures, branch names, file paths |

It checks envelope signatures and member ids, so one member cannot overwrite another's state, and nothing else. Membership is decided by each daemon from the `concurext.toml` on the repo's default branch, never by the relay. A compromised relay can drop or delay envelopes. It cannot forge, read or alter them.

## State

Everything is in memory. The relay keeps the latest envelope per member per channel, so a teammate who connects late catches up, and drops entries older than 30 minutes. Restarting it loses nothing that matters: daemons reconnect on their own and publish their current state again.

Limits: 512 KiB per message, 64 channels per connection, 200 members per channel.

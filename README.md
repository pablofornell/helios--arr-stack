# Helios *arr stack

A self-hosted media pipeline in Docker Compose: request a movie or show, get it
downloaded through a VPN, sorted and streamed. Download traffic can only leave
through NordVPN (kill-switch by design).

**Deploying it?** Read [DEPLOY.md](DEPLOY.md): step-by-step instructions for the
deploying agent (Proxmox VM/LXC, NFS, NordVPN credentials, verification,
troubleshooting, update and backup).

## Architecture

```mermaid
flowchart LR
  user([User]) -->|request| seerr[Seerr]
  user -->|stream| jellyfin[Jellyfin]
  seerr --> radarr[Radarr<br/>movies]
  seerr --> sonarr[Sonarr<br/>TV]
  radarr --> prowlarr[Prowlarr<br/>indexers]
  sonarr --> prowlarr
  radarr -->|send release| deluge
  sonarr -->|send release| deluge
  subgraph vpn[Gluetun network namespace]
    deluge[Deluge]
    gluetun[Gluetun<br/>firewall kill-switch]
  end
  gluetun ==>|only exit| nord{{NordVPN}}
  deluge -->|download| data[(DATA_ROOT<br/>torrents + media)]
  radarr -->|hardlink, rename| data
  sonarr -->|hardlink, rename| data
  data --> jellyfin
  console[Console<br/>status page] -.-> radarr & sonarr & prowlarr & deluge & jellyfin & seerr
```

Deluge has no network of its own (`network_mode: service:gluetun`): if the
tunnel drops or Gluetun stops, Deluge has no connectivity instead of leaking.

## Components

| Service | Role | Default port |
| --- | --- | --- |
| Seerr | request front-end | 5055 |
| Radarr | movies manager | 7878 |
| Sonarr | TV manager | 8989 |
| Prowlarr | indexer manager | 9696 |
| Deluge | download client (WebUI is published by Gluetun) | 8112 |
| Gluetun | VPN client + firewall (NordVPN, OpenVPN or WireGuard) | 8000 (internal control API) |
| Jellyfin | media server | 8096 |
| Console | status page with links and disk usage | 8088 |
| init (profile) | one-shot API bootstrap, not a long-running service | - |

Ports are configurable in `.env`.

## Quick start

On a Debian/Ubuntu VM or LXC with Docker and compose >= 2.20 (details in [DEPLOY.md](DEPLOY.md)):

```bash
mkdir -p -m 700 secrets && install -m 600 /path/to/es179-nordvpn.conf secrets/   # NordLynx WireGuard conf
scripts/install.sh --start                                              # .env + folders + pull + up + init
scripts/verify.sh --killswitch                                          # prove VPN, DNS and kill-switch
```

`install.sh` creates `.env` with random secrets and imports the NordVPN login.
WireGuard (NordLynx conf) is the verified path. OpenVPN is a fallback and needs NordVPN **service credentials**, not the account e-mail (DEPLOY.md, sections 3 and 6).

## Scripts

| Script | Purpose |
| --- | --- |
| `scripts/install.sh` | preflight, `.env`, secrets, folders, optional `--start` |
| `scripts/verify.sh` | PASS/FAIL checks: health, VPN IP, DNS, optional `--killswitch` |
| `scripts/backup.sh` | stop-free tarball of configs + `.env`, rotation |
| `scripts/uninstall.sh` | remove containers and network (keeps data) |
| `scripts/lib.sh` | shared helpers (sourced) |

All support `--help`, are idempotent and stop at the first error.

## Security notes

- **Kill-switch:** Deluge shares Gluetun's network namespace and Gluetun's
  firewall blocks everything outside the tunnel. `verify.sh --killswitch`
  tests it by stopping Gluetun.
- **Secrets:** only in `.env` (mode 600), `secrets/`, `nordvpn-credential` and `*nordvpn*.conf`,
  all git-ignored. The scripts never print secret values. Backups contain
  `.env`: protect them.
- **No port forwarding:** NordVPN does not offer it, so Deluge is not
  connectable. Fine for public indexers, limiting for private trackers.
- The web UIs listen on `BIND_ADDRESS` (default all interfaces) without TLS:
  keep them on the LAN or put a reverse proxy in front. Do not install the
  NordVPN app on the host.

## Repository layout

```
compose.yaml      the stack
.env.example      configuration template (install.sh creates .env)
DEPLOY.md         deployment guide for the deploying agent
scripts/          install, verify, backup, uninstall, lib; dev/ = build-node tooling
bootstrap/        init profile: configures the apps through their APIs
console/          status web app (built locally by compose)
tests/            end-to-end tests
info.md           source notes and design decisions
```

## Tests and shellcheck (Barbecue build node)

Docker is not available inside Barbecue jobs, so only static checks and the
tests that need no Docker run there. Always pass the whole command as one
quoted string and `--workspace`:

```bash
.dccs/bin/dccs run --workspace scripts -- 'apt-get update -qq >/dev/null && apt-get install -y -qq shellcheck >/dev/null && shellcheck -x scripts/*.sh && bash -n scripts/*.sh && echo SHELLCHECK_OK'
```

The end-to-end tests and the console tests are described in
[tests/e2e/README.md](tests/e2e/README.md) and `console/`; run them the same
way, with their own `--workspace`.

## License

See [LICENSE](LICENSE).

Open work: see [`TODO.md`](TODO.md).

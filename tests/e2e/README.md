# Bootstrap e2e test

Proves that `bootstrap/bootstrap.py` configures the real app images through
their APIs, and that a second run changes nothing.

## Run it

From the repo root (needs the Barbecue bridge in `.dccs/`):

```sh
python3 tests/e2e/launch.py            # starts the job, follows it, exits with its code
python3 tests/e2e/launch.py --dry-run  # print the dccs_run arguments only
```

The first run pulls six images and takes several minutes; with the images cached
a run takes about one minute. Every run uses fresh random API keys and passwords. Images are the
`*_IMAGE` defaults of `.env.example` (`.env` is never read).

## What runs where

| Where | What |
|---|---|
| job container | the real **Deluge** image (`DELUGE_IMAGE`): its own s6 init starts `deluged` + `deluge-web` (config in `/config`), then runs `run_e2e.sh` (`S6_KEEP_ENV=1` passes the job env through); `mock_torznab.py`; `bootstrap.py` and `check_stack.py` (the image's Python 3) |
| sidecar `radarr`, `sonarr`, `prowlarr` | real linuxserver images, API keys and Forms auth set through env as in `compose.yaml` |
| sidecar `jellyfin`, `seerr` | real images |

Why Deluge is the job image: a Barbecue job may have **at most 5 sidecars**, and
the stack has 6 apps. Deluge is also the app that the VPN wraps in production.

Differences from production, on purpose:

- **No Gluetun / NordVPN** (no `NET_ADMIN` on the node). The *arrs reach Deluge
  directly at the job container's IP (`DELUGE_HOST`), instead of `gluetun`.
- **No shared volume** between sidecars, so the root folders are folders that
  already exist in each image: `/tmp` for Radarr/Sonarr, `/media` and `/mnt` for
  the Jellyfin libraries (`JELLYFIN_MOVIES_PATH` / `JELLYFIN_TV_PATH`).
- **Mock indexer**: `mock_torznab.py` serves Torznab caps and one fake movie
  result. `check_stack.py` adds it to Prowlarr as a Generic Torznab indexer and
  checks that Prowlarr syncs it to Radarr and Sonarr.

## Steps (`run_e2e.sh`)

1. Start Deluge (fresh config, default web password `deluge`) and the mock indexer.
2. `bootstrap.py` run 1: configures everything.
3. `bootstrap.py` run 2: every summary row must be `ok` (idempotency).
4. `check_stack.py`: asserts through the APIs:
   - Deluge: new password works, `deluge` is rejected, upnp/natpmp/lsd/random_port off,
     Label plugin on, labels `radarr` and `tv-sonarr` exist;
   - Radarr/Sonarr: exactly one root folder, exactly one Deluge client (connection test
     passes), rename + hardlinks on, Forms login works and rejects a wrong password;
   - Prowlarr: exactly 2 applications and one Deluge client; mock indexer synced;
   - Jellyfin: wizard done, admin login, exactly the libraries Movies and Shows;
   - Seerr: initialized, admin login, Movies/Shows enabled, exactly 1 Radarr + 1 Sonarr.

The job prints `E2E PASSED` and exits 0 only if every check passes. On failure
the Deluge and mock-indexer logs are printed.

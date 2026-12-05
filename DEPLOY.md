# Deploying the Helios *arr stack

This file is written for the **agent that deploys the stack** on the main home
server (Proxmox host `hef-proxmox`). Follow the steps in order. Every command
is meant to be copied as is. Do not skip the verification step.

Result: Seerr, Radarr, Sonarr, Prowlarr, Deluge (behind Gluetun + NordVPN),
Jellyfin and a small status console, running with Docker Compose, with a
working VPN kill-switch.

> **Secrets.** `.env`, `secrets/` and `nordvpn-credential` hold passwords and
> API keys. Never print, paste, commit or send them anywhere. The scripts read
> them at run time; you should not need to open them. If you must show a value
> to the human operator, show only that one value (for example
> `grep '^ADMIN_PASSWORD=' .env`) and only to them.

Commands that need root are marked `sudo`. If you are not allowed to use sudo,
write the commands to a script in `/tmp/` and ask the human to run it
(`bash /tmp/<name>.sh`).

---

## 0. What you need to know first

| Fact | Detail |
| --- | --- |
| Where it runs | A **Debian/Ubuntu VM** (recommended) or an **LXC container** on Proxmox, with Docker Engine and the compose plugin. Not on the Proxmox host itself. |
| Compose | Docker Compose v2 **>= 2.20** (`docker compose version`). |
| VPN | NordVPN through Gluetun, **WireGuard (NordLynx)** from the supplied conf (verified). OpenVPN is a fallback and needs **service credentials** (not the account e-mail). |
| Port forwarding | NordVPN has none. Deluge is not "connectable"; that is expected (section 12). |
| Storage | `CONFIG_ROOT` (small, local disk) and `DATA_ROOT` (big, can be an NFS mount). Torrents and media **must be on one filesystem** for hardlinks. |
| Idempotent | `scripts/install.sh`, `docker compose up -d` and the init profile can be re-run safely. |

---

## 1. Prerequisites on the machine that runs Docker

### 1.1 VM (recommended)

Create a Debian 12 / Ubuntu 22.04+ VM (2 vCPU, 4 GiB RAM, 20 GiB disk for
configs is plenty). `/dev/net/tun` exists out of the box.

### 1.2 LXC container (works, but needs extra settings)

On the **Proxmox host**, stop the container (`pct stop <CTID>`) and add to
`/etc/pve/lxc/<CTID>.conf`:

```
features: nesting=1,keyctl=1
lxc.cgroup2.devices.allow: c 10:200 rwm
lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file
```

Then `pct start <CTID>`. On the Proxmox host `/dev/net/tun` must exist
(`ls -l /dev/net/tun`; if not: `modprobe tun`). Inside the container check:

```bash
ls -l /dev/net/tun    # must show: crw-rw-rw- ... 10, 200
```

An **unprivileged** LXC cannot mount NFS itself, and it maps UID 1000 inside
to 101000 on the host. Mount the share on the Proxmox host and bind it into
the container (section 1.4). Files then reach the NAS as UID 101000: the
export must not squash that UID to a user without write access (a share with
mode 777 and no `all_squash` works; verified on hef-docker, 05-12-2026).

### 1.3 Docker Engine + compose plugin

```bash
docker version && docker compose version     # skip the rest if both work and compose >= 2.20
curl -fsSL https://get.docker.com | sudo sh  # official convenience script (Debian/Ubuntu)
sudo usermod -aG docker "$USER"              # then log out and back in (not needed as root)
docker compose version
```

Also install `curl` and `openssl` if missing: `sudo apt-get install -y curl openssl git`.

### 1.4 Data on NFS (optional)

Mount **one** NFS export that contains both the downloads folder and the
library folders. Two separate mounts (or two exports) break hardlinks and
atomic moves. If the share already has its own folder names, set
`MOVIES_DIR`, `TV_DIR` and `DOWNLOADS_DIR` in `.env` (relative to `DATA_ROOT`,
for example `Films`, `Series`, `Downloads`).

Unprivileged Proxmox LXC: mount on the host, then bind into the container.
`pct set ... -mpN` on a running container applies live:

```bash
# on the Proxmox host
echo 'NAS_IP:/volume1/SHARE/Media /mnt/nas-media nfs vers=3,rw,hard,timeo=600,retrans=2,_netdev,nofail,x-systemd.mount-timeout=120 0 0' | sudo tee -a /etc/fstab
sudo mkdir -p /mnt/nas-media && sudo systemctl daemon-reload && sudo mount /mnt/nas-media
sudo pct set <CTID> -mp1 /mnt/nas-media,mp=/mnt/media    # then DATA_ROOT=/mnt/media
```

Otherwise (VM or privileged LXC), mount it directly:

```bash
sudo mkdir -p /srv/helios-data
echo 'NAS_IP:/export/helios  /srv/helios-data  nfs4  defaults,_netdev,nofail  0  0' | sudo tee -a /etc/fstab
sudo mount -a && findmnt /srv/helios-data
```

On the NFS server map every client to the stack's user, for example
`(rw,all_squash,anonuid=1000,anongid=1000)`, so `PUID:PGID` can write. Keep
`CONFIG_ROOT` on a **local** disk: SQLite databases misbehave on NFS.

> **NFS client ownership and mode are not what the NAS enforces.** On the
> production NAS (hef-nas-4800, UGOS, btrfs mounted with `ugacl`) the export
> is `all_squash,anonuid=1000,anongid=10`. Inside the CT every file shows as
> `65534:65534` with mode `777`. On the NAS the same files are `1000:10` and
> carry a UGOS ACL (the `+` in `ls -l`). **The ACL decides access, not the
> mode the client sees.** A write can fail with `Permission denied` even
> though the client shows `rwxrwxrwx`. To diagnose, read the real state on the
> NAS: `ssh hef-nas-4800 'getfacl -p <path>; ls -ln <path>'`. `chmod` or
> `chown` from the client cannot fix it.

---

## 2. Get the code

```bash
sudo mkdir -p /opt/helios-arr-stack && sudo chown "$USER": /opt/helios-arr-stack
git clone https://github.com/pablofornell/helios--arr-stack.git /opt/helios-arr-stack
cd /opt/helios-arr-stack
```

All following commands run from this directory.

---

## 3. Put the NordVPN secret in place (WireGuard conf — preferred)

The owner supplies a **NordLynx WireGuard config** (`es179-nordvpn.conf`, from
the source machine's repo root: `[Interface] PrivateKey / Address`, `[Peer] ...`).
It is git-ignored and was **verified on 04-12-2026**: Gluetun connected with it
(Spain, P2P), exit IP in Madrid, org `AS136787 PacketHub` (NordVPN).

```bash
mkdir -p secrets && chmod 700 secrets
install -m 600 /path/to/es179-nordvpn.conf secrets/es179-nordvpn.conf
```

`install.sh` finds `secrets/*.conf` (or `./*nordvpn*.conf`), imports the private
key and the address (as `/32`) into `.env`, and sets `VPN_TYPE=wireguard`. Gluetun
then picks NordVPN P2P servers in `NORDVPN_SERVER_COUNTRIES` itself; the
`[Peer]`/endpoint lines of the file are not used. Never copy the key anywhere else.

Fallback (OpenVPN): a two-line file `secrets/nordvpn-credential` (line 1 user,
line 2 password). It must hold NordVPN **service credentials**; the account
e-mail gives `AUTH_FAILED` (`install.sh` warns when line 1 contains `@`). The
`nordvpn-credential` file in the source repo is the account e-mail, so do not
use it while the WireGuard conf is present.

---

## 4. Create `.env` and review the host settings

```bash
scripts/install.sh --env-only
```

This copies `.env.example` to `.env` (mode 600), fills every empty secret with
random values (existing values are never overwritten) and imports the NordVPN
login. Now set the host-specific values in `.env` (edit with `sed -i` or an
editor; do not print the file):

| Key | Set it to |
| --- | --- |
| `TZ` | server time zone, e.g. `Europe/Madrid` |
| `PUID` / `PGID` | `id -u` / `id -g` of the user that owns the data (the NFS anon uid/gid if on NFS) |
| `CONFIG_ROOT` | local folder for app configs, e.g. `/opt/helios-arr/config` |
| `DATA_ROOT` | the big storage mount, e.g. `/srv/helios-data` |
| `MOVIES_DIR` / `TV_DIR` / `DOWNLOADS_DIR` | folder names inside `DATA_ROOT` (defaults `media/movies`, `media/tv`, `torrents`) |
| `PUBLIC_HOST` | name or IP browsers use for this server (links in the console) |
| `LAN_SUBNET` | the LAN, e.g. `192.168.1.0/24` (lets Deluge answer LAN clients through Gluetun) |
| `BIND_ADDRESS` | `0.0.0.0` (all interfaces) or a LAN IP to restrict the web UIs |
| `NORDVPN_SERVER_COUNTRIES` | e.g. `Spain` (empty = any P2P server) |

Example: `sed -i 's|^DATA_ROOT=.*|DATA_ROOT=/srv/helios-data|' .env`

---

## 5. Prepare the host

```bash
scripts/install.sh
```

It checks Docker, compose >= 2.20, `/dev/net/tun` and free disk, creates
`${CONFIG_ROOT}/{gluetun,deluge,prowlarr,radarr,sonarr,jellyfin/config,jellyfin/cache,seerr}`
and `${DATA_ROOT}/${DOWNLOADS_DIR}/{movies,tv}`, `${DATA_ROOT}/${MOVIES_DIR}`,
`${DATA_ROOT}/${TV_DIR}` owned by `PUID:PGID` (defaults: `torrents`,
`media/movies`, `media/tv`), and tests that hardlinks work between the
downloads and the library.

If it exits with **code 3**, it needs root for some folders. It prints and
saves a script such as `/tmp/helios-arr-root-setup.XXXXXX`: run it with
`sudo bash /tmp/helios-arr-root-setup.XXXXXX`, then run `scripts/install.sh`
again. (As root, for example in an LXC, it does these steps itself.)

Any `WARN ... DIFFERENT filesystems` line means hardlinks will not work: fix
the mounts before continuing (section 12).

---

## 6. NordVPN service credentials (only for the OpenVPN fallback)

If step 3 used the account e-mail, or Gluetun later shows `AUTH_FAILED`:

1. Sign in at <https://my.nordaccount.com> -> **NordVPN** -> **Set up NordVPN manually**
   (verify with the e-mail code) -> **Service credentials**. Copy the *username* and *password*.
2. Write them to the credential file (line 1 user, line 2 password) and re-import:

   ```bash
   install -m 600 /path/to/new-credential secrets/nordvpn-credential
   scripts/install.sh --reimport-nordvpn
   ```

3. If the stack is already running: `docker compose up -d` (recreates Gluetun with the new login).

Only a human can obtain these credentials. If you do not have them, finish the
other steps, tell the human what is missing, and stop at the VPN checks.

> [!note] Tests done during development (04-12-2026)
> - WireGuard conf: **works** (see section 3). Use it.
> - OpenVPN with the account e-mail: never reached the login step from the
>   development workstation (UDP TLS timeout, TCP/443 reset), so it is not
>   verified. If you must use OpenVPN, read `docker logs helios-gluetun`:
>   `AUTH_FAILED` → wrong credential type; `TLS handshake failed` /
>   `Connection reset` → the network blocks OpenVPN (`OPENVPN_PROTOCOL=tcp`).

---

## 7. Start the stack

```bash
docker compose pull --ignore-buildable
docker compose up -d --build
```

(`--ignore-buildable` because the `console` image is built locally.
`scripts/install.sh --start` does steps 5 to 8 in one go.)

Deluge starts only after Gluetun is healthy. If `up -d` fails with "dependency
failed to start: container helios-gluetun is unhealthy", read
`docker logs helios-gluetun` (usually `AUTH_FAILED`, section 6).

Check: `docker compose ps` shows all services `running` (Gluetun `healthy`).

---

## 8. Configure the apps (init)

```bash
docker compose --profile init run --rm init
```

This wires the apps together through their APIs (Radarr/Sonarr to Deluge and
Prowlarr, root folders, admin user, Seerr to Jellyfin/Radarr/Sonarr); the code
is in `bootstrap/`. It is idempotent: re-run it any time after a failure.

---

## 9. Verify (do not skip)

```bash
scripts/verify.sh                 # containers, VPN IP, DNS, AUTH_FAILED, HTTP health
scripts/verify.sh --killswitch    # also drops the VPN tunnel, then stops Gluetun, and checks Deluge goes offline
```

Expected: every line `PASS`, exit code 0. `--killswitch` takes a few minutes,
pauses downloads, and restores the VPN/Gluetun even if interrupted. After the
Gluetun container restart, Deluge re-attaches by itself within about 90 s
(its healthcheck kills it when `127.0.0.1:8000` is unreachable and the restart
policy brings it back): that is a `PASS`. A `WARN` saying `docker restart
helios-deluge` was needed means that self-recovery did not work (check the
Deluge healthcheck in `compose.yaml`). Any `FAIL` means the stack is **not**
safe to use: fix it first.

What the checks prove:

| Check | Meaning |
| --- | --- |
| `deluge: public IP` | the IP Deluge sees differs from the host's: traffic leaves through NordVPN |
| `deluge: DNS resolver` | Deluge's only nameserver is `127.0.0.1` (Gluetun's DNS-over-TLS resolver); Docker's `127.0.0.11` is a FAIL |
| `deluge: egress org` | the org/country ipinfo.io reports for Deluge differs from the host's (the PASS line shows the VPN provider's org). This is an egress check, **not** a full DNS leak test: for that, open dnsleaktest.com from a browser whose traffic goes through the VPN |
| `kill-switch: tunnel down` | with the tunnel stopped through Gluetun's control API while the container keeps running, Deluge is offline: proves Gluetun's firewall blocks traffic |
| `kill-switch: network cut` | with the Gluetun container stopped, Deluge has no connectivity (no leak). On its own this proves little about the firewall; the tunnel-down case does |
| `gluetun: NordVPN login` | no `AUTH_FAILED` in Gluetun's logs |

---

## 10. First login

Replace `HOST` with `PUBLIC_HOST` (or the server IP). Default ports:

| App | URL | Login |
| --- | --- | --- |
| Console (status, links) | `http://HOST:8088` | none |
| Jellyfin | `http://HOST:8096` | `ADMIN_USER` / `ADMIN_PASSWORD` |
| Seerr | `http://HOST:5055` | sign in with the Jellyfin account (`ADMIN_USER` / `ADMIN_PASSWORD`) |
| Radarr | `http://HOST:7878` | from LAN addresses no login; otherwise `ADMIN_USER` / `ADMIN_PASSWORD` |
| Sonarr | `http://HOST:8989` | same as Radarr |
| Prowlarr | `http://HOST:9696` | same as Radarr |
| Deluge | `http://HOST:8112` | password `DELUGE_PASSWORD` (no user name) |

`ADMIN_USER` (default `admin`) and the generated `ADMIN_PASSWORD`,
`DELUGE_PASSWORD` are in `.env`. Hand them to the human operator through a
private channel and advise changing the admin password after the first login.

Then add a library in Jellyfin if init did not: Movies -> `/data/${MOVIES_DIR}`,
Shows -> `/data/${TV_DIR}` (defaults `/data/media/movies`, `/data/media/tv`).

### Add indexers in Prowlarr (manual, nothing is preconfigured)

Prowlarr -> **Indexers** -> **Add Indexer**, pick the sites you are allowed to
use and save. Prowlarr syncs them to Radarr and Sonarr automatically.

**Tag `movies` (Radarr only):** if the Radarr application in Prowlarr has the tag
`movies`, Prowlarr syncs to Radarr only the indexers that also have that tag.
Give `movies` to every new indexer that should reach Radarr. Leave it off
indexers whose test query has no results in the movie categories. Radarr
refuses to save those, and Prowlarr logs `400:BadRequest ... /api/v3/indexer`
on every sync. On hef-docker this applies to LimeTorrents, whose "latest" feed
has no movies, and to sukebei, which is adult-only. Sonarr has no tag and
still gets every indexer.

Some public indexers sit behind Cloudflare and need FlareSolverr; that is not yet
part of this stack (see `TODO.md`).

### Audio language and quality rules (set by init)

Radarr and Sonarr accept **English, Spanish (Spain) or Japanese** releases
only. Three custom formats score -10000 in every quality profile, so matching
releases are rejected:

| Custom format | Matches |
| --- | --- |
| `Spanish (Latino) language` | parsed language "Spanish (Latino)" |
| `Spanish (Latino) in title` | `Latino`, `LATAM`, `ES-419`, `Lat-Eng`, `Dual Lat`... in the release name |
| `Unwanted language` | none of English, Spanish, Japanese or Unknown |

Untagged releases parse as "Unknown" and pass. Profiles allow upgrades, so a
file that now scores -10000 is replaced when an acceptable release appears.
Radarr's profile language is "Any" (with "Original", a Spanish dub of an
English film is rejected).

The `HD-1080p` profile (the one Seerr uses) also accepts 720p and DVD-level
releases (DVD, 480p/576p WEB and Blu-ray) when no 1080p exists. Its cutoff
stays 1080p, so a better copy replaces them. SDTV, CAM and telesync stay off.

To change the rules, edit `language_rules()` and `FALLBACK_QUALITIES` in
`bootstrap/bootstrap.py` and run init again.

### Add the stack to the home dashboard (`dashboard.home.lan`)

Do this **after** `scripts/verify.sh` passes. The owner wants the stack on the
home dashboard `dashboard.home.lan`. The Claude Code session named
**`proteo-tuneladora-*`** (find it with `ListAgents`; the suffix changes) owns
that change. Send it one message (`SendMessage`) with the entries below, filled
with the real host. Send **no** passwords or API keys. If the session is not
running, tell the human that this step is still open.

| Name | URL | Icon hint | Group |
| --- | --- | --- | --- |
| Helios Console | `http://HOST:8088` | sun | Media |
| Jellyfin | `http://HOST:8096` | jellyfin | Media |
| Seerr | `http://HOST:5055` | jellyseerr | Media |
| Radarr | `http://HOST:7878` | radarr | Media |
| Sonarr | `http://HOST:8989` | sonarr | Media |
| Prowlarr | `http://HOST:9696` | prowlarr | Media |
| Deluge | `http://HOST:8112` | deluge | Media |

Health endpoints for status dots: Console `/healthz`, Jellyfin `/health`,
Seerr `/api/v1/status`, Radarr/Sonarr/Prowlarr `/ping`, Deluge `/`.

---

## 11. WireGuard (NordLynx): manual setup without a conf file

NordVPN gives no WireGuard file. Get the private key with an access token
(Nord Account -> NordVPN -> *Set up NordVPN manually* -> **Generate new token**):

```bash
curl -s -u token:<ACCESS_TOKEN> https://api.nordvpn.com/v1/users/services/credentials
# the JSON field "nordlynx_private_key" is the key
```

Then in `.env` (never commit it):

```
VPN_TYPE=wireguard
NORDVPN_WIREGUARD_PRIVATE_KEY=<nordlynx_private_key>
NORDVPN_WIREGUARD_ADDRESSES=10.5.0.2/32
```

and `docker compose up -d`, then `scripts/verify.sh --killswitch`.
Revoke the access token afterwards if it is not needed.

---

## 12. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `AUTH_FAILED` in `docker logs helios-gluetun`; `verify.sh` FAIL on NordVPN login | The account e-mail/password was used. OpenVPN needs service credentials | Section 6, then `docker compose up -d` |
| Gluetun restarts: `cannot open TUN/TAP` or `/dev/net/tun` | No tun device (LXC) | Section 1.2 on the Proxmox host, restart the container |
| `up -d`: "container helios-gluetun is unhealthy" | VPN cannot connect (login, country with no P2P servers, no internet) | `docker logs helios-gluetun`; try an empty `NORDVPN_SERVER_COUNTRIES` |
| Deluge unreachable (WebUI/Radarr cannot connect) after Gluetun restarted | Deluge shares Gluetun's network namespace; after a raw `docker restart/stop/start` of Gluetun it sits in the old one. Its healthcheck normally fixes this within about 90 s (Docker restarts it) | Wait ~90 s; if it does not recover, `docker restart helios-deluge`. Prefer `docker compose restart gluetun`, which restarts Deluge too |
| Deluge WebUI unreachable from the LAN | Gluetun firewall blocks the LAN | Set `LAN_SUBNET` in `.env` (e.g. `192.168.1.0/24`), `docker compose up -d` |
| `Permission denied` on `/data`, import fails in Radarr/Sonarr | Folder owner is not `PUID:PGID` | `sudo chown -R PUID:PGID DATA_ROOT` (not on NFS: fix the export's anonuid/anongid); re-run `scripts/install.sh` |
| Hardlinks do not work, disk use doubles | `torrents/` and `media/` on different filesystems or different NFS mounts | Put both under one mount; `scripts/install.sh` prints a WARN and runs a hardlink test |
| Radarr/Sonarr "no free space" or cannot import | `DATA_ROOT` not mounted yet at boot | Fix the mount (`_netdev`), then `docker compose up -d` |
| Port forwarding / "not connectable" in Deluge | NordVPN offers no port forwarding (Dedicated IP add-on included) | **Expected.** Fine for public indexers; private trackers with ratio rules are a problem |
| Prowlarr has no indexers | None are preconfigured | Section 10 |
| Prowlarr logs `400:BadRequest [POST] .../api/v3/indexer`, Radarr says "no results in the configured categories" | Radarr refuses an indexer whose test query has no movie results | Section 10, tag `movies`: leave it off that indexer |
| Seerr/console shows a download "Warning · Deluge is reporting an error"; Deluge torrent in `Error` state with message `Permission denied`, paused | The NAS refused a write. The client still shows `777`, because the UGOS ACL on the NAS decides access (section 1.4). Seen once on 05-12-2026, a few hours after the data moved to the NAS; the cause was not confirmed and the ACL was open again afterwards | Check the ACL on the NAS (`getfacl`). If it allows the write, force a recheck of the torrent and resume it in Deluge (WebUI: right-click -> Force Re-check, then Resume). If it happens again, check the NAS logs at that time |
| Jellyfin `FFmpeg exited with code 254` / "No such file or directory" | The file was replaced or deleted (for example a dub that the language rules removed) and the library still lists it | Dashboard -> Libraries -> Scan, or `POST /Library/Refresh` |
| `docker compose pull` fails for `console` | The image is built locally | Use `--ignore-buildable` |
| `init` fails | An app was not ready yet | Wait, then re-run the init command (idempotent) |
| `verify.sh` FAIL `public IP equals the HOST public IP` | Traffic is not in the tunnel | Stop using the stack; check Gluetun logs; do not add the NordVPN app to the host |

---

## 13. Update

```bash
cd /opt/helios-arr-stack
scripts/backup.sh ~/helios-backups                  # safety copy first (mkdir -p it once)
git pull --ff-only
docker compose pull --ignore-buildable
docker compose up -d --build
docker compose --profile init run --rm init         # idempotent, picks up new defaults
scripts/verify.sh
docker image prune -f                               # optional: drop old image layers
```

Images use `latest` tags unless pinned in `.env` (the `*_IMAGE` keys). To
freeze a known-good version, set e.g. `RADARR_IMAGE=lscr.io/linuxserver/radarr:5.x.y`.

---

## 14. Backup and restore

Backup (no downtime) of `CONFIG_ROOT` and `.env`, to a folder owned by your
user (no root needed):

```bash
mkdir -p ~/helios-backups
scripts/backup.sh ~/helios-backups                  # keeps the newest 7; --keep N to change
```

Without an argument `backup.sh` writes to `./backups` (relative to where you
run it); that folder is git-ignored (`backups/` in `.gitignore`), so an
archive with secrets cannot be committed by accident.

Run it from your own crontab (`crontab -e`, not root's), for example daily at 03:30:

```
30 3 * * * cd /opt/helios-arr-stack && scripts/backup.sh ~/helios-backups >>~/helios-backups/backup.log 2>&1
```

(`~` is expanded by cron's shell; use absolute paths if yours does not.) If
`CONFIG_ROOT` contains files owned by another user, run the backup as that
user or as root (`sudo crontab -e`).

The archive contains `.env` (all secrets): store it with mode 600 on trusted
storage. Media files under `DATA_ROOT` are **not** included; back those up
separately.

Restore, also on a NEW machine (clone the repository first, then run as the
owner of `CONFIG_ROOT` or as root). `.env` must be extracted **first**, because
it says where `CONFIG_ROOT` is:

```bash
cd /opt/helios-arr-stack
ARCHIVE=~/helios-backups/helios-arr-YYYYmmdd-HHMMSS.tar.gz
docker compose down 2>/dev/null || true                    # only matters if a stack is already running
tar -xzf "$ARCHIVE" -C . .env                              # overwrites .env
chmod 600 .env
CONFIG_ROOT=$(grep '^CONFIG_ROOT=' .env | cut -d= -f2-)   # read it from the restored .env
mkdir -p "$CONFIG_ROOT"                                    # prefix with sudo if the parent is root-owned
tar -xzpf "$ARCHIVE" -C "$CONFIG_ROOT" --strip-components=1 --wildcards 'config/*'   # sudo if needed
docker compose up -d && scripts/verify.sh
```

(On a new machine, run `scripts/install.sh` after the `.env` step and before
`docker compose up -d` to check Docker and prepare the data folders; it keeps
the restored `.env`.)

## 15. Uninstall

```bash
scripts/uninstall.sh            # removes containers + network; keeps config, data and .env
scripts/uninstall.sh --images   # also removes images
```

Deleting `CONFIG_ROOT`, `DATA_ROOT` or `.env` is a manual, deliberate step.

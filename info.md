# *arr Media Stack: Extracted Transcript Data

## 1. Name corrections (transcript → actual)

| Transcript | Actual name | Confidence |
|---|---|---|
| "R stack" | *arr stack (Radarr, Sonarr, Prowlarr…) | High |
| Sear | Seerr (Jellyseerr / Overseerr family) | High |
| Radar | Radarr | High |
| Sonar | Sonarr | High |
| Prowler | Prowlarr | High |
| Deluge | Deluge | Exact |
| Gluten | Gluetun | High |
| Jellyfin | Jellyfin | Exact |

## 2. Components (as stated, plus user decision)

| Component | Role | Media scope |
|---|---|---|
| Seerr | Request front-end: users request a movie or show | Movies + TV |
| Radarr | Gets requests, searches through Prowlarr, picks a release, renames and sorts finished files | Movies |
| Sonarr | Same as Radarr | TV |
| Prowlarr | Searches indexers for Radarr and Sonarr | Both |
| Deluge | Download client (given as one example: "like Deluge") | Both |
| Gluetun | VPN container that Deluge runs behind ("often", so optional) | n/a |
| NordVPN | VPN provider used by Gluetun (**user decision**: existing subscription) | n/a |
| Jellyfin | Media server: adds files to the library and streams them | Both |

## 3. Pipeline (stated order)

1. A user makes a request in **Seerr**.
2. Seerr sends it to **Radarr** (movies) or **Sonarr** (TV).
3. Radarr or Sonarr asks **Prowlarr** to search the indexers.
4. Radarr or Sonarr **picks the best release**.
5. The release goes to **Deluge**, which runs behind **Gluetun** (connected to **NordVPN**).
6. When the download finishes, Radarr or Sonarr **renames and sorts** the files.
7. **Jellyfin** adds them to the library, ready to stream.

## 4. Stated behaviours and requirements

- **VPN kill-switch:** if the VPN drops, the download client loses its connection rather than leaking traffic.
- Movies and TV are routed to separate managers.
- Release selection is automatic ("pick the best release"). The criteria aren't given.
- Renaming and sorting happen after the download, inside Radarr or Sonarr.
- **User requirement:** use the user's existing NordVPN subscription; don't buy another VPN.

## 5. VPN provider: NordVPN

### Decision
- vpn_provider: NordVPN (existing subscription)
- vpn_container: Gluetun (native NordVPN support; documented officially by NordVPN)
- applies_to: Deluge only (routed through Gluetun's network namespace)

### Connection options

| Option | Protocol | Credentials needed | Effort | Notes |
|---|---|---|---|---|
| A (recommended start) | OpenVPN | NordVPN *service credentials* (NOT account email/password) | Low | Nord account → Advanced Settings → "Set up NordVPN manually" → email verification code |
| B (performance) | WireGuard / NordLynx | WireGuard private key + address | Medium | Nord gives no WireGuard config file; get the key with an access token (Nord manual-setup page) and a community generator script |

### Gluetun environment variables

```yaml
# Option A — OpenVPN
VPN_SERVICE_PROVIDER: nordvpn
VPN_TYPE: openvpn
OPENVPN_USER: <service_credentials_username>
OPENVPN_PASSWORD: <service_credentials_password>
SERVER_CATEGORIES: P2P          # torrenting only allowed on P2P servers
SERVER_COUNTRIES: <user_choice> # unspecified

# Option B — WireGuard
VPN_SERVICE_PROVIDER: nordvpn
VPN_TYPE: wireguard
WIREGUARD_PRIVATE_KEY: <derived_private_key>
WIREGUARD_ADDRESSES: <address>/32   # verify if required for current Gluetun version
SERVER_CATEGORIES: P2P
SERVER_COUNTRIES: <user_choice>
```

### Constraints and known limitations
- NO port forwarding on standard NordVPN servers or with the Dedicated IP add-on.
  - Port forwarding is only available with the paid Dedicated Server add-on.
  - Impact: the client isn't "connectable", so it reaches fewer peers and seeds less well.
  - Severity: LOW for public indexers; HIGH if private trackers with ratio requirements are used.
  - Action: Deluge's incoming-port, UPnP and NAT-PMP settings do nothing here; disable them.
- Torrenting is permitted only on P2P-category servers, so enforce it with `SERVER_CATEGORIES`.
- The kill-switch comes from Gluetun's firewall plus the shared network namespace, not from Nord's app.
- Do NOT install the NordVPN Linux app on the host; Gluetun replaces it.

### Secrets handling
- Store service credentials or the WireGuard private key in `.env` or Docker secrets, never in committed compose files.

### Verification checks (for implementing agent)
- The public IP seen from inside the Deluge container ≠ the host's public IP.
- Stop Gluetun → Deluge has zero connectivity (kill-switch test).
- Run a DNS leak test from inside the Deluge container.

## 6. Inferred (not stated, so verify)

- The kill-switch probably works because Deluge shares Gluetun's network namespace (`network_mode: service:gluetun` in Docker Compose).
- Each piece probably runs in its own container.
- Prowlarr probably syncs its indexers to Radarr and Sonarr through their APIs.
- Seerr probably connects to Jellyfin for sign-in and to check what's already in the library.
- Radarr, Sonarr, Deluge and Jellyfin probably need to share storage paths so files can be moved or hardlinked.

## 7. Missing from the source

None of the following is in the transcript:

- configs, ports, images or versions
- folder structure and paths
- indexers
- quality profiles
- the host OS
- subtitles or other tools such as Bazarr
- a reverse proxy
- authentication

The VPN provider is now resolved (NordVPN). The promised tutorial hasn't been published ("comment below and I'll add it to my GitHub"), and no repo is named.

## 8. Open questions for user

- OpenVPN (simpler) or WireGuard (faster)?
- Preferred NordVPN server country?
- Public indexers only, or private trackers too? (This decides whether the lack of port forwarding matters.)

## 9. Machine-readable version

```yaml
source:
  type: short-form video transcript (SRT, 10 cues, ~28s)
  intent: overview of a typical *arr media stack; promotional CTA at end
  cta: "tutorial to be added to author's GitHub on request (not yet available, repo unnamed)"

user_decisions:
  - vpn_provider: nordvpn
    reason: existing subscription; avoid paying for another VPN

components:
  - id: seerr
    transcript_name: Sear
    role: request_frontend
    scope: [movies, tv]
  - id: radarr
    transcript_name: Radar
    role: media_manager
    scope: [movies]
    duties: [receive_request, query_indexer_manager, select_release, send_to_download_client, rename, sort]
  - id: sonarr
    transcript_name: Sonar
    role: media_manager
    scope: [tv]
    duties: [receive_request, query_indexer_manager, select_release, send_to_download_client, rename, sort]
  - id: prowlarr
    transcript_name: Prowler
    role: indexer_manager
    duties: [search_indexers]
  - id: deluge
    transcript_name: Deluge
    role: download_client
    note: "given as example ('like Deluge'); substitutable"
    network: via gluetun
    incoming_port: disabled   # no port forwarding with NordVPN
  - id: gluetun
    transcript_name: Gluten
    role: vpn_container
    optional: true   # "often running behind"
    behavior: kill_switch  # client loses connectivity on VPN drop, no leak
    provider: nordvpn
    vpn_type: [openvpn, wireguard]   # pending user choice
    server_categories: P2P
    server_countries: unspecified
  - id: jellyfin
    transcript_name: Jellyfin
    role: media_server
    duties: [library_import, streaming]

vpn:
  provider: nordvpn
  options:
    openvpn:
      env: {VPN_SERVICE_PROVIDER: nordvpn, VPN_TYPE: openvpn, OPENVPN_USER: secret, OPENVPN_PASSWORD: secret}
      credentials: nord_service_credentials   # not account login
      effort: low
    wireguard:
      env: {VPN_SERVICE_PROVIDER: nordvpn, VPN_TYPE: wireguard, WIREGUARD_PRIVATE_KEY: secret, WIREGUARD_ADDRESSES: "<addr>/32"}
      credentials: private_key_via_access_token_and_generator
      effort: medium
  limitations:
    port_forwarding: false   # only with paid Dedicated Server add-on
    torrenting_allowed_on: P2P servers only
  secrets_storage: [.env, docker_secrets]
  verification:
    - container_public_ip != host_public_ip
    - stop_gluetun => deluge_no_connectivity
    - dns_leak_test_from_deluge

flow:
  - {from: user,     to: seerr,           action: request_media}
  - {from: seerr,    to: radarr,          condition: movie}
  - {from: seerr,    to: sonarr,          condition: tv}
  - {from: [radarr, sonarr], to: prowlarr, action: search_indexers}
  - {from: [radarr, sonarr], to: [radarr, sonarr], action: select_best_release}
  - {from: [radarr, sonarr], to: deluge,  action: send_release}
  - {from: deluge,   via: gluetun(nordvpn), action: download}
  - {from: deluge,   to: [radarr, sonarr], trigger: download_complete, action: rename_and_sort}
  - {from: [radarr, sonarr], to: jellyfin, action: add_to_library}
  - {from: jellyfin, to: user,            action: stream}

requirements_stated:
  - download traffic must not leak if the VPN fails
  - movies and tv are handled by separate managers
  - use existing NordVPN subscription (user)

inferred_unverified:
  - deluge shares gluetun network namespace
  - containerized deployment
  - prowlarr syncs indexers to radarr/sonarr via API
  - seerr integrates with jellyfin (auth/library availability)
  - shared storage paths across radarr/sonarr/deluge/jellyfin

unspecified:
  - deployment method, images, versions, ports
  - directory layout / paths
  - indexers
  - quality profiles / release selection criteria
  - auth, reverse proxy, host OS
  - auxiliary tools (subtitles, etc.)

open_questions:
  - vpn_type: openvpn | wireguard
  - nord_server_country
  - tracker_type: public_only | includes_private   # decides if no port forwarding matters
```

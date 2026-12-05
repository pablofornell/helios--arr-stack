"""Helios *arr stack bootstrap: configure every app through its HTTP API.

Idempotent: every step reads the current state first and only creates or
updates what is missing, so running it again changes nothing and exits 0.
Python 3.12 standard library only (runs in python:3.12-alpine).

    docker compose --profile init run --rm init
"""

import http.cookiejar
import json
import os
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request

TIMEOUT = int(os.environ.get("BOOTSTRAP_TIMEOUT", "300"))  # seconds to wait for each app
SUMMARY = []  # rows of (app, item, state)


class StepError(Exception):
    pass


def env(name, default=None):
    value = os.environ.get(name, default)
    if value is None or value == "":
        raise StepError(f"environment variable {name} is required")
    return value


SECRETS = ("RADARR_API_KEY", "SONARR_API_KEY", "PROWLARR_API_KEY", "DELUGE_PASSWORD", "ADMIN_PASSWORD")


def redact(text):
    """Hide secret values in error text (*arr validation errors echo the attempted values)."""
    for name in SECRETS:
        if os.environ.get(name):
            text = text.replace(os.environ[name], "***")
    if JELLYFIN.get("api_key"):  # generated at run time, not in the environment
        text = text.replace(JELLYFIN["api_key"], "***")
    return text


def log(app, msg):
    print(f"[{app}] {msg}", flush=True)


def record(app, item, state):
    SUMMARY.append((app, item, state))
    log(app, f"{item}: {state}")


# ------------------------------------------------------------------ HTTP


def session():
    """An opener that keeps cookies (Deluge, Seerr and the *arr login use them)."""
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def call(method, url, body=None, headers=None, opener=None, form=False):
    """Send a request and return the decoded JSON body (or text, or None)."""
    headers = dict(headers or {})
    data = None
    if body is not None:
        if form:
            data = urllib.parse.urlencode(body).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
    headers.setdefault("Accept", "application/json")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with (opener or urllib.request.build_opener()).open(req, timeout=60) as resp:
            raw = resp.read().decode()
    except urllib.error.HTTPError as e:
        detail = redact(e.read().decode(errors="replace"))[:600]
        raise StepError(f"{method} {url} -> HTTP {e.code}: {detail}") from None
    except (urllib.error.URLError, OSError) as e:
        raise StepError(f"{method} {url} -> {e}") from None
    if not raw:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return raw


def wait_for(app, url, headers=None):
    """Retry GET url with backoff until it answers 2xx."""
    deadline, delay, last = time.monotonic() + TIMEOUT, 1, ""
    log(app, f"waiting for {url}")
    while time.monotonic() < deadline:
        try:
            call("GET", url, headers=headers)
            log(app, "is up")
            return
        except StepError as e:
            last = str(e)
        time.sleep(delay)
        delay = min(delay * 2, 10)
    raise StepError(f"{app} did not answer within {TIMEOUT}s ({last})")


def split_url(url):
    """http://host:port/base -> (host, port, base, use_ssl)."""
    u = urllib.parse.urlsplit(url)
    ssl = u.scheme == "https"
    return u.hostname, u.port or (443 if ssl else 80), u.path.rstrip("/"), ssl


def set_fields(resource, values):
    """Set the 'fields' of an *arr provider resource (download client, application...)."""
    for field in resource["fields"]:
        if field["name"] in values:
            field["value"] = values[field["name"]]
    return resource


def field(resource, name):
    return next((f.get("value") for f in resource["fields"] if f["name"] == name), None)


# ------------------------------------------------------------------ Deluge


def deluge():
    url, password = env("DELUGE_URL").rstrip("/") + "/json", env("DELUGE_PASSWORD")
    downloads = env("DOWNLOADS_ROOT")
    opener, ids = session(), iter(range(1, 10_000))

    def rpc(method, *params):
        reply = call("POST", url, {"method": method, "params": list(params), "id": next(ids)}, opener=opener)
        if reply.get("error"):
            raise StepError(redact(f"deluge {method}: {reply['error'].get('message')}"))
        return reply["result"]

    if rpc("auth.login", password):
        record("deluge", "web password", "ok")
    elif rpc("auth.login", "deluge"):
        if not rpc("auth.change_password", "deluge", password):
            raise StepError("deluge: could not change the default web password")
        record("deluge", "web password", "changed from default")
    else:
        raise StepError("deluge: login failed with DELUGE_PASSWORD and with the default password")

    # Connect the web UI to the local daemon (the daemon may still be starting).
    deadline = time.monotonic() + TIMEOUT
    while not rpc("web.connected"):
        hosts = rpc("web.get_hosts")
        if not hosts:
            raise StepError("deluge: the web UI has no daemon in its host list")
        try:
            rpc("web.connect", hosts[0][0])
        except StepError as e:
            log("deluge", f"connect to daemon failed, retrying ({e})")
        if not rpc("web.connected"):
            if time.monotonic() > deadline:
                raise StepError("deluge: the web UI could not connect to the daemon")
            time.sleep(3)
    record("deluge", "daemon connection", "ok")

    # No port forwarding through NordVPN: UPnP, NAT-PMP, LSD and random ports are useless.
    # DHT stays on (magnet links from public indexers need it; it runs inside the tunnel).
    wanted = {
        "download_location": downloads,
        "upnp": False,
        "natpmp": False,
        "lsd": False,
        "random_port": False,
        "dht": True,
        # Fair seeding: upload as much as was downloaded (SEED_RATIO), then pause. Radarr/Sonarr
        # remove paused torrents that reached the ratio (Completed Download Handling); the
        # hardlinked copy in the library stays.
        "stop_seed_at_ratio": True,
        "stop_seed_ratio": float(os.environ.get("SEED_RATIO") or 1.0),
        "remove_seed_at_ratio": False,
    }
    current = rpc("core.get_config")
    changes = {k: v for k, v in wanted.items() if current.get(k) != v}
    if changes:
        rpc("core.set_config", changes)
        record("deluge", "core config", "updated " + ",".join(sorted(changes)))
    else:
        record("deluge", "core config", "ok")

    # Radarr/Sonarr/Prowlarr file their torrents under labels (categories).
    if "Label" in rpc("core.get_enabled_plugins"):
        record("deluge", "Label plugin", "ok")
    else:
        rpc("core.enable_plugin", "Label")
        deadline = time.monotonic() + 30
        while "Label" not in rpc("core.get_enabled_plugins"):
            if time.monotonic() > deadline:
                raise StepError("deluge: the Label plugin did not enable")
            time.sleep(1)
        record("deluge", "Label plugin", "enabled")


# ------------------------------------------------------------------ Radarr / Sonarr


ARRS = {
    # app: (env prefix, root env, category field, category, rename key, download subfolder)
    "radarr": ("RADARR", "MOVIES_ROOT", "movieCategory", "radarr", "renameMovies", "movies"),
    "sonarr": ("SONARR", "TV_ROOT", "tvCategory", "tv-sonarr", "renameEpisodes", "tv"),
}


def arr_api(prefix, version):
    base = env(f"{prefix}_URL").rstrip("/") + f"/api/{version}"
    headers = {"X-Api-Key": env(f"{prefix}_API_KEY")}
    return lambda method, path, body=None: call(method, base + path, body, headers)


def deluge_client(api, app, values):
    """Create or update the Deluge download client of an *arr app (Radarr, Sonarr, Prowlarr)."""
    existing = next((c for c in api("GET", "/downloadclient") if c["implementation"] == "Deluge"), None)
    if existing is None:
        schema = next(s for s in api("GET", "/downloadclient/schema") if s["implementation"] == "Deluge")
        client = set_fields(schema, values)
        client.update(name="Deluge", enable=True, priority=1)
        api("POST", "/downloadclient", client)  # the app tests the connection before saving
        record(app, "download client Deluge", "created")
        return
    # The API hides the stored password, so it is not compared; a wrong one fails the test below.
    stale = {k: v for k, v in values.items() if k != "password" and field(existing, k) != v}
    if stale or not existing.get("enable"):
        set_fields(existing, values)["enable"] = True
        api("PUT", f"/downloadclient/{existing['id']}", existing)
        record(app, "download client Deluge", "updated " + ",".join(sorted(stale) or ["enable"]))
    else:
        api("POST", "/downloadclient/test", existing)
        record(app, "download client Deluge", "ok")


def arr(app):
    prefix, root_env, category_field, category, rename_key, subfolder = ARRS[app]
    api = arr_api(prefix, "v3")
    root = env(root_env).rstrip("/")

    # Root folder (it must already exist on disk: Radarr/Sonarr do not create it).
    if any(r["path"].rstrip("/") == root for r in api("GET", "/rootfolder")):
        record(app, f"root folder {root}", "ok")
    else:
        api("POST", "/rootfolder", {"path": root})
        record(app, f"root folder {root}", "created")

    # Deluge download client, with its own category (Deluge label).
    values = {
        "host": env("DELUGE_HOST"),
        "port": 8112,
        "useSsl": False,
        "password": env("DELUGE_PASSWORD"),
        category_field: category,
    }
    schema = next(s for s in api("GET", "/downloadclient/schema") if s["implementation"] == "Deluge")
    if any(f["name"] == "downloadDirectory" for f in schema["fields"]):
        values["downloadDirectory"] = env("DOWNLOADS_ROOT").rstrip("/") + "/" + subfolder
    deluge_client(api, app, values)

    # Rename files on import, hardlink instead of copy.
    naming = api("GET", "/config/naming")
    if naming.get(rename_key) is not True:
        naming[rename_key] = True
        api("PUT", f"/config/naming/{naming['id']}", naming)
        record(app, rename_key, "enabled")
    else:
        record(app, rename_key, "ok")
    media = api("GET", "/config/mediamanagement")
    if media.get("copyUsingHardlinks") is not True:
        media["copyUsingHardlinks"] = True
        api("PUT", f"/config/mediamanagement/{media['id']}", media)
        record(app, "hardlinks", "enabled")
    else:
        record(app, "hardlinks", "ok")

    jellyfin_connection(app, api)
    language_rules(app, api)
    web_login(app, prefix, api)


# The profile Seerr requests with also takes 720p and DVD-level releases, but only when no
# 1080p exists: the cutoff stays 1080p and upgrades are on, so a better copy replaces it.
FALLBACK_PROFILE = "HD-1080p"
FALLBACK_QUALITIES = {"DVD", "DVD-R", "WEBDL-480p", "WEBRip-480p", "Bluray-480p", "Bluray-576p",
                      "HDTV-720p", "WEBDL-720p", "WEBRip-720p", "Bluray-720p"}


def allow_qualities(profile, names):
    for item in profile["items"]:
        members = item.get("items") or [item]
        for member in members:
            if member["quality"]["name"] in names:
                member["allowed"] = True
        if any(m["allowed"] for m in members):
            item["allowed"] = True


BLOCK = -10000  # far below every profile's minimum score (0): the release is rejected


def language_rules(app, api):
    """Accept English, Spanish (Spain) or Japanese releases only; reject Latin-American Spanish dubs.

    Custom formats scored BLOCK in every quality profile. Profiles allow upgrades, so a
    file that now scores BLOCK (e.g. a Latino dub grabbed before) is replaced when a better
    release appears. Radarr's profile language goes from "Original" to "Any", or a Spanish
    (Spain) dub of an English film would be rejected.
    """
    langs = {l["name"]: l["id"] for l in api("GET", "/language")}
    spec_schema = {s["implementation"]: s for s in api("GET", "/customformat/schema")}

    def spec(name, implementation, value, negate=False, required=False):
        out = json.loads(json.dumps(spec_schema[implementation]))
        set_fields(out, {"value": value})
        out.update(name=name, negate=negate, required=required)
        return out

    # Conditions of DIFFERENT types inside one custom format are ANDed by Radarr/Sonarr, so
    # the language rule and the title rule for Latino dubs are two formats.
    latino_title = (r"(?i)\b(latino|latam|es[ ._-]?419|lat(in)?[ ._-]?spa(nish)?"
                    r"|lat[ ._-]?(eng|ing|en|cast)|(eng|ing|en|cast)[ ._-]?lat|dual[ ._-]?lat)\b")
    wanted = {
        "Spanish (Latino) language": [
            spec("Latino language", "LanguageSpecification", langs["Spanish (Latino)"]),
        ],
        "Spanish (Latino) in title": [
            spec("Latino in title", "ReleaseTitleSpecification", latino_title),
        ],
        # Required conditions of one type are ANDed: matches when no language is English,
        # Spanish or Japanese (anime). Untagged releases parse as "Unknown": let them through
        # (Sonarr then assumes the series' original language).
        "Unwanted language": [
            spec(f"Not {name}", "LanguageSpecification", langs[name], negate=True, required=True)
            for name in ("English", "Spanish", "Japanese", "Unknown")
        ],
    }

    def signature(specs):
        return sorted((x["implementation"], x["negate"], x["required"], str(field(x, "value"))) for x in specs)

    existing = {c["name"]: c for c in api("GET", "/customformat")}
    ids = {}
    for name, specs in wanted.items():
        cf = existing.get(name)
        if cf is None:
            cf = api("POST", "/customformat", {"name": name, "includeCustomFormatWhenRenaming": False,
                                              "specifications": specs})
            record(app, f"custom format '{name}'", "created")
        elif signature(cf["specifications"]) != signature(specs):
            cf["specifications"] = specs
            cf = api("PUT", f"/customformat/{cf['id']}", cf)
            record(app, f"custom format '{name}'", "updated")
        else:
            record(app, f"custom format '{name}'", "ok")
        ids[cf["id"]] = name

    changed = []
    for profile in api("GET", "/qualityprofile"):
        before = json.dumps(profile, sort_keys=True)
        items = {i["format"]: i for i in profile.get("formatItems", [])}
        for cf_id, name in ids.items():
            items.setdefault(cf_id, {"format": cf_id, "name": name})["score"] = BLOCK
        profile["formatItems"] = list(items.values())
        profile["upgradeAllowed"] = True
        if profile["name"] == FALLBACK_PROFILE:
            allow_qualities(profile, FALLBACK_QUALITIES)
        if "language" in profile and profile["language"].get("name") != "Any":
            profile["language"] = {"id": langs["Any"], "name": "Any"}
        if json.dumps(profile, sort_keys=True) != before:
            api("PUT", f"/qualityprofile/{profile['id']}", profile)
            changed.append(profile["name"])
    record(app, "quality profiles (language, DVD fallback)", "updated " + ", ".join(changed) if changed else "ok")


# Events after which Radarr/Sonarr ask Jellyfin to rescan. Jellyfin cannot watch an NFS
# share for changes, so without this, new files only appear after the 12 h scheduled scan.
JF_EVENTS = ("onDownload", "onUpgrade", "onImportComplete", "onRename",
             "onMovieDelete", "onMovieFileDelete", "onMovieFileDeleteForUpgrade",
             "onSeriesDelete", "onEpisodeFileDelete", "onEpisodeFileDeleteForUpgrade")


def jellyfin_connection(app, api):
    """Create or update the "Emby / Jellyfin" connection that refreshes the library on import."""
    host, port, url_base, ssl = split_url(env("JELLYFIN_URL"))
    values = {"host": host, "port": port, "useSsl": ssl, "urlBase": url_base or "",
              "apiKey": JELLYFIN["api_key"], "notify": False, "updateLibrary": True}
    existing = next((n for n in api("GET", "/notification") if n["implementation"] == "MediaBrowser"), None)
    conn = existing or next(s for s in api("GET", "/notification/schema") if s["implementation"] == "MediaBrowser")
    events = [k for k in JF_EVENTS if k in conn]
    # The API may hide the stored apiKey, so it is not compared; a wrong one fails the test below.
    stale = [k for k, v in values.items() if k != "apiKey" and field(conn, k) != v] + [k for k in events if conn.get(k) is not True]
    if existing is None or stale:
        set_fields(conn, values)
        conn.update({k: True for k in events}, name="Jellyfin", enable=True)
        if existing is None:
            api("POST", "/notification", conn)  # the app tests the connection before saving
            record(app, "Jellyfin connection", "created")
        else:
            api("PUT", f"/notification/{existing['id']}", conn)
            record(app, "Jellyfin connection", "updated " + ",".join(sorted(stale)))
    else:
        api("POST", "/notification/test", conn)
        record(app, "Jellyfin connection", "ok")


def web_login(app, prefix, api):
    """Set the Forms login of an *arr web UI. The password cannot be read back, so test it by logging in."""
    user, password = env("ADMIN_USER"), env("ADMIN_PASSWORD")
    host = api("GET", "/config/host")
    if host.get("username") == user and arr_login_ok(prefix, user, password):
        record(app, f"web login {user}", "ok")
        return
    host.update(authenticationMethod="forms", username=user, password=password, passwordConfirmation=password)
    if host.get("authenticationRequired") != "enabled" and not host.get("allowedHosts"):
        # Radarr 7+/Sonarr refuse to save while auth is "disabled for local addresses" (set by
        # *__AUTH__REQUIRED in compose) and Allowed Hosts is empty. The env variable still wins
        # at runtime, so this only stores the stricter value in config.xml as a fallback.
        host["authenticationRequired"] = "enabled"
    api("PUT", f"/config/host/{host['id']}", host)
    record(app, f"web login {user}", "set")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def arr_login_ok(prefix, user, password):
    """True if the *arr Forms login accepts the credentials (redirect without loginFailed)."""
    url = env(f"{prefix}_URL").rstrip("/") + "/login"
    data = urllib.parse.urlencode({"username": user, "password": password, "rememberMe": "true"}).encode()
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        opener.open(urllib.request.Request(url, data=data, method="POST"), timeout=30)
        return False  # a successful login always redirects
    except urllib.error.HTTPError as e:
        return e.code in (301, 302, 303) and "loginFailed" not in (e.headers.get("Location") or "")
    except (urllib.error.URLError, OSError):
        return False


# ------------------------------------------------------------------ Prowlarr


def prowlarr():
    api = arr_api("PROWLARR", "v1")
    prowlarr_url = env("PROWLARR_URL").rstrip("/")
    apps = api("GET", "/applications")
    for name, prefix in (("Radarr", "RADARR"), ("Sonarr", "SONARR")):
        values = {
            "prowlarrUrl": prowlarr_url,
            "baseUrl": env(f"{prefix}_URL").rstrip("/"),
            "apiKey": env(f"{prefix}_API_KEY"),
        }
        existing = next((a for a in apps if a["implementation"] == name), None)
        if existing is None:
            schema = next(s for s in api("GET", "/applications/schema") if s["implementation"] == name)
            application = set_fields(schema, values)
            application.update(name=name, syncLevel="fullSync")
            api("POST", "/applications", application)
            record("prowlarr", f"application {name}", "created")
        elif existing.get("syncLevel") != "fullSync" or any(field(existing, k) != v for k, v in values.items() if k != "apiKey"):
            set_fields(existing, values)["syncLevel"] = "fullSync"
            api("PUT", f"/applications/{existing['id']}", existing)
            record("prowlarr", f"application {name}", "updated")
        else:
            record("prowlarr", f"application {name}", "ok")

    values = {"host": env("DELUGE_HOST"), "port": 8112, "useSsl": False, "password": env("DELUGE_PASSWORD"), "category": "prowlarr"}
    deluge_client(api, "prowlarr", values)
    web_login("prowlarr", "PROWLARR", api)


# ------------------------------------------------------------------ Jellyfin


JF_CLIENT = 'MediaBrowser Client="Helios Bootstrap", Device="init", DeviceId="helios-bootstrap", Version="1.0"'
JF_KEY_APP = "Helios Arr"
JELLYFIN = {}  # api_key, filled by jellyfin() for the Radarr/Sonarr connection


def jellyfin():
    base = env("JELLYFIN_URL").rstrip("/")
    user, password = env("ADMIN_USER"), env("ADMIN_PASSWORD")
    anon = {"Authorization": JF_CLIENT}

    if call("GET", base + "/System/Info/Public").get("StartupWizardCompleted"):
        record("jellyfin", "startup wizard", "ok")
    else:
        call("POST", base + "/Startup/Configuration",
             {"UICulture": "en-US", "MetadataCountryCode": "US", "PreferredMetadataLanguage": "en"}, anon)
        # GET creates the first user on 10.10 (Startup/User) and 10.11 (Startup/FirstUser).
        try:
            call("GET", base + "/Startup/FirstUser", headers=anon)
        except StepError:
            call("GET", base + "/Startup/User", headers=anon)
        call("POST", base + "/Startup/User", {"Name": user, "Password": password}, anon)
        call("POST", base + "/Startup/RemoteAccess", {"EnableRemoteAccess": True, "EnableAutomaticPortMapping": False}, anon)
        call("POST", base + "/Startup/Complete", headers=anon)
        record("jellyfin", "startup wizard", f"completed (admin {user})")

    auth = call("POST", base + "/Users/AuthenticateByName", {"Username": user, "Pw": password}, anon)
    headers = {"Authorization": f'{JF_CLIENT}, Token="{auth["AccessToken"]}"'}
    record("jellyfin", f"login as {user}", "ok")

    folders = call("GET", base + "/Library/VirtualFolders", headers=headers)
    libraries = (
        ("Movies", "movies", os.environ.get("JELLYFIN_MOVIES_PATH") or env("MOVIES_ROOT")),
        ("Shows", "tvshows", os.environ.get("JELLYFIN_TV_PATH") or env("TV_ROOT")),
    )
    for name, kind, path in libraries:
        if any(f["Name"] == name for f in folders):
            record("jellyfin", f"library {name}", "ok")
            continue
        query = urllib.parse.urlencode({"name": name, "collectionType": kind, "refreshLibrary": "true"})
        call("POST", f"{base}/Library/VirtualFolders?{query}",
             {"LibraryOptions": {"PathInfos": [{"Path": path}]}}, headers)
        record("jellyfin", f"library {name} ({path})", "created")

    keys = call("GET", base + "/Auth/Keys", headers=headers)["Items"]
    key = next((k["AccessToken"] for k in keys if k.get("AppName") == JF_KEY_APP), None)
    if key:
        record("jellyfin", f"API key '{JF_KEY_APP}'", "ok")
    else:
        call("POST", base + "/Auth/Keys?" + urllib.parse.urlencode({"app": JF_KEY_APP}), headers=headers)
        keys = call("GET", base + "/Auth/Keys", headers=headers)["Items"]
        key = next(k["AccessToken"] for k in keys if k.get("AppName") == JF_KEY_APP)
        record("jellyfin", f"API key '{JF_KEY_APP}'", "created")
    JELLYFIN["api_key"] = key


# ------------------------------------------------------------------ Seerr


def seerr():
    base = env("SEERR_URL").rstrip("/") + "/api/v1"
    opener = session()
    user, password = env("ADMIN_USER"), env("ADMIN_PASSWORD")

    def api(method, path, body=None):
        return call(method, base + path, body, opener=opener)

    public = api("GET", "/settings/public")
    login = {"username": user, "password": password, "email": env("ADMIN_EMAIL")}
    if public.get("mediaServerType") in (None, 4):  # 4 = not configured yet: link Jellyfin now
        host, port, url_base, ssl = split_url(env("JELLYFIN_URL"))
        login.update(hostname=host, port=port, urlBase=url_base, useSsl=ssl, serverType=2)  # 2 = Jellyfin
        api("POST", "/auth/jellyfin", login)
        record("seerr", "Jellyfin server", "linked")
    else:
        api("POST", "/auth/jellyfin", login)
        record("seerr", "Jellyfin server", "ok")

    libraries = api("POST", "/settings/jellyfin/library/sync")  # keeps the enabled flags
    wanted = [lib for lib in libraries if lib["name"] in ("Movies", "Shows")]
    if len(wanted) < 2:
        raise StepError(f"seerr: Jellyfin libraries Movies/Shows not found (got {[l['name'] for l in libraries]})")
    disabled = [lib for lib in wanted if not lib.get("enabled")]
    for lib in disabled:
        api("PUT", f"/settings/jellyfin/library/{urllib.parse.quote(lib['id'])}", {"enabled": True})
    record("seerr", "Jellyfin libraries", "enabled " + ",".join(l["name"] for l in disabled) if disabled else "ok")

    for app in ("radarr", "sonarr"):
        prefix, root_env = ARRS[app][0], ARRS[app][1]
        host, port, url_base, ssl = split_url(env(f"{prefix}_URL"))
        root = env(root_env).rstrip("/")
        existing = next((s for s in api("GET", f"/settings/{app}") if s["hostname"] == host and int(s["port"]) == port), None)
        if existing is not None:
            dirs = ["activeDirectory"] + (["activeAnimeDirectory"] if app == "sonarr" else [])
            stale = [k for k in dirs if (existing.get(k) or "").rstrip("/") != root]
            if stale:  # root folder moved (e.g. MOVIES_DIR/TV_DIR changed)
                body = {k: v for k, v in existing.items() if k != "id"}  # id is read-only in the body
                api("PUT", f"/settings/{app}/{existing['id']}", {**body, **{k: root for k in stale}})
                record("seerr", f"{app} server", "updated " + ",".join(stale))
            else:
                record("seerr", f"{app} server", "ok")
            continue
        arr = arr_api(prefix, "v3")
        profiles = arr("GET", "/qualityprofile")
        profile = next((p for p in profiles if p["name"] in ("HD-1080p", "HD - 720p/1080p")), profiles[0])
        server = {
            "name": app.capitalize(), "hostname": host, "port": port, "apiKey": env(f"{prefix}_API_KEY"),
            "useSsl": ssl, "baseUrl": url_base, "activeProfileId": profile["id"],
            "activeProfileName": profile["name"], "activeDirectory": root,
            "is4k": False, "isDefault": True, "externalUrl": "", "syncEnabled": True,
            "preventSearch": False, "tags": [],
        }
        if app == "radarr":
            server["minimumAvailability"] = "released"
        else:
            server.update(activeAnimeProfileId=profile["id"], activeAnimeProfileName=profile["name"],
                          activeAnimeDirectory=server["activeDirectory"], enableSeasonFolders=True,
                          seriesType="standard", animeSeriesType="anime", animeTags=[])
        api("POST", f"/settings/{app}", server)
        record("seerr", f"{app} server", "created")

    if api("GET", "/settings/public").get("initialized"):
        record("seerr", "initialized", "ok")
    else:
        api("POST", "/settings/initialize")
        record("seerr", "initialized", "done")


# ------------------------------------------------------------------ main


def wait_deluge():
    wait_for("deluge", env("DELUGE_URL").rstrip("/") + "/")


def wait_jellyfin():
    wait_for("jellyfin", env("JELLYFIN_URL").rstrip("/") + "/System/Info/Public")
    # Jellyfin answers the public info (and /health) while it is still loading;
    # the other endpoints give HTTP 503 until it is ready. Any answer other than
    # 503 (200 before the wizard, 401 after it) means ready.
    url = env("JELLYFIN_URL").rstrip("/") + "/Startup/Configuration"
    deadline = time.monotonic() + TIMEOUT
    while True:
        try:
            call("GET", url)
            return
        except StepError as e:
            if "HTTP 503" not in str(e):
                return
            if time.monotonic() > deadline:
                raise StepError(f"jellyfin still starting after {TIMEOUT}s") from None
        time.sleep(2)


def wait_rest():
    for app, prefix, path in (("radarr", "RADARR", "/api/v3/system/status"),
                              ("sonarr", "SONARR", "/api/v3/system/status"),
                              ("prowlarr", "PROWLARR", "/api/v1/system/status")):
        wait_for(app, env(f"{prefix}_URL").rstrip("/") + path, {"X-Api-Key": env(f"{prefix}_API_KEY")})
    wait_for("seerr", env("SEERR_URL").rstrip("/") + "/api/v1/status")


def main():
    started = time.monotonic()
    # Close the default-credential windows first: Deluge ships with the password
    # "deluge" and Jellyfin's startup wizard is open to anyone on the LAN until
    # it is completed. Neither step needs the other apps, so do not wait for them.
    steps = [
        ("wait deluge", wait_deluge),
        ("deluge", deluge),
        ("wait jellyfin", wait_jellyfin),
        ("jellyfin", jellyfin),
        ("wait others", wait_rest),
        ("radarr", lambda: arr("radarr")),
        ("sonarr", lambda: arr("sonarr")),
        ("prowlarr", prowlarr),
        ("seerr", seerr),
    ]
    for name, step in steps:
        print(f"==> {name}", flush=True)
        try:
            step()
        except StepError as e:
            print(f"\nFAILED at step '{name}': {e}", file=sys.stderr, flush=True)
            return 1
        except Exception:  # an unexpected API answer: show where it broke
            traceback.print_exc()
            print(f"\nFAILED at step '{name}': unexpected error (traceback above)", file=sys.stderr, flush=True)
            return 1

    width = max(len(f"{a}  {i}") for a, i, _ in SUMMARY)
    print(f"\n{'app / item'.ljust(width)}  state")
    print(f"{'-' * width}  {'-' * 20}")
    for app, item, state in SUMMARY:
        print(f"{(app.ljust(9) + item).ljust(width)}  {state}")
    print(f"\nbootstrap complete in {time.monotonic() - started:.0f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""E2E assertions: read every app's API and check what bootstrap.py configured.

Runs after bootstrap.py (twice) inside the e2e job. Also registers the mock
Torznab indexer in Prowlarr and checks that Prowlarr syncs it to Radarr and Sonarr.
Exit 0 only if every check passes.
"""

import os
import sys
import time
import urllib.parse

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "bootstrap"))
from bootstrap import JF_CLIENT, StepError, arr_api, arr_login_ok, call, session  # noqa: E402

E = os.environ
FAILURES = []


def check(name, ok, detail=""):
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f"  ({detail})" if detail and not ok else ""), flush=True)
    if not ok:
        FAILURES.append(name)


def arrs():
    for app, prefix, root_env, category_field, category in (
        ("radarr", "RADARR", "MOVIES_ROOT", "movieCategory", "radarr"),
        ("sonarr", "SONARR", "TV_ROOT", "tvCategory", "tv-sonarr"),
    ):
        print(f"{app}:")
        api = arr_api(prefix, "v3")
        roots = [r["path"].rstrip("/") for r in api("GET", "/rootfolder")]
        check(f"{app} has exactly one root folder {E[root_env]}", roots == [E[root_env].rstrip("/")], roots)
        clients = api("GET", "/downloadclient")
        deluge = [c for c in clients if c["implementation"] == "Deluge"]
        check(f"{app} has exactly one download client (Deluge)", len(clients) == 1 and len(deluge) == 1,
              [c["name"] for c in clients])
        if deluge:
            fields = {f["name"]: f.get("value") for f in deluge[0]["fields"]}
            check(f"{app} Deluge host={E['DELUGE_HOST']} port=8112 category={category}",
                  fields.get("host") == E["DELUGE_HOST"] and fields.get("port") == 8112
                  and fields.get(category_field) == category, fields)
            try:
                api("POST", "/downloadclient/test", deluge[0])
                check(f"{app} Deluge connection test", True)
            except StepError as e:
                check(f"{app} Deluge connection test", False, e)
        rename = "renameMovies" if app == "radarr" else "renameEpisodes"
        check(f"{app} {rename} on", api("GET", "/config/naming").get(rename) is True)
        check(f"{app} hardlinks on", api("GET", "/config/mediamanagement").get("copyUsingHardlinks") is True)
        jf = [n for n in api("GET", "/notification") if n["implementation"] == "MediaBrowser"]
        check(f"{app} has exactly one Jellyfin connection, library update on import",
              len(jf) == 1 and jf[0].get("onDownload") is True and jf[0].get("onUpgrade") is True
              and {f["name"]: f.get("value") for f in jf[0]["fields"]}.get("updateLibrary") is True,
              [n["name"] for n in jf])
        if jf:
            try:
                api("POST", "/notification/test", jf[0])
                check(f"{app} Jellyfin connection test", True)
            except StepError as e:
                check(f"{app} Jellyfin connection test", False, e)
        formats = {c["name"]: c["id"] for c in api("GET", "/customformat")}
        wanted = ("Spanish (Latino) language", "Spanish (Latino) in title", "Unwanted language")
        check(f"{app} has the language custom formats", all(n in formats for n in wanted), sorted(formats))
        profiles = api("GET", "/qualityprofile")
        blocked = all(
            {i["format"]: i["score"] for i in q["formatItems"]}.get(formats.get(n)) == -10000
            for q in profiles for n in wanted)
        check(f"{app} every profile blocks Latino / other languages (score -10000), upgrades on",
              blocked and all(q["upgradeAllowed"] for q in profiles))
        hd = next(q for q in profiles if q["name"] == "HD-1080p")
        allowed = {m["quality"]["name"] for i in hd["items"] for m in (i.get("items") or [i])
                   if m["allowed"] and i["allowed"]}
        check(f"{app} HD-1080p falls back to 720p and DVD, never SDTV/CAM",
              {"DVD", "WEBDL-720p", "Bluray-1080p"} <= allowed and not allowed & {"SDTV", "CAM", "TELESYNC"},
              sorted(allowed))
        if app == "radarr":
            check("radarr profile language is Any (not Original)",
                  all(q["language"]["name"] == "Any" for q in profiles), [q["language"]["name"] for q in profiles])
        for title, expect in (("Show.S01E01.1080p.WEB-DL.Doblaje.Latino-GRP", True),
                              ("Show.S01E01.1080p.WEB-DL.FRENCH-GRP", True),
                              ("Show.S01E01.1080p.WEB-DL.Castellano-GRP", False),
                              ("Show.S01E01.1080p.WEB-DL.JAPANESE-GRP", False)):
            path = "/parse?" + urllib.parse.urlencode({"title": title.replace("S01E01", "2020") if app == "radarr" else title})
            names = [c["name"] for c in api("GET", path).get("customFormats", [])]
            check(f"{app} {'blocks' if expect else 'accepts'} '{title}'", bool(names) == expect, names)
        web_login(app, prefix, api)


def web_login(app, prefix, api):
    host = api("GET", "/config/host")
    check(f"{app} forms auth user {E['ADMIN_USER']}",
          host.get("authenticationMethod") == "forms" and host.get("username") == E["ADMIN_USER"], host.get("username"))
    check(f"{app} auth not required for local addresses (compose env still wins)",
          host.get("authenticationRequired") == "disabledForLocalAddresses", host.get("authenticationRequired"))
    check(f"{app} web login with ADMIN_PASSWORD", arr_login_ok(prefix, E["ADMIN_USER"], E["ADMIN_PASSWORD"]))
    check(f"{app} web login rejects a wrong password", not arr_login_ok(prefix, E["ADMIN_USER"], "wrong-password"))


def prowlarr():
    print("prowlarr:")
    api = arr_api("PROWLARR", "v1")
    apps = sorted(a["implementation"] for a in api("GET", "/applications"))
    check("prowlarr has exactly 2 applications (Radarr, Sonarr)", apps == ["Radarr", "Sonarr"], apps)
    clients = [c["implementation"] for c in api("GET", "/downloadclient")]
    check("prowlarr has exactly one download client (Deluge)", clients == ["Deluge"], clients)
    web_login("prowlarr", "PROWLARR", api)


def mock_indexer():
    print("mock indexer (Prowlarr -> Radarr/Sonarr sync):")
    url = E.get("MOCK_TORZNAB_URL")
    if not url:
        print("  [SKIP] MOCK_TORZNAB_URL not set: the sidecars cannot reach the job container")
        return
    api = arr_api("PROWLARR", "v1")
    if not any(i["name"] == "Helios Mock" for i in api("GET", "/indexer")):
        schema = [s for s in api("GET", "/indexer/schema") if s["implementation"] == "Torznab"]
        indexer = next((s for s in schema if s.get("name") == "Generic Torznab"), schema[0])
        for f in indexer["fields"]:
            if f["name"] == "baseUrl":
                f["value"] = url
            elif f["name"] == "apiPath":
                f["value"] = "/api"
        indexer.update(name="Helios Mock", enable=True, appProfileId=1, priority=25)
        try:
            api("POST", "/indexer", indexer)  # Prowlarr queries caps + a test search first
        except StepError as e:
            check("prowlarr accepts the mock Torznab indexer", False, e)
            return
    check("prowlarr accepts the mock Torznab indexer", True)
    api("POST", "/command", {"name": "ApplicationIndexerSync"})
    for app, prefix in (("radarr", "RADARR"), ("sonarr", "SONARR")):
        arr, names = arr_api(prefix, "v3"), []
        for _ in range(60):
            names = [i["name"] for i in arr("GET", "/indexer")]
            if any("Helios Mock" in n for n in names):
                break
            time.sleep(2)
        check(f"prowlarr synced the mock indexer to {app}", any("Helios Mock" in n for n in names), names)


def jellyfin():
    print("jellyfin:")
    base = E["JELLYFIN_URL"].rstrip("/")
    check("jellyfin startup wizard completed", call("GET", base + "/System/Info/Public").get("StartupWizardCompleted") is True)
    auth = call("POST", base + "/Users/AuthenticateByName", {"Username": E["ADMIN_USER"], "Pw": E["ADMIN_PASSWORD"]},
                {"Authorization": JF_CLIENT})
    check("jellyfin admin login", bool(auth.get("AccessToken")) and auth["User"]["Policy"]["IsAdministrator"])
    headers = {"Authorization": f'{JF_CLIENT}, Token="{auth["AccessToken"]}"'}
    folders = sorted((f["Name"], f.get("CollectionType")) for f in call("GET", base + "/Library/VirtualFolders", headers=headers))
    check("jellyfin has exactly 2 libraries (Movies, Shows)", folders == [("Movies", "movies"), ("Shows", "tvshows")], folders)


def seerr():
    print("seerr:")
    base, opener = E["SEERR_URL"].rstrip("/") + "/api/v1", session()
    check("seerr is initialized", call("GET", base + "/settings/public").get("initialized") is True)
    call("POST", base + "/auth/jellyfin", {"username": E["ADMIN_USER"], "password": E["ADMIN_PASSWORD"]}, opener=opener)
    me = call("GET", base + "/auth/me", opener=opener)
    check("seerr login as the Jellyfin admin", me.get("id") == 1, me.get("id"))
    libraries = call("GET", base + "/settings/jellyfin/library", opener=opener)
    enabled = sorted(lib["name"] for lib in libraries if lib.get("enabled"))
    check("seerr has Movies and Shows enabled", enabled == ["Movies", "Shows"], enabled)
    for app in ("radarr", "sonarr"):
        servers = call("GET", f"{base}/settings/{app}", opener=opener)
        check(f"seerr has exactly 1 {app} server (default)", len(servers) == 1 and servers[0]["isDefault"],
              [(s["name"], s["hostname"]) for s in servers])


def deluge():
    print("deluge:")
    url = E["DELUGE_URL"].rstrip("/") + "/json"

    def rpc(opener, method, *params):
        return call("POST", url, {"method": method, "params": list(params), "id": 1}, opener=opener)["result"]

    opener = session()
    check("deluge login with DELUGE_PASSWORD", rpc(opener, "auth.login", E["DELUGE_PASSWORD"]) is True)
    check("deluge default password 'deluge' rejected", rpc(session(), "auth.login", "deluge") is False)
    check("deluge web UI connected to the daemon", rpc(opener, "web.connected") is True)
    config = rpc(opener, "core.get_config")
    for key in ("upnp", "natpmp", "lsd", "random_port"):
        check(f"deluge {key} is off", config.get(key) is False, config.get(key))
    check(f"deluge download_location = {E['DOWNLOADS_ROOT']}", config.get("download_location") == E["DOWNLOADS_ROOT"],
          config.get("download_location"))
    check("deluge stops seeding at ratio 1.0, pauses (not removes)",
          config.get("stop_seed_at_ratio") is True and config.get("stop_seed_ratio") == 1.0
          and config.get("remove_seed_at_ratio") is False,
          {k: config.get(k) for k in ("stop_seed_at_ratio", "stop_seed_ratio", "remove_seed_at_ratio")})
    check("deluge Label plugin enabled", "Label" in rpc(opener, "core.get_enabled_plugins"))
    labels = rpc(opener, "label.get_labels")
    check("deluge labels radarr and tv-sonarr exist (created by the *arr connection tests)",
          {"radarr", "tv-sonarr"} <= set(labels), labels)


def main():
    for step in (deluge, arrs, prowlarr, mock_indexer, jellyfin, seerr):
        try:
            step()
        except StepError as e:
            check(f"{step.__name__}: API call", False, e)
    if FAILURES:
        print(f"\nE2E FAILED: {len(FAILURES)} check(s): " + "; ".join(FAILURES))
        return 1
    print("\nE2E PASSED: all checks green")
    return 0


if __name__ == "__main__":
    sys.exit(main())

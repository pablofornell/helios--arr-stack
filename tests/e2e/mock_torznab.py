"""Mock Torznab indexer for the e2e test (stands in for a real, paid indexer).

Serves /api?t=caps and /api?t=search|movie|tvsearch with one fake result: a movie,
or an episode when the search asks for TV categories (5xxx) or t=tvsearch, because
Sonarr's indexer test requires a result in its own categories.
Standard library only.

    python3 mock_torznab.py [port]     # default 9117
"""

import http.server
import sys
import urllib.parse
from email.utils import formatdate

CAPS = """<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <server title="Helios mock indexer"/>
  <limits default="100" max="100"/>
  <searching>
    <search available="yes" supportedParams="q"/>
    <tv-search available="yes" supportedParams="q,season,ep"/>
    <movie-search available="yes" supportedParams="q,imdbid"/>
  </searching>
  <categories>
    <category id="2000" name="Movies"><subcat id="2040" name="Movies/HD"/></category>
    <category id="5000" name="TV"><subcat id="5040" name="TV/HD"/></category>
  </categories>
</caps>
"""

INFOHASH = "0123456789abcdef0123456789abcdef01234567"


def results(host, tv):
    title = "Big.Buck.Bunny.S01E01.1080p.WEB.h264-HELIOS" if tv else "Big.Buck.Bunny.2008.1080p.BluRay.x264-HELIOS"
    cat, subcat = ("5000", "5040") if tv else ("2000", "2040")
    link = f"http://{host}/download/{cat}.torrent"
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>Helios mock indexer</title>
    <item>
      <title>{title}</title>
      <guid>helios-mock-{cat}</guid>
      <link>{link}</link>
      <comments>http://{host}/details/1</comments>
      <pubDate>{formatdate(usegmt=True)}</pubDate>
      <size>1468006400</size>
      <category>{cat}</category>
      <category>{subcat}</category>
      <enclosure url="{link}" length="1468006400" type="application/x-bittorrent"/>
      <torznab:attr name="category" value="{cat}"/>
      <torznab:attr name="category" value="{subcat}"/>
      <torznab:attr name="seeders" value="42"/>
      <torznab:attr name="peers" value="50"/>
      <torznab:attr name="infohash" value="{INFOHASH}"/>
      <torznab:attr name="downloadvolumefactor" value="0"/>
      <torznab:attr name="uploadvolumefactor" value="1"/>
    </item>
  </channel>
</rss>
"""


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query)
        kind = query.get("t", [""])[0]
        tv = kind == "tvsearch" or query.get("cat", [""])[0].startswith("5")
        if url.path.rstrip("/").endswith("/api") and kind == "caps":
            self.reply(CAPS)
        elif url.path.rstrip("/").endswith("/api") and kind in ("search", "movie", "tvsearch"):
            self.reply(results(self.headers.get("Host", "localhost"), tv))
        else:
            self.reply('<?xml version="1.0" encoding="UTF-8"?><error code="202" description="No such function"/>')

    def reply(self, body):
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/xml; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        print("mock-torznab:", fmt % args, flush=True)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9117
    http.server.ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()

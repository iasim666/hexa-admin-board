#!/usr/bin/env python3
"""
Hexa Admin Board — backend server.

Serves the dashboard (index.html), the tracking script (track.js at /h.js),
and a small JSON API. Events sent by your website are stored in SQLite
(hexa.db, created next to this file). No external dependencies.

Run:
    python3 server.py                 # http://localhost:5173
    PORT=8080 python3 server.py       # custom port

Deploy this file + index.html + track.js to any VPS / Render / Railway / Fly,
then copy the "Connect your code" snippet from the dashboard — it will point
at your deployed domain automatically.
"""
import json
import os
import re
import secrets
import sqlite3
import urllib.error
import urllib.request
import time
import uuid
from collections import Counter
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs, urlencode

BASE = Path(__file__).resolve().parent
DB_PATH = BASE / "hexa.db"
PORT = int(os.environ.get("PORT", "5173"))
MAX_BODY = 1_000_000

MD_BASE = "https://api.mangadex.org"
MD_UA = "HexaAdminBoard/1.0 (https://hexa-admin-board.vercel.app)"
MD_CACHE = {}


def md_get(path, params=None, timeout=15):
    url = MD_BASE + path
    if params:
        url += ("&" if "?" in url else "?") + urlencode(params, doseq=True)
    req = urllib.request.Request(url, headers={"User-Agent": MD_UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode("utf-8", "replace"))
        except Exception:
            body = {"error": "MangaDex HTTP " + str(e.code)}
        return e.code, body
    except Exception as e:
        return 502, {"error": "MangaDex unreachable", "detail": str(e)[:300]}


def md_title(attrs):
    t = (attrs or {}).get("title") or {}
    return t.get("en") or t.get("ja") or t.get("ja-ro") or next(iter(t.values()), "Untitled")


def md_tags(attrs):
    out = []
    for t in (attrs or {}).get("tags") or []:
        name = None
        if isinstance(t, dict):
            name = (t.get("attributes") or {}).get("name")
            if isinstance(name, dict):
                name = next((v for v in name.values() if isinstance(v, str)), None)
            if not name:
                for v in t.values():
                    if isinstance(v, str):
                        name = v
                        break
        if name:
            out.append(name)
    return out


def md_cover_url(cover_id, file_name):
    return "https://s.mangadex.org/covers/" + cover_id + "/" + file_name + ".256.jpg"


def md_normalize(item, cover_url=""):
    a = item.get("attributes") or {}
    desc = a.get("description") or {}
    text = desc.get("en") or desc.get("ja") or desc.get("ja-ro") or next(iter(desc.values()), "")
    return {
        "id": item.get("id"),
        "title": md_title(a),
        "description": re.sub(r"\s+", " ", str(text or "")).strip()[:800],
        "status": a.get("status"),
        "contentRating": a.get("contentRating"),
        "year": a.get("year"),
        "tags": md_tags(a),
        "cover": cover_url,
    }


def md_search(q, limit, offset):
    key = ("search", q.lower(), limit, offset)
    hit = MD_CACHE.get(key)
    if hit and hit[0] > time.time():
        return hit[1], 200
    status, body = md_get("/manga", {
        "title": q, "limit": limit, "offset": offset,
        "includes[]": ["cover_art", "artist", "author"],
    })
    if status != 200:
        return {"error": body.get("error") or ("MangaDex HTTP " + str(status))}, status
    items = body.get("data") or []
    ids = [i.get("id") for i in items if i.get("id")][:100]
    covers = {}
    if ids:
        cstatus, cbody = md_get("/cover", {"manga[]": ids})
        if cstatus == 200:
            for cov in cbody.get("data") or []:
                mid = next((r.get("id") for r in (cov.get("relationships") or []) if r.get("type") == "manga"), None)
                fname = (cov.get("attributes") or {}).get("fileName")
                if mid and fname:
                    covers[mid] = md_cover_url(cov.get("id"), fname)
    out = {
        "results": [md_normalize(i, covers.get(i.get("id"), "")) for i in items],
        "limit": limit,
        "offset": offset,
        "source": "MangaDex public API",
    }
    MD_CACHE[key] = (time.time() + 300, out)
    return out, 200


def md_manga(manga_id):
    status, body = md_get("/manga/" + manga_id, {"includes[]": ["cover_art", "artist", "author"]})
    if status != 200:
        return {"error": body.get("error") or ("MangaDex HTTP " + str(status))}, status
    item = body.get("data") or {}
    cover = ""
    cover_rel = next((r for r in (item.get("relationships") or []) if r.get("type") == "cover_art"), None)
    if cover_rel:
        cstatus, cbody = md_get("/cover/" + cover_rel.get("id"))
        if cstatus == 200:
            fname = (cbody.get("data") or {}).get("attributes", {}).get("fileName")
            if fname:
                cover = md_cover_url(cover_rel.get("id"), fname)
    return {"manga": md_normalize(item, cover)}, 200



# ---------------------------------------------------------------- db
def connect():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with connect() as c:
        c.executescript(
            """
            CREATE TABLE IF NOT EXISTS projects (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                url         TEXT DEFAULT '',
                platform    TEXT DEFAULT 'HTML',
                track_id    TEXT NOT NULL UNIQUE,
                created_at  INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS events (
                id                INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id        TEXT NOT NULL,
                type              TEXT NOT NULL,
                page_url          TEXT DEFAULT '',
                page_path         TEXT DEFAULT '/',
                page_title        TEXT DEFAULT '',
                referrer          TEXT DEFAULT '',
                visitor_id        TEXT DEFAULT '',
                session_id        TEXT DEFAULT '',
                browser           TEXT DEFAULT '',
                os                TEXT DEFAULT '',
                device            TEXT DEFAULT '',
                language          TEXT DEFAULT '',
                timezone          TEXT DEFAULT '',
                duration_sec      REAL DEFAULT 0,
                scroll_pct        INTEGER DEFAULT 0,
                section           TEXT DEFAULT '',
                click_target      TEXT DEFAULT '',
                error_message     TEXT DEFAULT '',
                error_stack       TEXT DEFAULT '',
                feedback_rating   INTEGER DEFAULT 0,
                feedback_message  TEXT DEFAULT '',
                feedback_email    TEXT DEFAULT '',
                feedback_name     TEXT DEFAULT '',
                feedback_resolved INTEGER DEFAULT 0,
                test              INTEGER DEFAULT 0,
                utm_source        TEXT DEFAULT '',
                utm_medium        TEXT DEFAULT '',
                utm_campaign      TEXT DEFAULT '',
                data              TEXT DEFAULT '{}',
                created_at        INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_project_time
                ON events(project_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_events_project_type
                ON events(project_id, type);
            CREATE TABLE IF NOT EXISTS error_resolutions (
                project_id TEXT NOT NULL,
                message    TEXT NOT NULL,
                page_path  TEXT NOT NULL,
                resolved_at INTEGER NOT NULL,
                PRIMARY KEY (project_id, message, page_path)
            );
            """
        )


def new_track_id():
    return "hx_" + secrets.token_hex(6)


def parse_ua(ua):
    ua = ua or ""
    low = ua.lower()
    if "edg/" in low:
        browser = "Microsoft Edge"
    elif "opr/" in low or "opera" in low:
        browser = "Opera"
    elif "chrome/" in low:
        browser = "Chrome"
    elif "firefox/" in low:
        browser = "Firefox"
    elif "safari/" in low:
        browser = "Safari"
    else:
        browser = "Other"
    if "windows" in low:
        os_name = "Windows"
    elif "iphone" in low or "ipad" in low or "ipod" in low:
        os_name = "iOS"
    elif "android" in low:
        os_name = "Android"
    elif "mac os" in low or "macintosh" in low:
        os_name = "macOS"
    elif "linux" in low:
        os_name = "Linux"
    else:
        os_name = "Other"
    if "ipad" in low or "tablet" in low:
        device = "Tablet"
    elif "mobile" in low or "iphone" in low or "android" in low:
        device = "Mobile"
    else:
        device = "Desktop"
    return browser, os_name, device


def range_cutoff(rng):
    now = int(time.time())
    if rng == "24h":
        return now - 24 * 3600
    if rng == "30d":
        return now - 30 * 86400
    return now - 7 * 86400  # default 7d


def bucket_series(conn, project_id, rng, since):
    """Return [{label, visits, unique}] for the chart."""
    now = datetime.now()
    buckets = []  # (start_ts, end_ts, label)
    if rng == "24h":
        start = (now - timedelta(hours=23)).replace(minute=0, second=0, microsecond=0)
        for i in range(24):
            s = start + timedelta(hours=i)
            buckets.append(
                (int(s.timestamp()), int((s + timedelta(hours=1)).timestamp()),
                 s.strftime("%H:00"))
            )
    else:
        days = 30 if rng == "30d" else 7
        start_day = (now - timedelta(days=days - 1)).date()
        for i in range(days):
            d = start_day + timedelta(days=i)
            s = datetime(d.year, d.month, d.day)
            buckets.append(
                (int(s.timestamp()), int((s + timedelta(days=1)).timestamp()),
                 d.strftime("%d %b") if days == 30 else d.strftime("%a %d"))
            )
    series = []
    for (s_ts, e_ts, label) in buckets:
        row = conn.execute(
            """SELECT COUNT(*) AS visits,
                      COUNT(DISTINCT NULLIF(visitor_id,'')) AS uniq
               FROM events
               WHERE project_id=? AND type='pageview' AND test=0
                 AND created_at>=? AND created_at<?""",
            (project_id, s_ts, e_ts),
        ).fetchone()
        series.append({"label": label, "visits": row["visits"], "unique": row["uniq"]})
    return series


# ---------------------------------------------------------------- http handler
class Handler(BaseHTTPRequestHandler):
    server_version = "Hexa/1.0"

    # ---- helpers ----
    def log_message(self, fmt, *args):  # keep console readable
        print("%s - %s" % (self.address_string(), fmt % args))

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_file(self, path, content_type, cache="no-cache"):
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            return self.send_json({"error": "file not found"}, 404)
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", cache)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > MAX_BODY:
            raise ValueError("body too large")
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8", "ignore") or "{}")
        except Exception:
            return {}

    # ---- routing ----
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path, qs = parsed.path, parse_qs(parsed.query)
        if path == "/api/health":
            return self.send_json({"ok": True, "time": int(time.time())})
        if path == "/api/projects":
            return self.api_list_projects()
        if path == "/api/mangadex/search":
            return self.api_mangadex_search(qs)
        mm = re.match(r"^/api/mangadex/manga/([^/]+)$", path)
        if mm:
            return self.api_mangadex_manga(mm.group(1))
        m = re.match(r"^/api/projects/([^/]+)/(stats|visitors|engagement|errors|feedback|activity)$", path)
        if m:
            pid, what = m.groups()
            rng = (qs.get("range") or ["7d"])[0]
            return getattr(self, "api_" + what)(pid, rng, qs)
        if path in ("/", "/index.html"):
            return self.send_file(BASE / "index.html", "text/html; charset=utf-8")
        if path in ("/h.js", "/track.js"):
            return self.send_file(BASE / "track.js", "application/javascript; charset=utf-8",
                                  cache="public, max-age=300")
        return self.send_json({"error": "not found"}, 404)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            body = self.read_json()
        except ValueError:
            return self.send_json({"error": "request too large"}, 413)
        if path == "/api/track":
            return self.api_track(body)
        if path == "/api/projects":
            return self.api_create_project(body)
        if path == "/api/projects/rotate":
            return self.api_rotate_track(body)
        if path == "/api/feedback/resolve":
            return self.api_feedback_resolve(body)
        if path == "/api/errors/resolve":
            return self.api_error_resolve(body)
        return self.send_json({"error": "not found"}, 404)

    def do_DELETE(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        m = re.match(r"^/api/projects/([^/]+)$", parsed.path)
        if m:
            pid = m.group(1)
            with connect() as c:
                c.execute("DELETE FROM events WHERE project_id=?", (pid,))
                c.execute("DELETE FROM error_resolutions WHERE project_id=?", (pid,))
                c.execute("DELETE FROM projects WHERE id=?", (pid,))
            return self.send_json({"ok": True})
        return self.send_json({"error": "not found"}, 404)

    # ---- API: projects ----
    def project_row(self, conn, row):
        counts = conn.execute(
            """SELECT
                 SUM(CASE WHEN test=0 THEN 1 ELSE 0 END) AS real_count,
                 SUM(CASE WHEN test=1 THEN 1 ELSE 0 END) AS test_count,
                 MAX(created_at) AS last_at
               FROM events WHERE project_id=?""",
            (row["id"],),
        ).fetchone()
        return {
            "id": row["id"], "name": row["name"], "url": row["url"],
            "platform": row["platform"], "trackId": row["track_id"],
            "created_at": row["created_at"],
            "events_total": counts["real_count"] or 0,
            "test_events_total": counts["test_count"] or 0,
            "last_event_at": counts["last_at"],
        }

    def api_list_projects(self):
        with connect() as c:
            rows = c.execute("SELECT * FROM projects ORDER BY created_at DESC").fetchall()
            return self.send_json({"projects": [self.project_row(c, r) for r in rows]})

    def api_create_project(self, body):
        name = str(body.get("name") or "").strip()
        if not name:
            return self.send_json({"error": "name is required"}, 400)
        pid = uuid.uuid4().hex[:16]
        track_id = new_track_id()
        now = int(time.time())
        url = str(body.get("url") or "").strip()
        platform = str(body.get("platform") or "HTML").strip() or "HTML"
        with connect() as c:
            c.execute(
                "INSERT INTO projects (id,name,url,platform,track_id,created_at) VALUES (?,?,?,?,?,?)",
                (pid, name, url, platform, track_id, now),
            )
            row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
            return self.send_json({"project": self.project_row(c, row)}, 201)

    def api_rotate_track(self, body):
        pid = str(body.get("projectId") or "")
        track_id = new_track_id()
        with connect() as c:
            cur = c.execute("UPDATE projects SET track_id=? WHERE id=?", (track_id, pid))
            if cur.rowcount == 0:
                return self.send_json({"error": "project not found"}, 404)
            row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
            return self.send_json({"project": self.project_row(c, row)})

    def get_project(self, conn, pid):
        return conn.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()

    # ---- API: tracking ingestion (called from your website) ----
    def api_track(self, body):
        track_id = str(body.get("trackId") or body.get("track_id") or "")
        if not track_id:
            return self.send_json({"error": "trackId is required"}, 400)
        etype = str(body.get("type") or "pageview")[:40]
        if etype in ("feedback", "feedback_submit"):
            etype = "feedback"
        page_url = str(body.get("url") or "")[:1000]
        page_path = str(body.get("path") or "")[:500]
        if not page_path and page_url:
            try:
                page_path = urlparse(page_url).path or "/"
            except Exception:
                page_path = "/"
        if not page_path:
            page_path = "/"
        ua = str(body.get("userAgent") or self.headers.get("User-Agent") or "")[:600]
        browser, os_name, device = parse_ua(ua)
        if body.get("device") in ("Desktop", "Mobile", "Tablet"):
            device = body["device"]
        err = body.get("error") or {}
        fb = body.get("feedback") or {}
        target = body.get("target") or {}
        utm = body.get("utm") or {}
        screen = body.get("screen") or {}

        def num(v, default=0):
            try:
                return float(v)
            except Exception:
                return default

        with connect() as c:
            proj = c.execute(
                "SELECT id FROM projects WHERE track_id=?", (track_id,)
            ).fetchone()
            if not proj:
                return self.send_json({"error": "unknown trackId"}, 401)
            cur = c.execute(
                """INSERT INTO events (
                     project_id,type,page_url,page_path,page_title,referrer,
                     visitor_id,session_id,browser,os,device,language,timezone,
                     duration_sec,scroll_pct,section,click_target,
                     error_message,error_stack,
                     feedback_rating,feedback_message,feedback_email,feedback_name,
                     test,utm_source,utm_medium,utm_campaign,data,created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    proj["id"], etype, page_url, page_path,
                    str(body.get("title") or "")[:300],
                    str(body.get("referrer") or "")[:1000],
                    str(body.get("visitorId") or "")[:80],
                    str(body.get("sessionId") or "")[:80],
                    browser, os_name, device,
                    str(body.get("language") or "")[:40],
                    str(body.get("timezone") or "")[:60],
                    num(body.get("durationSec")),
                    int(num(body.get("scrollPct"))),
                    str(body.get("section") or "")[:200],
                    str(target.get("text") or body.get("clickTarget") or "")[:200],
                    str(err.get("message") or body.get("errorMessage") or "")[:600],
                    str(err.get("stack") or "")[:2000],
                    int(num(fb.get("rating"))) if fb else 0,
                    str(fb.get("message") or body.get("feedbackMessage") or "")[:2000],
                    str(fb.get("email") or "")[:200],
                    str(fb.get("name") or "")[:120],
                    1 if body.get("test") else 0,
                    str(utm.get("source") or "")[:120],
                    str(utm.get("medium") or "")[:120],
                    str(utm.get("campaign") or "")[:120],
                    json.dumps(body)[:8000],
                    int(time.time()),
                ),
            )
            return self.send_json({"ok": True, "id": cur.lastrowid}, 201)

    # ---- API: dashboard data ----
    def api_stats(self, pid, rng, qs):
        since = range_cutoff(rng)
        with connect() as c:
            proj = self.get_project(c, pid)
            if not proj:
                return self.send_json({"error": "project not found"}, 404)
            row = c.execute(
                """SELECT
                     COUNT(*) AS pageviews,
                     COUNT(DISTINCT NULLIF(visitor_id,'')) AS visitors
                   FROM events
                   WHERE project_id=? AND type='pageview' AND test=0 AND created_at>=?""",
                (pid, since),
            ).fetchone()
            # Duration / scroll are reported on page-exit ('engagement') events,
            # not on the pageview itself.
            dur_row = c.execute(
                """SELECT
                     AVG(CASE WHEN duration_sec>0 THEN duration_sec END) AS avg_dur,
                     AVG(scroll_pct) AS avg_scroll
                   FROM events
                   WHERE project_id=? AND type='engagement' AND test=0 AND created_at>=?""",
                (pid, since),
            ).fetchone()
            # bounce: sessions (in range) with exactly one pageview
            bounce_row = c.execute(
                """SELECT
                     SUM(CASE WHEN pages=1 THEN 1 ELSE 0 END) AS bounced,
                     COUNT(*) AS sessions
                   FROM (SELECT session_id, COUNT(*) AS pages
                         FROM events
                         WHERE project_id=? AND type='pageview' AND test=0
                           AND session_id<>'' AND created_at>=?
                         GROUP BY session_id)""",
                (pid, since),
            ).fetchone()
            sessions = bounce_row["sessions"] or 0
            bounce = round(bounce_row["bounced"] / sessions * 100, 1) if sessions else 0

            def count_where(where, params):
                r = c.execute(
                    "SELECT COUNT(*) AS n FROM events WHERE project_id=? AND test=0 AND created_at>=? " + where,
                    (pid, since, *params),
                ).fetchone()
                return r["n"]

            def group_by(col, where, limit=8):
                rows = c.execute(
                    f"""SELECT {col} AS k, COUNT(*) AS n FROM events
                        WHERE project_id=? AND test=0 AND created_at>=? {where}
                        GROUP BY {col} ORDER BY n DESC LIMIT ?""",
                    (pid, since, limit),
                ).fetchall()
                return [{"key": r["k"] or "(not set)", "count": r["n"]} for r in rows]

            return self.send_json({
                "project": self.project_row(c, proj),
                "range": rng,
                "pageviews": row["pageviews"] or 0,
                "unique_visitors": row["visitors"] or 0,
                "avg_duration_sec": round(dur_row["avg_dur"] or 0, 1),
                "avg_scroll_pct": round(dur_row["avg_scroll"] or 0),
                "bounce_rate": bounce,
                "sessions": sessions,
                "clicks": count_where("AND type='click'", ()),
                "errors": count_where("AND type IN ('error','api_error') AND lower(coalesce(error_message,'')) NOT LIKE '%signal is aborted%' AND lower(coalesce(error_message,'')) NOT LIKE '%aborterror%'", ()),
                "feedback": count_where("AND type='feedback'", ()),
                "series": bucket_series(c, pid, rng, since),
                "top_pages": group_by("page_path", "AND type='pageview'"),
                "referrers": group_by("referrer", "AND type='pageview' AND referrer<>''"),
                "devices": group_by("device", "AND type='pageview'"),
                "browsers": group_by("browser", "AND type='pageview'"),
            })

    def api_visitors(self, pid, rng, qs):
        since = range_cutoff(rng)
        with connect() as c:
            if not self.get_project(c, pid):
                return self.send_json({"error": "project not found"}, 404)
            views = c.execute(
                """SELECT * FROM events
                   WHERE project_id=? AND type='pageview' AND test=0 AND created_at>=?
                   ORDER BY created_at DESC LIMIT 2000""",
                (pid, since),
            ).fetchall()
            durations = {}
            for r in c.execute(
                """SELECT session_id, SUM(duration_sec) AS total FROM events
                   WHERE project_id=? AND type='engagement' AND test=0 AND created_at>=?
                   GROUP BY session_id""",
                (pid, since),
            ).fetchall():
                durations[r["session_id"]] = r["total"] or 0

            sessions = {}
            order = []
            for r in views:
                sid = r["session_id"] or ("visitor:" + (r["visitor_id"] or str(r["id"])))
                if sid not in sessions:
                    sessions[sid] = {
                        "session_id": sid,
                        "visitor_id": r["visitor_id"],
                        "started_at": r["created_at"],
                        "last_at": r["created_at"],
                        "pages": 0,
                        "paths": [],
                        "device": r["device"], "browser": r["browser"], "os": r["os"],
                        "language": r["language"], "timezone": r["timezone"],
                        "referrer": r["referrer"],
                        "last_page": r["page_path"],
                        "duration_sec": 0,
                    }
                    order.append(sid)
                s = sessions[sid]
                s["pages"] += 1
                if r["page_path"] not in s["paths"]:
                    s["paths"].append(r["page_path"])
                s["started_at"] = min(s["started_at"], r["created_at"])
                s["last_at"] = max(s["last_at"], r["created_at"])
            out = []
            for sid in order:
                s = sessions[sid]
                s["duration_sec"] = round(durations.get(sid, 0))
                s["paths"] = s["paths"][:8]
                out.append(s)
            return self.send_json({"visitors": out})

    def api_engagement(self, pid, rng, qs):
        since = range_cutoff(rng)
        with connect() as c:
            if not self.get_project(c, pid):
                return self.send_json({"error": "project not found"}, 404)

            def grouped(where, col, limit=15):
                rows = c.execute(
                    f"""SELECT {col} AS k, COUNT(*) AS n FROM events
                        WHERE project_id=? AND test=0 AND created_at>=? {where}
                        GROUP BY {col} ORDER BY n DESC LIMIT ?""",
                    (pid, since, limit),
                ).fetchall()
                return [{"key": r["k"] or "(not set)", "count": r["n"]} for r in rows]

            pages = c.execute(
                """SELECT page_path,
                          COUNT(*) AS visits,
                          AVG(CASE WHEN duration_sec>0 THEN duration_sec END) AS avg_dur,
                          AVG(scroll_pct) AS avg_scroll
                   FROM events
                   WHERE project_id=? AND type='engagement' AND test=0 AND created_at>=?
                   GROUP BY page_path ORDER BY visits DESC LIMIT 15""",
                (pid, since),
            ).fetchall()
            return self.send_json({
                "clicks_by_target": grouped("AND type='click'", "click_target"),
                "clicks_by_section": grouped("AND type='click' AND section<>''", "section"),
                "section_views": grouped("AND type='section'", "section"),
                "pages": [
                    {"path": r["page_path"], "visits": r["visits"],
                     "avg_duration_sec": round(r["avg_dur"] or 0, 1),
                     "avg_scroll_pct": round(r["avg_scroll"] or 0)}
                    for r in pages
                ],
                "devices": grouped("AND type='pageview'", "device"),
                "browsers": grouped("AND type='pageview'", "browser"),
                "referrers": grouped("AND type='pageview' AND referrer<>''", "referrer"),
            })

    def api_errors(self, pid, rng, qs):
        with connect() as c:
            if not self.get_project(c, pid):
                return self.send_json({"error": "project not found"}, 404)
            resolutions = {}
            for r in c.execute(
                "SELECT message,page_path,resolved_at FROM error_resolutions WHERE project_id=?",
                (pid,),
            ).fetchall():
                resolutions[(r["message"], r["page_path"])] = r["resolved_at"]
            rows = c.execute(
                """SELECT * FROM events
                   WHERE project_id=? AND type IN ('error','api_error') AND test=0
                     AND lower(coalesce(error_message,'')) NOT LIKE '%signal is aborted%'
                     AND lower(coalesce(error_message,'')) NOT LIKE '%aborterror%'
                   ORDER BY created_at DESC LIMIT 1000""",
                (pid,),
            ).fetchall()
            groups = {}
            for r in rows:
                key = (r["error_message"] or "(no message)", r["page_path"])
                g = groups.get(key)
                if not g:
                    g = {"message": key[0], "page": key[1], "count": 0,
                         "first_at": r["created_at"], "last_at": r["created_at"],
                         "browser": r["browser"], "os": r["os"], "device": r["device"],
                         "stack": r["error_stack"], "type": r["type"]}
                    groups[key] = g
                g["count"] += 1
                g["first_at"] = min(g["first_at"], r["created_at"])
                g["last_at"] = max(g["last_at"], r["created_at"])
            open_list, resolved_list = [], []
            for key, g in groups.items():
                res_at = resolutions.get(key)
                if res_at and res_at >= g["last_at"]:
                    resolved_list.append(g)
                else:
                    open_list.append(g)
            open_list.sort(key=lambda x: -x["count"])
            resolved_list.sort(key=lambda x: -x["last_at"])
            return self.send_json({"errors": open_list, "resolved": resolved_list})

    def api_error_resolve(self, body):
        pid = str(body.get("projectId") or "")
        message = str(body.get("message") or "")
        page = str(body.get("page") or "")
        resolved = bool(body.get("resolved", True))
        with connect() as c:
            if resolved:
                c.execute(
                    """INSERT OR REPLACE INTO error_resolutions
                       (project_id,message,page_path,resolved_at) VALUES (?,?,?,?)""",
                    (pid, message, page, int(time.time())),
                )
            else:
                c.execute(
                    "DELETE FROM error_resolutions WHERE project_id=? AND message=? AND page_path=?",
                    (pid, message, page),
                )
            return self.send_json({"ok": True})

    def api_feedback(self, pid, rng, qs):
        with connect() as c:
            if not self.get_project(c, pid):
                return self.send_json({"error": "project not found"}, 404)
            rows = c.execute(
                """SELECT * FROM events
                   WHERE project_id=? AND type='feedback' AND test=0
                   ORDER BY created_at DESC LIMIT 300""",
                (pid,),
            ).fetchall()
            return self.send_json({
                "feedback": [
                    {"id": r["id"], "name": r["feedback_name"], "email": r["feedback_email"],
                     "rating": r["feedback_rating"], "message": r["feedback_message"],
                     "page": r["page_path"], "resolved": bool(r["feedback_resolved"]),
                     "created_at": r["created_at"]}
                    for r in rows
                ]
            })

    def api_feedback_resolve(self, body):
        fid = body.get("id")
        resolved = 1 if body.get("resolved", True) else 0
        with connect() as c:
            c.execute("UPDATE events SET feedback_resolved=? WHERE id=? AND type='feedback'",
                      (resolved, fid))
            return self.send_json({"ok": True})

    def api_activity(self, pid, rng, qs):
        try:
            limit = min(200, max(1, int((qs.get("limit") or ["80"])[0])))
        except Exception:
            limit = 80
        with connect() as c:
            if not self.get_project(c, pid):
                return self.send_json({"error": "project not found"}, 404)
            rows = c.execute(
                "SELECT * FROM events WHERE project_id=? ORDER BY created_at DESC, id DESC LIMIT ?",
                (pid, limit),
            ).fetchall()
            out = []
            for r in rows:
                detail = ""
                if r["type"] == "click":
                    detail = r["click_target"] or r["section"]
                elif r["type"] in ("error", "api_error"):
                    detail = r["error_message"]
                elif r["type"] == "feedback":
                    detail = r["feedback_message"]
                elif r["type"] == "engagement":
                    detail = f"{round(r['duration_sec'])}s on page · scrolled {r['scroll_pct']}%"
                elif r["type"] == "section":
                    detail = r["section"]
                out.append({
                    "id": r["id"], "type": r["type"], "page": r["page_path"],
                    "detail": detail, "test": bool(r["test"]),
                    "device": r["device"], "browser": r["browser"],
                    "created_at": r["created_at"],
                })
            return self.send_json({"activity": out})


    def api_mangadex_search(self, qs):
        q = (qs.get("q") or [""])[0].strip()
        try:
            limit = min(24, max(1, int((qs.get("limit") or ["12"])[0])))
        except ValueError:
            limit = 12
        try:
            offset = max(0, int((qs.get("offset") or ["0"])[0]))
        except ValueError:
            offset = 0
        if len(q) < 2:
            return self.send_json({"error": "q must be at least 2 characters"}, 400)
        body, status = md_search(q, limit, offset)
        return self.send_json(body, status)

    def api_mangadex_manga(self, manga_id):
        body, status = md_manga(manga_id)
        return self.send_json(body, status)


def main():

    init_db()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("=" * 60)
    print("  Hexa Admin Board")
    print(f"  Dashboard : http://localhost:{PORT}")
    print(f"  Tracking  : http://localhost:{PORT}/h.js")
    print(f"  Database  : {DB_PATH}")
    print("  Create a project in the dashboard, copy the snippet,")
    print("  paste it into your website, and data will appear here.")
    print("=" * 60)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()

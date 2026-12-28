import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';

const sql = neon(process.env.DATABASE_URL);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
     platform TEXT NOT NULL DEFAULT 'HTML', track_id TEXT NOT NULL UNIQUE,
     created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS events (
     id BIGSERIAL PRIMARY KEY, project_id TEXT NOT NULL, type TEXT NOT NULL,
     page_url TEXT NOT NULL DEFAULT '', page_path TEXT NOT NULL DEFAULT '/',
     page_title TEXT NOT NULL DEFAULT '', referrer TEXT NOT NULL DEFAULT '',
     visitor_id TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL DEFAULT '',
     browser TEXT NOT NULL DEFAULT '', os TEXT NOT NULL DEFAULT '',
     device TEXT NOT NULL DEFAULT '', language TEXT NOT NULL DEFAULT '',
     timezone TEXT NOT NULL DEFAULT '', duration_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
     scroll_pct INTEGER NOT NULL DEFAULT 0, section TEXT NOT NULL DEFAULT '',
     click_target TEXT NOT NULL DEFAULT '', error_message TEXT NOT NULL DEFAULT '',
     error_stack TEXT NOT NULL DEFAULT '', feedback_rating INTEGER NOT NULL DEFAULT 0,
     feedback_message TEXT NOT NULL DEFAULT '', feedback_email TEXT NOT NULL DEFAULT '',
     feedback_name TEXT NOT NULL DEFAULT '', feedback_resolved INTEGER NOT NULL DEFAULT 0,
     test INTEGER NOT NULL DEFAULT 0, utm_source TEXT NOT NULL DEFAULT '',
     utm_medium TEXT NOT NULL DEFAULT '', utm_campaign TEXT NOT NULL DEFAULT '',
     data TEXT NOT NULL DEFAULT '{}', created_at BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_events_project_time ON events(project_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_events_project_type ON events(project_id, type)`,
  `CREATE TABLE IF NOT EXISTS error_resolutions (
     project_id TEXT NOT NULL, message TEXT NOT NULL, page_path TEXT NOT NULL,
     resolved_at BIGINT NOT NULL, PRIMARY KEY (project_id, message, page_path))`
];

let schemaPromise = null;
function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      for (const stmt of SCHEMA) await sql(stmt, []);
    })();
  }
  return schemaPromise;
}

const q = (text, params) => sql(text, params || []);

const json = (res, data, status = 200) => res.status(status).json(data);

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; }
}

const AUTH_COOKIE = 'hexa_auth';

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function authValue(ts) {
  const sig = crypto.createHmac('sha256', process.env.DASHBOARD_SECRET || '').update(String(ts)).digest('hex');
  return String(ts) + '.' + sig;
}

function validAuthValue(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 2) return false;
  const ts = parts[0], sig = parts[1];
  if (!/^\d+$/.test(ts)) return false;
  if (Math.abs(Date.now() - Number(ts)) > 7 * 24 * 60 * 60 * 1000) return false;
  const expected = crypto.createHmac('sha256', process.env.DASHBOARD_SECRET || '').update(ts).digest('hex');
  return safeEqual(sig, expected);
}

function readCookie(req, name) {
  const raw = String((req.headers && req.headers.cookie) || '');
  const part = raw.split(';').map(function (x) { return x.trim(); }).find(function (x) { return x.indexOf(name + '=') === 0; });
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}

function parseUA(ua) {
  const low = (ua || '').toLowerCase();
  let browser = 'Other';
  if (low.includes('edg/')) browser = 'Microsoft Edge';
  else if (low.includes('opr/') || low.includes('opera')) browser = 'Opera';
  else if (low.includes('chrome/')) browser = 'Chrome';
  else if (low.includes('firefox/')) browser = 'Firefox';
  else if (low.includes('safari/')) browser = 'Safari';

  let osName = 'Other';
  if (low.includes('windows')) osName = 'Windows';
  else if (low.includes('iphone') || low.includes('ipad') || low.includes('ipod')) osName = 'iOS';
  else if (low.includes('android')) osName = 'Android';
  else if (low.includes('mac os') || low.includes('macintosh')) osName = 'macOS';
  else if (low.includes('linux')) osName = 'Linux';

  let device = 'Desktop';
  if (low.includes('ipad') || low.includes('tablet')) device = 'Tablet';
  else if (low.includes('mobile') || low.includes('iphone') || low.includes('android')) device = 'Mobile';

  return [browser, osName, device];
}

function cutoff(rng) {
  const now = Math.floor(Date.now() / 1000);
  if (rng === '24h') return now - 86400;
  if (rng === '30d') return now - 2592000;
  return now - 604800;
}

function projectRow(r) {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    platform: r.platform,
    trackId: r.track_id,
    created_at: Number(r.created_at),
    events_total: Number(r.real_count || 0),
    test_events_total: Number(r.test_count || 0),
    last_event_at: r.last_at === null || r.last_at === undefined ? null : Number(r.last_at)
  };
}

const PROJECT_SELECT = `
  SELECT p.id, p.name, p.url, p.platform, p.track_id, p.created_at,
         COALESCE(SUM(CASE WHEN e.test=0 THEN 1 ELSE 0 END),0)::int AS real_count,
         COALESCE(SUM(CASE WHEN e.test=1 THEN 1 ELSE 0 END),0)::int AS test_count,
         MAX(e.created_at) AS last_at
  FROM projects p LEFT JOIN events e ON e.project_id = p.id`;

async function projectWithCounts(id) {
  const rows = await q(PROJECT_SELECT + ` WHERE p.id = $1 GROUP BY p.id`, [id]);
  return rows.length ? projectRow(rows[0]) : null;
}

async function listProjects() {
  const rows = await q(PROJECT_SELECT + ` GROUP BY p.id ORDER BY p.created_at DESC`, []);
  return rows.map(projectRow);
}

async function createProject(body) {
  const name = String(body.name || '').trim();
  if (!name) return { status: 400, body: { error: 'name is required' } };
  const id = crypto.randomBytes(8).toString('hex');
  const trackId = 'hx_' + crypto.randomBytes(6).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const url = String(body.url || '').trim();
  const platform = String(body.platform || 'HTML').trim() || 'HTML';
  await q(`INSERT INTO projects (id,name,url,platform,track_id,created_at) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, name, url, platform, trackId, now]);
  return { status: 201, body: { project: await projectWithCounts(id) } };
}

async function rotateTrack(id) {
  const existing = await q(`SELECT id FROM projects WHERE id = $1`, [id]);
  if (!existing.length) return { status: 404, body: { error: 'project not found' } };
  const trackId = 'hx_' + crypto.randomBytes(6).toString('hex');
  await q(`UPDATE projects SET track_id = $1 WHERE id = $2`, [trackId, id]);
  return { status: 200, body: { project: await projectWithCounts(id) } };
}

async function deleteProject(id) {
  await q(`DELETE FROM events WHERE project_id = $1`, [id]);
  await q(`DELETE FROM error_resolutions WHERE project_id = $1`, [id]);
  await q(`DELETE FROM projects WHERE id = $1`, [id]);
  return { status: 200, body: { ok: true } };
}

async function ingest(body) {
  const trackId = String(body.trackId || body.track_id || '');
  if (!trackId) return { status: 400, body: { error: 'trackId is required' } };

  const projects = await q(`SELECT id FROM projects WHERE track_id = $1`, [trackId]);
  if (!projects.length) return { status: 401, body: { error: 'unknown trackId' } };
  const pid = projects[0].id;

  const etypeRaw = String(body.type || 'pageview').slice(0, 40);
  const etype = (etypeRaw === 'feedback' || etypeRaw === 'feedback_submit') ? 'feedback' : etypeRaw;

  const pageUrl = String(body.url || '').slice(0, 1000);
  let pagePath = String(body.path || '').slice(0, 500);
  if (!pagePath && pageUrl) {
    try { pagePath = new URL(pageUrl).pathname || '/'; } catch (e) { pagePath = '/'; }
  }
  if (!pagePath) pagePath = '/';

  const ua = String(body.userAgent || '').slice(0, 600);
  const [browser, osName, device] = parseUA(ua);
  const finalDevice = ['Desktop', 'Mobile', 'Tablet'].includes(body.device) ? body.device : device;

  const err = body.error || {};
  const fb = body.feedback || {};
  const target = body.target || {};
  const utm = body.utm || {};

  const values = [
    pid, etype, pageUrl, pagePath,
    String(body.title || '').slice(0, 300),
    String(body.referrer || '').slice(0, 1000),
    String(body.visitorId || '').slice(0, 80),
    String(body.sessionId || '').slice(0, 80),
    browser, osName, finalDevice,
    String(body.language || '').slice(0, 40),
    String(body.timezone || '').slice(0, 60),
    Number(body.durationSec) || 0,
    Math.round(Number(body.scrollPct) || 0),
    String(body.section || '').slice(0, 200),
    String(target.text || body.clickTarget || '').slice(0, 200),
    String(err.message || body.errorMessage || '').slice(0, 600),
    String(err.stack || '').slice(0, 2000),
    Number(fb.rating) || 0,
    String(fb.message || body.feedbackMessage || '').slice(0, 2000),
    String(fb.email || '').slice(0, 200),
    String(fb.name || '').slice(0, 120),
    body.test ? 1 : 0,
    String(utm.source || '').slice(0, 120),
    String(utm.medium || '').slice(0, 120),
    String(utm.campaign || '').slice(0, 120),
    JSON.stringify(body).slice(0, 8000),
    Math.floor(Date.now() / 1000)
  ];

  const rows = await q(
    `INSERT INTO events (
       project_id,type,page_url,page_path,page_title,referrer,visitor_id,session_id,
       browser,os,device,language,timezone,duration_sec,scroll_pct,section,click_target,
       error_message,error_stack,feedback_rating,feedback_message,feedback_email,feedback_name,
       test,utm_source,utm_medium,utm_campaign,data,created_at
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
       $18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29
     ) RETURNING id`,
    values
  );
  return { status: 201, body: { ok: true, id: rows[0] ? rows[0].id : null } };
}

function bucketList(rng) {
  const now = new Date();
  const out = [];
  if (rng === '24h') {
    const start = new Date(now.getTime());
    start.setUTCMinutes(0, 0, 0);
    start.setUTCHours(start.getUTCHours() - 23);
    for (let i = 0; i < 24; i++) {
      const s = new Date(start.getTime() + i * 3600 * 1000);
      const e = new Date(s.getTime() + 3600 * 1000);
      out.push({
        s: Math.floor(s.getTime() / 1000),
        e: Math.floor(e.getTime() / 1000),
        label: String(s.getUTCHours()).padStart(2, '0') + ':00'
      });
    }
  } else {
    const days = rng === '30d' ? 30 : 7;
    const start = new Date(now.getTime());
    start.setUTCHours(0, 0, 0, 0);
    start.setUTCDate(start.getUTCDate() - (days - 1));
    for (let i = 0; i < days; i++) {
      const s = new Date(start.getTime() + i * 86400 * 1000);
      const e = new Date(s.getTime() + 86400 * 1000);
      const d = new Date(s.getTime());
      out.push({
        s: Math.floor(s.getTime() / 1000),
        e: Math.floor(e.getTime() / 1000),
        label: days === 30
          ? String(d.getUTCDate()).padStart(2, '0') + ' ' + d.toUTCString().slice(5, 7)
          : d.toUTCString().slice(0, 3) + ' ' + String(d.getUTCDate()).padStart(2, '0')
      });
    }
  }
  return out;
}

async function bucketSeries(pid, rng) {
  const out = [];
  for (const b of bucketList(rng)) {
    const rows = await q(
      `SELECT COUNT(*)::int AS visits, COUNT(DISTINCT NULLIF(visitor_id,''))::int AS uniq
       FROM events
       WHERE project_id=$1 AND type='pageview' AND test=0 AND created_at>=$2 AND created_at<$3`,
      [pid, b.s, b.e]
    );
    out.push({ label: b.label, visits: rows[0] ? rows[0].visits : 0, unique: rows[0] ? rows[0].uniq : 0 });
  }
  return out;
}

async function getStats(pid, rng) {
  const project = await projectWithCounts(pid);
  if (!project) return { status: 404, body: { error: 'project not found' } };

  const since = cutoff(rng);

  const pv = await q(
    `SELECT COUNT(*)::int AS pageviews, COUNT(DISTINCT NULLIF(visitor_id,''))::int AS visitors
     FROM events WHERE project_id=$1 AND type='pageview' AND test=0 AND created_at>=$2`,
    [pid, since]
  );

  const dur = await q(
    `SELECT AVG(CASE WHEN duration_sec>0 THEN duration_sec END) AS avg_dur,
            AVG(scroll_pct) AS avg_scroll
     FROM events WHERE project_id=$1 AND type='engagement' AND test=0 AND created_at>=$2`,
    [pid, since]
  );

  const bounce = await q(
    `SELECT COALESCE(SUM(CASE WHEN pages=1 THEN 1 ELSE 0 END),0)::int AS bounced,
            COUNT(*)::int AS sessions
     FROM (SELECT session_id, COUNT(*)::int AS pages FROM events
           WHERE project_id=$1 AND type='pageview' AND test=0
             AND session_id<>'' AND created_at>=$2
           GROUP BY session_id) t`,
    [pid, since]
  );

  const sessions = bounce[0] ? Number(bounce[0].sessions) : 0;
  const bounced = bounce[0] ? Number(bounce[0].bounced) : 0;
  const bounceRate = sessions ? Math.round((bounced / sessions) * 1000) / 10 : 0;

  const countFor = async (extra) => {
    const rows = await q(
      `SELECT COUNT(*)::int AS n FROM events
       WHERE project_id=$1 AND test=0 AND created_at>=$2 ${extra}`,
      [pid, since]
    );
    return rows[0] ? Number(rows[0].n) : 0;
  };

  const series = await bucketSeries(pid, rng);

  const topPages = await q(
    `SELECT page_path AS k, COUNT(*)::int AS n FROM events
     WHERE project_id=$1 AND test=0 AND created_at>=$2 AND type='pageview'
     GROUP BY page_path ORDER BY n DESC LIMIT 8`,
    [pid, since]
  );

  const referrers = await q(
    `SELECT referrer AS k, COUNT(*)::int AS n FROM events
     WHERE project_id=$1 AND test=0 AND created_at>=$2 AND type='pageview' AND referrer<>''
     GROUP BY referrer ORDER BY n DESC LIMIT 8`,
    [pid, since]
  );

  const devices = await q(
    `SELECT device AS k, COUNT(*)::int AS n FROM events
     WHERE project_id=$1 AND test=0 AND created_at>=$2 AND type='pageview'
     GROUP BY device ORDER BY n DESC LIMIT 8`,
    [pid, since]
  );

  const browsers = await q(
    `SELECT browser AS k, COUNT(*)::int AS n FROM events
     WHERE project_id=$1 AND test=0 AND created_at>=$2 AND type='pageview'
     GROUP BY browser ORDER BY n DESC LIMIT 8`,
    [pid, since]
  );

  return {
    status: 200,
    body: {
      project,
      range: rng,
      pageviews: pv[0] ? pv[0].pageviews : 0,
      unique_visitors: pv[0] ? pv[0].visitors : 0,
      avg_duration_sec: Math.round((Number(dur[0] && dur[0].avg_dur) || 0) * 10) / 10,
      avg_scroll_pct: Math.round(Number(dur[0] && dur[0].avg_scroll) || 0),
      bounce_rate: bounceRate,
      sessions,
      clicks: await countFor("AND type='click'"),
      errors: await countFor("AND type IN ('error','api_error') AND lower(coalesce(error_message,'')) NOT LIKE '%signal is aborted%' AND lower(coalesce(error_message,'')) NOT LIKE '%aborterror%'"),
      feedback: await countFor("AND type='feedback'"),
      series,
      top_pages: topPages.map(r => ({ key: r.k || '(not set)', count: Number(r.n) })),
      referrers: referrers.map(r => ({ key: r.k || '(not set)', count: Number(r.n) })),
      devices: devices.map(r => ({ key: r.k || '(not set)', count: Number(r.n) })),
      browsers: browsers.map(r => ({ key: r.k || '(not set)', count: Number(r.n) }))
    }
  };
}

async function getVisitors(pid, rng) {
  const project = await projectWithCounts(pid);
  if (!project) return { status: 404, body: { error: 'project not found' } };

  const since = cutoff(rng);

  const views = await q(
    `SELECT * FROM events
     WHERE project_id=$1 AND type='pageview' AND test=0 AND created_at>=$2
     ORDER BY created_at DESC LIMIT 2000`,
    [pid, since]
  );

  const durRows = await q(
    `SELECT session_id, SUM(duration_sec)::float AS total FROM events
     WHERE project_id=$1 AND type='engagement' AND test=0 AND created_at>=$2
     GROUP BY session_id`,
    [pid, since]
  );
  const durations = {};
  for (const r of durRows) durations[r.session_id] = Number(r.total) || 0;

  const sessions = {};
  const order = [];
  for (const r of views) {
    const sid = r.session_id || ('visitor:' + (r.visitor_id || String(r.id)));
    if (!sessions[sid]) {
      sessions[sid] = {
        session_id: sid,
        visitor_id: r.visitor_id,
        started_at: Number(r.created_at),
        last_at: Number(r.created_at),
        pages: 0,
        paths: [],
        device: r.device,
        browser: r.browser,
        os: r.os,
        language: r.language,
        timezone: r.timezone,
        referrer: r.referrer,
        last_page: r.page_path,
        duration_sec: 0
      };
      order.push(sid);
    }
    const s = sessions[sid];
    s.pages += 1;
    if (s.paths.indexOf(r.page_path) === -1) s.paths.push(r.page_path);
    if (Number(r.created_at) < s.started_at) s.started_at = Number(r.created_at);
    if (Number(r.created_at) > s.last_at) s.last_at = Number(r.created_at);
  }

  const out = order.map(sid => {
    const s = sessions[sid];
    s.duration_sec = Math.round(durations[sid] || 0);
    s.paths = s.paths.slice(0, 8);
    return s;
  });

  return { status: 200, body: { visitors: out } };
}

async function getEngagement(pid, rng) {
  const project = await projectWithCounts(pid);
  if (!project) return { status: 404, body: { error: 'project not found' } };

  const since = cutoff(rng);

  const grouped = async (col, extra, limit = 15) => {
    const rows = await q(
      `SELECT ${col} AS k, COUNT(*)::int AS n FROM events
       WHERE project_id=$1 AND test=0 AND created_at>=$2 ${extra}
       GROUP BY ${col} ORDER BY n DESC LIMIT ${limit}`,
      [pid, since]
    );
    return rows.map(r => ({ key: r.k || '(not set)', count: Number(r.n) }));
  };

  const pages = await q(
    `SELECT page_path AS path, COUNT(*)::int AS visits,
            AVG(CASE WHEN duration_sec>0 THEN duration_sec END) AS avg_dur,
            AVG(scroll_pct) AS avg_scroll
     FROM events
     WHERE project_id=$1 AND type='engagement' AND test=0 AND created_at>=$2
     GROUP BY page_path ORDER BY visits DESC LIMIT 15`,
    [pid, since]
  );

  return {
    status: 200,
    body: {
      clicks_by_target: await grouped('click_target', "AND type='click'"),
      clicks_by_section: await grouped('section', "AND type='click' AND section<>''"),
      section_views: await grouped('section', "AND type='section'"),
      pages: pages.map(r => ({
        path: r.path,
        visits: Number(r.visits),
        avg_duration_sec: Math.round((Number(r.avg_dur) || 0) * 10) / 10,
        avg_scroll_pct: Math.round(Number(r.avg_scroll) || 0)
      })),
      devices: await grouped('device', "AND type='pageview'"),
      browsers: await grouped('browser', "AND type='pageview'"),
      referrers: await grouped('referrer', "AND type='pageview' AND referrer<>''")
    }
  };
}

async function getErrors(pid) {
  const project = await projectWithCounts(pid);
  if (!project) return { status: 404, body: { error: 'project not found' } };

  const resolutions = {};
  const resRows = await q(`SELECT message,page_path,resolved_at FROM error_resolutions WHERE project_id=$1`, [pid]);
  for (const r of resRows) resolutions[r.message + '\u0000' + r.page_path] = Number(r.resolved_at);

  const rows = await q(
    `SELECT * FROM events
     WHERE project_id=$1 AND type IN ('error','api_error') AND test=0
       AND lower(coalesce(error_message,'')) NOT LIKE '%signal is aborted%'
       AND lower(coalesce(error_message,'')) NOT LIKE '%aborterror%'
     ORDER BY created_at DESC LIMIT 1000`,
    [pid]
  );

  const groups = {};
  for (const r of rows) {
    const key = (r.error_message || '(no message)') + '\u0000' + r.page_path;
    let g = groups[key];
    if (!g) {
      g = {
        message: r.error_message || '(no message)',
        page: r.page_path,
        count: 0,
        first_at: Number(r.created_at),
        last_at: Number(r.created_at),
        browser: r.browser,
        os: r.os,
        device: r.device,
        stack: r.error_stack,
        type: r.type
      };
      groups[key] = g;
    }
    g.count += 1;
    if (Number(r.created_at) < g.first_at) g.first_at = Number(r.created_at);
    if (Number(r.created_at) > g.last_at) g.last_at = Number(r.created_at);
  }

  const open = [];
  const resolved = [];
  for (const g of Object.values(groups)) {
    const resAt = resolutions[g.message + '\u0000' + g.page];
    if (resAt && resAt >= g.last_at) resolved.push(g);
    else open.push(g);
  }
  open.sort((a, b) => b.count - a.count);
  resolved.sort((a, b) => b.last_at - a.last_at);

  return { status: 200, body: { errors: open, resolved } };
}

async function getFeedback(pid) {
  const project = await projectWithCounts(pid);
  if (!project) return { status: 404, body: { error: 'project not found' } };

  const rows = await q(
    `SELECT * FROM events WHERE project_id=$1 AND type='feedback' AND test=0
     ORDER BY created_at DESC LIMIT 300`,
    [pid]
  );

  return {
    status: 200,
    body: {
      feedback: rows.map(r => ({
        id: r.id,
        name: r.feedback_name,
        email: r.feedback_email,
        rating: r.feedback_rating,
        message: r.feedback_message,
        page: r.page_path,
        resolved: !!r.feedback_resolved,
        created_at: Number(r.created_at)
      }))
    }
  };
}

async function resolveFeedback(id, resolved) {
  await q(`UPDATE events SET feedback_resolved=$1 WHERE id=$2 AND type='feedback'`, [resolved ? 1 : 0, id]);
  return { status: 200, body: { ok: true } };
}

async function getActivity(pid, limit) {
  const project = await projectWithCounts(pid);
  if (!project) return { status: 404, body: { error: 'project not found' } };

  const rows = await q(
    `SELECT * FROM events
     WHERE project_id=$1 AND test=0
       AND (type NOT IN ('error','api_error')
            OR (lower(coalesce(error_message,'')) NOT LIKE '%signal is aborted%'
                AND lower(coalesce(error_message,'')) NOT LIKE '%aborterror%'))
     ORDER BY created_at DESC, id DESC LIMIT $2`,
    [pid, limit]
  );

  const out = rows.map(r => {
    let detail = '';
    if (r.type === 'click') detail = r.click_target || r.section;
    else if (r.type === 'error' || r.type === 'api_error') detail = r.error_message;
    else if (r.type === 'feedback') detail = r.feedback_message;
    else if (r.type === 'engagement') detail = Math.round(Number(r.duration_sec)) + 's on page · scrolled ' + r.scroll_pct + '%';
    else if (r.type === 'section') detail = r.section;

    return {
      id: r.id,
      type: r.type,
      page: r.page_path,
      detail,
      test: !!r.test,
      device: r.device,
      browser: r.browser,
      created_at: Number(r.created_at)
    };
  });

  return { status: 200, body: { activity: out } };
}

async function resolveError(projectId, message, page, resolved) {
  if (resolved) {
    await q(
      `INSERT INTO error_resolutions (project_id,message,page_path,resolved_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (project_id,message,page_path) DO UPDATE SET resolved_at = EXCLUDED.resolved_at`,
      [projectId, message, page, Math.floor(Date.now() / 1000)]
    );
  } else {
    await q(`DELETE FROM error_resolutions WHERE project_id=$1 AND message=$2 AND page_path=$3`, [projectId, message, page]);
  }
  return { status: 200, body: { ok: true } };
}

const MD_BASE = 'https://api.mangadex.org';
const MD_UA = 'HexaAdminBoard/1.0 (https://hexa-admin-board.vercel.app)';
const mdCache = new Map();

function mdUrl(path, params) {
  const u = new URL(MD_BASE + path);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach(function (x) { u.searchParams.append(k, x); });
      else if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}

async function mdGet(path, params) {
  try {
    const r = await fetch(mdUrl(path, params), {
      headers: { 'User-Agent': MD_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000)
    });
    if (!r.ok) {
      let body = { error: 'MangaDex HTTP ' + r.status };
      try { body = await r.json(); } catch (e) {}
      return { status: r.status, body: body };
    }
    return { status: 200, body: await r.json() };
  } catch (e) {
    return { status: 502, body: { error: 'MangaDex unreachable' } };
  }
}

function mdTitle(attrs) {
  const t = attrs && attrs.title ? attrs.title : {};
  return t.en || t.ja || t['ja-ro'] || Object.values(t)[0] || 'Untitled';
}

function mdTags(attrs) {
  return ((attrs && attrs.tags) || []).map(function (t) {
    var name = t && t.attributes && t.attributes.name;
    if (name && typeof name === 'object') {
      for (var k in name) { if (typeof name[k] === 'string') return name[k]; }
    }
    if (typeof name === 'string') return name;
    if (typeof t === 'string') return t;
    if (t && typeof t === 'object') {
      for (var key in t) { if (typeof t[key] === 'string') return t[key]; }
    }
    return '';
  }).filter(Boolean);
}

function mdCoverUrl(coverId, fileName) {
  return 'https://s.mangadex.org/covers/' + coverId + '/' + fileName + '.256.jpg';
}

function mdNormalize(item, coverUrl) {
  const a = (item && item.attributes) || {};
  const desc = a.description || {};
  const text = desc.en || desc.ja || desc['ja-ro'] || Object.values(desc)[0] || '';
  return {
    id: item.id,
    title: mdTitle(a),
    description: String(text || '').replace(/\s+/g, ' ').slice(0, 800),
    status: a.status || null,
    contentRating: a.contentRating || null,
    year: a.year || null,
    tags: mdTags(a),
    cover: coverUrl || null,
    links: a.links || {}
  };
}

async function mdSearch(q, limit, offset) {
  const key = 'search:' + q.toLowerCase() + ':' + limit + ':' + offset;
  const hit = mdCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.body;

  const r = await mdGet('/manga', {
    title: q, limit: limit, offset: offset,
    'includes[]': ['cover_art', 'artist', 'author']
  });
  if (r.status !== 200) return r.body;

  const items = r.body.data || [];
  const ids = items.map(function (i) { return i.id; }).filter(Boolean).slice(0, 100);
  const covers = {};
  if (ids.length) {
    const c = await mdGet('/cover', { 'manga[]': ids });
    if (c.status === 200) {
      (c.body.data || []).forEach(function (cov) {
        const mid = ((cov.relationships || []).find(function (x) { return x.type === 'manga'; }) || {}).id;
        const fname = cov.attributes && cov.attributes.fileName;
        if (mid && fname) covers[mid] = mdCoverUrl(cov.id, fname);
      });
    }
  }

  const body = {
    results: items.map(function (i) { return mdNormalize(i, covers[i.id] || ''); }),
    limit: limit, offset: offset, source: 'MangaDex public API'
  };
  mdCache.set(key, { exp: Date.now() + 5 * 60 * 1000, body: body });
  return body;
}

async function mdManga(id) {
  const r = await mdGet('/manga/' + id, { 'includes[]': ['cover_art', 'artist', 'author'] });
  if (r.status !== 200) return r.body;
  const item = r.body.data || {};
  let cover = '';
  const coverRel = (item.relationships || []).find(function (x) { return x.type === 'cover_art'; });
  if (coverRel) {
    const c = await mdGet('/cover/' + coverRel.id);
    if (c.status === 200 && c.body.data && c.body.data.attributes) {
      cover = mdCoverUrl(coverRel.id, c.body.data.attributes.fileName);
    }
  }
  return { manga: mdNormalize(item, cover) };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method === 'OPTIONS') return res.status(204).end();

  try {
    await ensureSchema();

    const raw = req.query.path;
    const segs = String(raw || '').split('/').filter(Boolean);
    const p = '/api/' + segs.join('/');
    const qs = req.query || {};
    const body = readBody(req);

    if (p === '/api/health' && req.method === 'GET') {
      return json(res, { ok: true, time: Math.floor(Date.now() / 1000) });
    }

    if (p === '/api/login' && req.method === 'POST') {
      const body = readBody(req);
      const expected = process.env.DASHBOARD_PASSWORD || '';
      const pw = String(body.password || '');
      if (!expected || !safeEqual(pw, expected)) return json(res, { error: 'invalid password' }, 401);
      const ts = String(Date.now());
      res.setHeader('Set-Cookie', AUTH_COOKIE + '=' + authValue(ts) + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800');
      return json(res, { ok: true });
    }

    if (p === '/api/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', AUTH_COOKIE + '=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
      return json(res, { ok: true });
    }

    if (p === '/api/session' && req.method === 'GET') {
      if (!validAuthValue(readCookie(req, AUTH_COOKIE))) return json(res, { error: 'unauthorized' }, 401);
      return json(res, { ok: true });
    }

    if (p === '/api/projects') {
      if (req.method === 'GET') return json(res, { projects: await listProjects() });
      if (req.method === 'POST') {
        const r = await createProject(body);
        return json(res, r.body, r.status);
      }
    }

    if (p === '/api/projects/rotate' && req.method === 'POST') {
      const r = await rotateTrack(String(body.projectId || ''));
      return json(res, r.body, r.status);
    }

    const delMatch = p.match(/^\/api\/projects\/([^/]+)$/);
    if (delMatch && req.method === 'DELETE') {
      return json(res, (await deleteProject(delMatch[1])).body);
    }

    const itemMatch = p.match(/^\/api\/projects\/([^/]+)\/(stats|visitors|engagement|errors|feedback|activity)$/);
    if (itemMatch && req.method === 'GET') {
      const pid = itemMatch[1];
      const what = itemMatch[2];
      let r;
      if (what === 'stats') r = await getStats(pid, qs.range || '7d');
      else if (what === 'visitors') r = await getVisitors(pid, qs.range || '7d');
      else if (what === 'engagement') r = await getEngagement(pid, qs.range || '7d');
      else if (what === 'errors') r = await getErrors(pid);
      else if (what === 'feedback') r = await getFeedback(pid);
      else r = await getActivity(pid, Math.min(200, Math.max(1, parseInt(qs.limit, 10) || 80)));
      return json(res, r.body, r.status);
    }

    if (p === '/api/track' && req.method === 'POST') {
      const r = await ingest(body);
      return json(res, r.body, r.status);
    }

    if (p === '/api/feedback/resolve' && req.method === 'POST') {
      return json(res, (await resolveFeedback(body.id, body.resolved !== false)).body);
    }

    if (p === '/api/errors/resolve' && req.method === 'POST') {
      const r = await resolveError(
        String(body.projectId || ''),
        String(body.message || ''),
        String(body.page || ''),
        body.resolved !== false
      );
      return json(res, r.body);
    }

    if (p === '/api/mangadex/search' && req.method === 'GET') {
      const q = String(qs.q || '').trim();
      const limit = Math.min(24, Math.max(1, parseInt(qs.limit, 10) || 12));
      const offset = Math.max(0, parseInt(qs.offset, 10) || 0);
      if (q.length < 2) return json(res, { error: 'q must be at least 2 characters' }, 400);
      const body = await mdSearch(q, limit, offset);
      return json(res, body, body && body.error ? 502 : 200);
    }

    const mdMangaMatch = p.match(/^\/api\/mangadex\/manga\/([^/]+)$/);
    if (mdMangaMatch && req.method === 'GET') {
      const body = await mdManga(mdMangaMatch[1]);
      return json(res, body, body && body.error ? 502 : 200);
    }

    return json(res, { error: 'not found' }, 404);
  } catch (e) {
    console.error(e);
    return json(res, { error: 'server error' }, 500);
  }
}
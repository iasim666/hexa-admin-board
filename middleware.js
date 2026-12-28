export default async function middleware(request) {
  try {
    const url = new URL(request.url);
    const path = url.pathname;

    const allowed = new Set([
      '/login.html',
      '/api/login',
      '/api/logout',
      '/api/health',
      '/h.js',
      '/api/track',
      '/favicon.ico'
    ]);
    if (allowed.has(path)) {
      return new Response(null, { status: 200, headers: { 'x-middleware-next': '1' } });
    }

    const rawCookie = String(request.headers.get('cookie') || '');
    const part = rawCookie.split(';').map(function (x) { return x.trim(); }).find(function (x) { return x.indexOf('hexa_auth=') === 0; });
    const token = part ? decodeURIComponent(part.slice('hexa_auth='.length)) : '';
    if (token && await validAuth(token)) {
      return new Response(null, { status: 200, headers: { 'x-middleware-next': '1' } });
    }

    if (path.startsWith('/api/')) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' }
      });
    }

    const next = encodeURIComponent(path + url.search);
    return Response.redirect(new URL('/login.html?next=' + next, url), 302);
  } catch (e) {
    return new Response('MW ERROR: ' + (e && e.message ? e.message : String(e)), {
      status: 500,
      headers: { 'content-type': 'text/plain' }
    });
  }
}

async function validAuth(value) {
  const secret = process.env.DASHBOARD_SECRET;
  if (!secret) return false;
  const parts = String(value || '').split('.');
  if (parts.length !== 2) return false;
  const ts = parts[0];
  if (!/^\d+$/.test(ts)) return false;
  if (Math.abs(Date.now() - Number(ts)) > 7 * 24 * 60 * 60 * 1000) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts));
  const expected = Array.from(new Uint8Array(sig))
    .map(function (b) { return b.toString(16).padStart(2, '0'); })
    .join('');
  return expected === parts[1];
}

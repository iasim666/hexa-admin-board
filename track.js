/*!
 * Hexa Admin Board — tracking script (h.js)
 *
 * Paste ONE line into your website (before </body>):
 *   <script async src="https://YOUR-DASHBOARD-DOMAIN/h.js" data-track-id="hx_xxxxxx"></script>
 *
 * It captures: pageviews, clicks (+ which section/target), scroll depth,
 * time on page, section views, JavaScript/API errors, and (if enabled)
 * a small feedback widget. Everything is sent to your Hexa server.
 *
 * Optional attributes on the script tag:
 *   data-feedback="false"   -> disable the feedback button
 *   data-debug="true"       -> console.log every event sent
 */
(function () {
  'use strict';
  if (window.__hexaLoaded) return;
  window.__hexaLoaded = true;

  var script = document.currentScript;
  if (!script) {
    var tags = document.querySelectorAll('script[data-track-id]');
    script = tags.length ? tags[tags.length - 1] : null;
  }
  var trackId = (script && script.getAttribute('data-track-id')) || window.hexaTrackId;
  if (!trackId) {
    if (window.console) console.warn('[Hexa] No trackId found — tracking disabled.');
    return;
  }

  var endpoint = null;
  try {
    endpoint = (script && script.getAttribute('data-endpoint')) ||
      (script && script.src ? new URL(script.src).origin : window.location.origin);
  } catch (e) { endpoint = window.location.origin; }

  var debug = script && script.getAttribute('data-debug') === 'true';
  var feedbackOn = !(script && script.getAttribute('data-feedback') === 'false');

  // ---------- ids ----------
  function randId(prefix) {
    var buf = new Uint8Array(8);
    (window.crypto || {}).getRandomValues && crypto.getRandomValues(buf);
    var s = '';
    for (var i = 0; i < buf.length; i++) s += ('0' + buf[i].toString(16)).slice(-2);
    return prefix + '_' + s + Date.now().toString(36);
  }
  function storageGet(key, store) {
    try { return (store || window.localStorage).getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, val, store) {
    try { (store || window.localStorage).setItem(key, val); } catch (e) {}
  }

  var visitorId = storageGet('hexa_vid');
  if (!visitorId) { visitorId = randId('v'); storageSet('hexa_vid', visitorId); }

  var sessionId = storageGet('hexa_sid', window.sessionStorage);
  var lastSeen = parseInt(storageGet('hexa_sid_ts', window.sessionStorage) || '0', 10);
  if (!sessionId || (Date.now() - lastSeen > 30 * 60 * 1000)) {
    sessionId = randId('s');
    storageSet('hexa_sid', sessionId, window.sessionStorage);
  }
  storageSet('hexa_sid_ts', String(Date.now()), window.sessionStorage);

  // ---------- send ----------
  var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  function send(type, extra) {
    var data = {
      type: type,
      trackId: trackId,
      url: location.href,
      path: location.pathname + location.search,
      title: document.title,
      referrer: document.referrer || '',
      visitorId: visitorId,
      sessionId: sessionId,
      language: navigator.language || '',
      timezone: (window.Intl && Intl.DateTimeFormat().resolvedOptions().timeZone) || '',
      userAgent: navigator.userAgent,
      screen: { w: screen.width, h: screen.height },
      viewport: { w: window.innerWidth, h: window.innerHeight },
      utm: utmParams(),
      clientTs: Date.now()
    };
    if (extra) for (var k in extra) data[k] = extra[k];

    var url = endpoint + '/api/track';
    var body = JSON.stringify(data);
    if (debug && window.console) console.log('[Hexa] →', type, data);
    try {
      if (navigator.sendBeacon) {
        var blob = new Blob([body], { type: 'text/plain;charset=UTF-8' });
        if (navigator.sendBeacon(url, blob)) return;
      }
    } catch (e) {}
    if (nativeFetch) {
      nativeFetch(url, {
        method: 'POST', mode: 'cors', keepalive: true,
        headers: { 'Content-Type': 'application/json' }, body: body
      }).catch(function () {});
    }
  }

  function utmParams() {
    var out = {};
    try {
      var q = new URLSearchParams(location.search);
      ['utm_source', 'utm_medium', 'utm_campaign'].forEach(function (k) {
        if (q.get(k)) out[k.replace('utm_', '')] = q.get(k);
      });
    } catch (e) {}
    return out;
  }

  // ---------- pageview ----------
  var pageStart = Date.now();
  send('pageview');

  // ---------- clicks ----------
  var lastClickKey = '', lastClickAt = 0;
  function sectionOf(el) {
    var marked = el.closest && el.closest('[data-hexa-section]');
    if (marked) return marked.getAttribute('data-hexa-section');
    var zone = el.closest && el.closest('section, header, footer, article, main, nav, aside');
    if (!zone) return '';
    if (zone.id) return zone.tagName.toLowerCase() + '#' + zone.id;
    var h = zone.querySelector && zone.querySelector('h1,h2,h3');
    if (h && h.textContent.trim()) return h.textContent.trim().slice(0, 80);
    return zone.tagName.toLowerCase();
  }
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('#hexa-feedback-ui')) return;
    var el = e.target;
    var interactive = el.closest && el.closest('a, button, input, select, textarea, [role="button"], [data-hexa-click]');
    var targetEl = interactive || el;
    var text = (targetEl.getAttribute && (targetEl.getAttribute('aria-label') || targetEl.value)) ||
      (targetEl.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    var key = targetEl.tagName + ':' + text + ':' + sectionOf(targetEl);
    var now = Date.now();
    if (key === lastClickKey && now - lastClickAt < 500) return;
    lastClickKey = key; lastClickAt = now;
    send('click', {
      section: sectionOf(targetEl),
      target: {
        tag: targetEl.tagName.toLowerCase(),
        text: text,
        id: targetEl.id || '',
        href: targetEl.href || ''
      }
    });
  }, true);

  // ---------- section views / time per section ----------
  var sectionTimers = new Map();
  function observeSections() {
    if (!('IntersectionObserver' in window)) return;
    var els = document.querySelectorAll('section, header, footer, article, [data-hexa-section]');
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        var name = sectionOf(entry.target) || entry.target.tagName.toLowerCase();
        if (entry.isIntersecting) {
          if (!sectionTimers.has(name)) sectionTimers.set(name, Date.now());
        } else if (sectionTimers.has(name)) {
          var secs = Math.round((Date.now() - sectionTimers.get(name)) / 1000);
          sectionTimers.delete(name);
          if (secs >= 1) send('section', { section: name, durationSec: secs });
        }
      });
    }, { threshold: 0.5 });
    els.forEach(function (el) { io.observe(el); });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', observeSections);
  } else { observeSections(); }

  // ---------- scroll + time on page ----------
  var maxScroll = 0, durationSent = false;
  function currentScrollPct() {
    var doc = document.documentElement;
    var total = doc.scrollHeight - window.innerHeight;
    if (total <= 0) return 100;
    return Math.min(100, Math.round((window.scrollY / total) * 100));
  }
  var scrollTick = false;
  window.addEventListener('scroll', function () {
    if (scrollTick) return;
    scrollTick = true;
    requestAnimationFrame(function () {
      maxScroll = Math.max(maxScroll, currentScrollPct());
      scrollTick = false;
    });
  }, { passive: true });

  function sendEngagement() {
    if (durationSent) return;
    durationSent = true;
    send('engagement', {
      durationSec: Math.round((Date.now() - pageStart) / 1000),
      scrollPct: Math.max(maxScroll, currentScrollPct())
    });
    sectionTimers.forEach(function (startedAt, name) {
      var secs = Math.round((Date.now() - startedAt) / 1000);
      if (secs >= 1) send('section', { section: name, durationSec: secs });
    });
    sectionTimers.clear();
  }
  window.addEventListener('pagehide', sendEngagement);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') sendEngagement();
    else durationSent = false;
  });

  // ---------- errors ----------
  window.addEventListener('error', function (e) {
    send('error', {
      error: {
        message: (e.message || (e.error && e.error.message) || 'Unknown error').slice(0, 600),
        stack: (e.error && e.error.stack) || '',
        source: e.filename || '',
        line: e.lineno || 0
      }
    });
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason || {};
    send('error', {
      error: {
        message: String(r.message || r || 'Unhandled promise rejection').slice(0, 600),
        stack: r.stack || ''
      }
    });
  });

  // report failed API calls (5xx / network) made with fetch()
  if (nativeFetch) {
    window.fetch = function () {
      var args = arguments;
      var url = '';
      try { url = String((args[0] && args[0].url) || args[0] || ''); } catch (e) {}
      return nativeFetch.apply(null, args).then(function (res) {
        if (res && res.status >= 500 && url.indexOf('/api/track') === -1) {
          send('api_error', {
            error: { message: ('HTTP ' + res.status + ' — ' + url).slice(0, 600), stack: '' }
          });
        }
        return res;
      }).catch(function (err) {
        if (url.indexOf('/api/track') === -1) {
          var aborted = (err && err.name === 'AbortError') || /aborted/i.test(String((err && err.message) || ''));
          if (!aborted) {
            send('api_error', {
              error: { message: ('Request failed — ' + url + ' (' + (err && err.message) + ')').slice(0, 600), stack: '' }
            });
          }
        }
        throw err;
      });
    };
  }

  // ---------- feedback widget ----------
  if (feedbackOn) initFeedback();

  function initFeedback() {
    function build() {
      if (document.getElementById('hexa-feedback-ui')) return;
      var wrap = document.createElement('div');
      wrap.id = 'hexa-feedback-ui';
      wrap.innerHTML =
        '<button id="hexa-fb-btn" type="button">Feedback</button>' +
        '<div id="hexa-fb-panel" style="display:none">' +
          '<div class="hf-head"><b>Send feedback</b><button id="hexa-fb-close" type="button" aria-label="Close">&times;</button></div>' +
          '<label>How would you rate your experience?</label>' +
          '<div class="hf-stars" id="hexa-fb-stars">' +
            [1,2,3,4,5].map(function (n) {
              return '<button type="button" data-v="' + n + '" aria-label="' + n + ' stars">&#9733;</button>';
            }).join('') +
          '</div>' +
          '<textarea id="hexa-fb-msg" rows="3" placeholder="Tell us what worked, or what we should fix..."></textarea>' +
          '<input id="hexa-fb-email" type="email" placeholder="Email (optional, for a reply)">' +
          '<button id="hexa-fb-submit" type="button">Send feedback</button>' +
          '<div id="hexa-fb-done" style="display:none">Thanks — feedback sent.</div>' +
        '</div>';
      var style = document.createElement('style');
      style.textContent =
        '#hexa-feedback-ui{position:fixed;right:16px;bottom:16px;z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}' +
        '#hexa-fb-btn{background:#111827;color:#fff;border:0;border-radius:8px;padding:9px 14px;font-size:13px;font-weight:600;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.18)}' +
        '#hexa-fb-panel{position:absolute;right:0;bottom:48px;width:300px;max-width:86vw;background:#fff;color:#111827;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.18);padding:16px}' +
        '#hexa-fb-panel .hf-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-size:14px}' +
        '#hexa-fb-close{background:none;border:0;font-size:20px;line-height:1;color:#6b7280;cursor:pointer}' +
        '#hexa-fb-panel label{font-size:12px;color:#4b5563;display:block;margin-bottom:6px}' +
        '.hf-stars{display:flex;gap:2px;margin-bottom:10px}' +
        '.hf-stars button{background:none;border:0;font-size:24px;line-height:1;color:#d1d5db;cursor:pointer;padding:2px}' +
        '.hf-stars button.on{color:#f59e0b}' +
        '#hexa-fb-panel textarea,#hexa-fb-panel input{width:100%;border:1px solid #d1d5db;border-radius:8px;padding:9px 10px;font-size:13px;margin-bottom:9px;font-family:inherit;box-sizing:border-box}' +
        '#hexa-fb-submit{width:100%;background:#111827;color:#fff;border:0;border-radius:8px;padding:10px;font-size:13px;font-weight:600;cursor:pointer}' +
        '#hexa-fb-done{margin-top:10px;font-size:13px;color:#15803d;text-align:center}';
      wrap.appendChild(style);
      document.body.appendChild(wrap);

      var rating = 0;
      var stars = wrap.querySelectorAll('.hf-stars button');
      stars.forEach(function (b) {
        b.addEventListener('click', function () {
          rating = parseInt(b.getAttribute('data-v'), 10);
          stars.forEach(function (x) {
            x.classList.toggle('on', parseInt(x.getAttribute('data-v'), 10) <= rating);
          });
        });
      });
      var panel = wrap.querySelector('#hexa-fb-panel');
      wrap.querySelector('#hexa-fb-btn').addEventListener('click', function () {
        panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
      });
      wrap.querySelector('#hexa-fb-close').addEventListener('click', function () {
        panel.style.display = 'none';
      });
      wrap.querySelector('#hexa-fb-submit').addEventListener('click', function () {
        var msg = wrap.querySelector('#hexa-fb-msg').value.trim();
        if (!msg) { wrap.querySelector('#hexa-fb-msg').focus(); return; }
        send('feedback', {
          feedback: {
            rating: rating,
            message: msg,
            email: wrap.querySelector('#hexa-fb-email').value.trim(),
            name: ''
          }
        });
        wrap.querySelector('#hexa-fb-done').style.display = 'block';
        wrap.querySelector('#hexa-fb-submit').disabled = true;
        setTimeout(function () { panel.style.display = 'none'; }, 1200);
      });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
    else build();
  }

  // public API for your own code
  window.Hexa = {
    track: function (eventName, data) { send('custom', { eventName: eventName, data: data || {} }); },
    feedback: function (rating, message, email) {
      send('feedback', { feedback: { rating: rating, message: message, email: email || '', name: '' } });
    }
  };
})();

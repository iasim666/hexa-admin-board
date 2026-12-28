# Hexa Admin Board

A real, working analytics panel for your websites: pageviews, unique visitors,
time on page, scroll depth, clicks & sections, errors/bugs, and feedback —
all stored in a database you control (SQLite when you run it locally, Neon
Postgres on Vercel). **No demo data. The panel starts empty and only shows
numbers that came from real events.**

## Files

| File | What it is |
|---|---|
| `server.py` | Backend + static server (Python 3, standard library only — nothing to install). Creates `hexa.db` automatically. Local use only. |
| `index.html` | The dashboard you are looking at. |
| `track.js` | The tracking script your website loads. Served by the server at `/h.js`. |
| `api/index.js` | Vercel API backend: projects, events, stats — uses Neon Postgres. |
| `vercel.json` | Routes `/h.js` → `track.js` and `/api/:path*` → `/api/index`. |
| `package.json` | Node dependency (`@neondatabase/serverless`) for Vercel. |

## Run locally
```bash
cd hexa-admin-board
python3 server.py
# Dashboard: http://localhost:5173
```

Then create a project in the dashboard and use **Connect your website** to get
the code for your site.

## Theme
Use the **☀ / ☾** button in the top bar to switch between light and dark.
Your choice is saved in the browser; on first visit it follows your system
setting. The dashboard, charts, modals and code blocks all restyle for dark.

## Legal pages
The dashboard includes **Privacy Policy** and **Terms & Conditions** in the
left sidebar (and in the footer). They are template pages — replace
`[your email address]` and `[your country/state]`, and have them reviewed if
you need legal advice before publishing. Both have a **Print / Save PDF**
button and a table of contents.

> **Before going live:** set `DASHBOARD_PASSWORD` and `DASHBOARD_SECRET` in
> Vercel (both as **Secret** environment variables), then redeploy. The panel
> is served behind `/login.html`; without a valid session cookie, API routes
> return 401 and pages redirect to the login screen. Use **Sign out** in
> Settings to clear the session. Keep `hexa.db` private too.
>
> To rotate access, change both `DASHBOARD_PASSWORD` and `DASHBOARD_SECRET`
> in Vercel and redeploy; old cookies stop working. Changing only the passcode
> does not invalidate existing sessions.
>
> Local `python3 server.py` does not have this passcode gate — keep it on a
> LAN/VPN or put it behind your server's auth before exposing it.

## Connect your website (the important part)

1. In the dashboard: **+ Add project** → name, your site URL, platform.
2. Open **Connect your website**, confirm the **Hexa server URL** is the domain
   where this dashboard/server is hosted, and copy the one-line snippet:

   ```html
   <script async src="https://YOUR-DASHBOARD-DOMAIN/h.js" data-track-id="hx_xxxxxx" data-feedback="true"></script>
   ```

3. Paste it **before `</body>`** on your site (React/Next.js variants are shown
   in the dashboard; WordPress: a header/footer plugin; Shopify: `theme.liquid`).
4. Back in the dashboard, click **Send connection test**. If it says
   “Received by the server”, the pipeline works.
5. Open your real website. The first real visit appears in **Visitors**,
   **Activity** and **Overview** within seconds.

> **Hosting note:** the snippet sends data to whatever domain you enter as the
> Hexa server URL. On Vercel the dashboard, `/api/*` and `/h.js` are the same
> deployment, so the URL in the snippet is your Vercel domain and it keeps
> working. A snippet copied from a temporary preview URL only works while
> that preview server is running.

## Deploy on Vercel (live)

This repo is ready for Vercel: `index.html` is static, `api/index.js` is the
API (Neon Postgres via `@neondatabase/serverless`), and `vercel.json` wires
`/h.js` → `track.js` and `/api/:path*` → `/api/index`.

1. Push this repo to GitHub (it is already pushed to
   `iasim666/hexa-admin-board`).
2. In Vercel: **Add New → Project**, import the repo, framework preset
   **Other** (no build command, output `/`).
3. Add the **Neon** integration to the project and keep `DATABASE_URL`
   (Neon pooled connection string) set as an environment variable. It is the
   only runtime secret — never commit it (`.env.local` is gitignored).
4. Deploy. Your dashboard is at `https://<project>.vercel.app`, and
   `https://<project>.vercel.app/h.js` is the tracking endpoint.

`server.py` / `hexa.db` stay for local use only: Vercel functions cannot
write a SQLite file, so the live API talks to Neon. After changing files,
push to `main` and Vercel redeploys automatically (or run
`vercel --prod` from the project folder).

## Workspace modules

- **Tools & Apps** — shows the real Tainywaw catalog snapshot (251 catalog tools: 54 Live, 65 Soon, 132 with no page link yet; checked 26 Dec 2026) plus any tools you add manually. The snapshot comes from the live pages at tainywaw.vercel.app/en; it is not demo data. Counts only change when the snapshot is refreshed.
- **Support** — shows real tickets from your form/helpdesk/API when connected. There are no sample tickets; new tickets appear only when they actually come in.
- **Billing** — shows the plan price/trial policy, but real status, payment method and invoices appear only after a billing account is connected. No demo checkout or fake invoices.

## Deploy (example: any Python host)

```bash
# on the server, in the folder with the 3 files:
python3 server.py            # listens on 0.0.0.0:$PORT (default 5173)
```

Point your domain/reverse-proxy (Caddy, Nginx, …) at that port. Done —
`https://your-domain/h.js` is now the tracking endpoint for all your sites.
Back up `hexa.db` to keep your history.

## What the tracking script captures

- Pageview per load: URL/path, title, referrer, UTM parameters
- Unique visitor & session IDs (generated in the browser, stored in
  localStorage/sessionStorage — no account or name is known)
- Time on page and max scroll depth (sent on page exit)
- Clicks: element text/tag and the section it belongs to
- Section views and time spent per section (add
  `data-hexa-section="Pricing"` etc. to label sections yourself)
- JavaScript errors (`window.onerror`, unhandled promise rejections) and
  failed API calls (HTTP 5xx / network failures via `fetch`)
- Feedback from the small “Feedback” button it adds to your site
  (`data-feedback="false"` on the script tag disables the button)
- Device, browser, OS, language, timezone (from the browser)

Your own code can also send events: `Hexa.track("signup_completed", {...})`
and `Hexa.feedback(5, "Great!", "email@example.com")`.

## API (same origin as the dashboard)

- `GET  /api/projects` · `POST /api/projects` · `DELETE /api/projects/<id>`
- `POST /api/projects/rotate` — new Tracking ID
- `POST /api/track` — ingestion endpoint used by `h.js` (CORS open)
- `GET  /api/projects/<id>/stats|visitors|engagement|errors|feedback|activity`
- `POST /api/feedback/resolve` · `POST /api/errors/resolve`
- `GET  /api/health`

Test events sent from the dashboard’s “Connect” page are stored with a test
flag: they show in **Activity** (marked Test) but are excluded from statistics.

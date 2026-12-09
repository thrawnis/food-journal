# Home-screen app (PWA) — server notes

Waypoint can be added to an iPhone/iPad home screen (Safari → Share → Add to
Home Screen) or installed from Chrome/Edge. There is no native app. User-facing
instructions are in the in-app Help page ("Waypoint on your home screen").

## Requirements on the server

- **HTTPS is required.** Service workers (and so the offline screen and update
  notice) only run on HTTPS (or `localhost`). Behind Cloudflare Tunnel or another
  TLS proxy, set `HTTPS_ENABLED=True` and `CSRF_TRUSTED_ORIGINS=https://your.host`.
- **Redeploy** with `./rebuild.sh` as usual. `collectstatic` runs in
  `entrypoint.sh`, which also produces the hashed icon/JS file names the service
  worker precaches.
- `PWA_ENABLED` (optional): defaults to on when `DEBUG=False` and off on the dev
  server (`DEBUG=True`), where it also removes any previously installed worker.

## Cache headers (already set by the app — keep them if a proxy is added)

| What | Header | Why |
| --- | --- | --- |
| `/sw.js` | `Cache-Control: no-cache` | Browsers must check for a new worker on every launch. Do not let a CDN cache it longer. |
| Pages (HTML) | `Cache-Control: private, no-cache` | Per-user data: never in a shared cache, always revalidated, so an old page can't stick after a deploy. |
| `/static/…` hashed files | WhiteNoise: 1 year, immutable | File names change when content changes. |
| `/offline/` | `no-store` | Preview of the offline screen only. |

If you put a CDN in front, it must not cache HTML or `/sw.js`, and must pass
`Cache-Control` through.

## What the service worker does — and never does

- Caches **only** same-origin files under `/static/` (icons, manifest, `pwa.js`).
- **Never** caches pages, API responses (`/api/…`), exports, photos (`/media/…`)
  or anything behind sign-in; those requests aren't even intercepted.
- When a page can't load because the server is unreachable, shows a built-in
  "Can't reach the server" screen (no user data in it).
- Each deploy changes the worker (`GIT_COMMIT`), so the old cache is deleted and
  the next page load is the new version. Open pages get an "Update available —
  Reload" notice; nothing reloads automatically.

Tests: `tracker/tests/test_pwa.py` (runs the Node tests in `tracker/tests/js/`
against the rendered worker when Node is installed).

## Icons

Generated from `tracker/static/icons/favicon.svg` by
`python scripts/generate_icons.py` (needs only Pillow). Re-run it if the logo
changes and commit the PNGs.

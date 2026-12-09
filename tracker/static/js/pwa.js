/*
 * Waypoint home-screen app (PWA) behaviour, loaded by base.html.
 *
 *   - registers the service worker (/sw.js), when enabled for this server
 *   - "Update available — reload" notice when a new version is deployed while
 *     the app is open (never reloads by itself; asks first if a form has
 *     unsaved changes)
 *   - "Add to Home Screen" hint in Safari on iPhone/iPad (dismissal kept in
 *     localStorage as a single flag, no user data)
 *   - privacy cover: hides the page while the app is in the background
 *   - links to other sites open in the browser instead of inside the app
 *
 * The decisions are plain functions (exported for the tests in
 * tracker/tests/js/); init() wires them to the page.
 */
(function (root) {
  'use strict';

  const INSTALL_DISMISSED_KEY = 'wp_install_dismissed';
  const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

  // ── Pure decisions (unit-tested) ──────────────────────────────────────

  /** iPhone, iPod or iPad — including iPadOS, which reports itself as a Mac. */
  function isIOSDevice(nav) {
    return /iPhone|iPad|iPod/.test(nav.userAgent || '')
      || (nav.platform === 'MacIntel' && (nav.maxTouchPoints || 0) > 1);
  }

  /** Running from the home screen rather than in a browser tab. */
  function isStandalone(win) {
    return (win.matchMedia && win.matchMedia('(display-mode: standalone)').matches)
      || win.navigator.standalone === true;
  }

  /** Which install hint to show: 'ios' (Share → Add to Home Screen), 'prompt'
   *  (wait for the browser's own install prompt), or null (none). */
  function installHintMode(env) {
    if (env.standalone || env.dismissed) return null;
    return env.ios ? 'ios' : 'prompt';
  }

  /** A link that leaves the site and should open in the browser. */
  function isExternalLink(href, origin) {
    let url;
    try { url = new URL(href, origin); } catch (e) { return false; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.origin !== origin;
  }

  /** Should a new service worker taking control show the update notice? Not
   *  on the very first install (there was no previous worker). */
  function shouldOfferUpdate(hadControllerAtLoad) {
    return !!hadControllerAtLoad;
  }

  function readFlag(storage, key) {
    try { return storage.getItem(key) === '1'; } catch (e) { return false; }
  }

  function writeFlag(storage, key) {
    try { storage.setItem(key, '1'); } catch (e) { /* private mode: fine */ }
  }

  // ── Unsaved-work tracking ─────────────────────────────────────────────
  // A form counts as having unsaved work once the user types or changes a
  // value in it, until it's submitted. Search boxes don't count.
  let dirty = false;
  function trackUnsavedWork(doc) {
    doc.addEventListener('input', (e) => {
      const el = e.target;
      if (!el || !el.form || el.type === 'search' || el.closest('dialog')) return;
      dirty = true;
    }, true);
    doc.addEventListener('submit', () => { dirty = false; }, true);
    doc.addEventListener('htmx:afterRequest', () => { dirty = false; });
  }

  // ── Service worker + update notice ────────────────────────────────────
  function registerServiceWorker(win, doc, cfg) {
    const sw = win.navigator.serviceWorker;
    if (!sw) return;
    if (!cfg.enabled) {
      // Dev server / tests: make sure no earlier worker keeps serving here.
      sw.getRegistrations().then((regs) => regs.forEach((r) => r.unregister())).catch(() => {});
      return;
    }
    sw.getRegistrations().then((regs) => regs.forEach((r) => {
      // Retire the old worker that was registered from /static/ (it could
      // only ever see /static/ requests).
      if (new URL(r.scope).pathname.startsWith(cfg.staticPrefix)) r.unregister();
    })).catch(() => {});

    const hadController = !!sw.controller;
    sw.addEventListener('controllerchange', () => {
      if (shouldOfferUpdate(hadController)) showUpdateNotice(win, doc);
    });

    sw.register(cfg.swUrl, { scope: '/' }).then((reg) => {
      // A home-screen app can sit open in the background for days and is
      // resumed rather than reloaded, so check for a new version on resume.
      let lastCheck = Date.now();
      doc.addEventListener('visibilitychange', () => {
        if (doc.visibilityState !== 'visible') return;
        if (Date.now() - lastCheck < UPDATE_CHECK_INTERVAL_MS) return;
        lastCheck = Date.now();
        reg.update().catch(() => {});
      });
    }).catch(() => {});
  }

  function showUpdateNotice(win, doc) {
    const el = doc.getElementById('update-notice');
    if (!el) return;
    el.hidden = false;
    doc.getElementById('update-dismiss').onclick = () => { el.hidden = true; };
    doc.getElementById('update-reload').onclick = async () => {
      if (dirty && win.wpDialog) {
        const ok = await win.wpDialog({
          title: 'Reload now?',
          message: "You have changes that haven't been saved yet. Reloading will lose them.",
          confirmText: 'Reload anyway', danger: true,
        });
        if (!ok) return;
      }
      win.location.reload();
    };
  }

  // ── Install hint ──────────────────────────────────────────────────────
  function setupInstallHint(win, doc) {
    const banner = doc.getElementById('install-banner');
    if (!banner) return;
    const mode = installHintMode({
      standalone: isStandalone(win),
      dismissed: readFlag(win.localStorage, INSTALL_DISMISSED_KEY),
      ios: isIOSDevice(win.navigator),
    });
    if (!mode) return;

    doc.getElementById('install-dismiss').addEventListener('click', () => {
      banner.classList.add('hidden');
      writeFlag(win.localStorage, INSTALL_DISMISSED_KEY);
    });

    if (mode === 'ios') {
      // iPhone/iPad have no install prompt API — installing is only via
      // Share → Add to Home Screen.
      doc.getElementById('install-text-ios').classList.remove('hidden');
      banner.classList.remove('hidden');
      return;
    }

    // Chrome/Edge/Android: offer the browser's own install prompt.
    win.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      const btn = doc.getElementById('install-btn');
      doc.getElementById('install-text-prompt').classList.remove('hidden');
      btn.classList.remove('hidden');
      banner.classList.remove('hidden');
      btn.addEventListener('click', async () => {
        e.prompt();
        await e.userChoice;
        banner.classList.add('hidden');
      }, { once: true });
    });
    win.addEventListener('appinstalled', () => banner.classList.add('hidden'));
  }

  // ── Privacy cover ─────────────────────────────────────────────────────
  // Covers the page while it's hidden (app switcher, another app on top) and
  // uncovers it when it's shown again. iOS may take its app-switcher
  // snapshot before this runs, so it's a best effort, not a guarantee.
  function setupPrivacyCover(win, doc) {
    const cover = doc.getElementById('privacy-cover');
    if (!cover) return;
    const show = () => { cover.hidden = false; };
    const hide = () => { cover.hidden = true; };
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'hidden') show(); else hide();
    });
    // Going into the back/forward cache: the stored page is covered too.
    win.addEventListener('pagehide', (e) => { if (e.persisted) show(); });
    win.addEventListener('pageshow', hide);
    win.addEventListener('focus', hide);
  }

  // ── External links ────────────────────────────────────────────────────
  // In the home-screen app, a link to another site would otherwise open
  // inside the app's own window. Send it to the browser instead.
  function setupExternalLinks(win, doc) {
    if (!isStandalone(win)) return;
    doc.addEventListener('click', (e) => {
      const a = e.target.closest && e.target.closest('a[href]');
      if (!a || a.target || a.hasAttribute('download')) return;
      if (!isExternalLink(a.getAttribute('href'), win.location.origin)) return;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }, true);
  }

  function init(cfg) {
    const win = root, doc = root.document;
    trackUnsavedWork(doc);
    registerServiceWorker(win, doc, cfg);
    setupInstallHint(win, doc);
    setupPrivacyCover(win, doc);
    setupExternalLinks(win, doc);
  }

  const api = {
    init, isIOSDevice, isStandalone, installHintMode, isExternalLink, shouldOfferUpdate,
    readFlag, writeFlag, INSTALL_DISMISSED_KEY,
    // Exposed for the tests:
    registerServiceWorker, showUpdateNotice, setupInstallHint, setupPrivacyCover,
    setupExternalLinks, trackUnsavedWork, _isDirty: () => dirty,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WaypointPWA = api;
})(typeof window !== 'undefined' ? window : globalThis);

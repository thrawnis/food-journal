// Client-side home-screen app logic (tracker/static/js/pwa.js): install hint,
// service-worker registration and the update notice, privacy cover, external
// links. Run through tracker/tests/test_pwa.py, or: node --test tracker/tests/js/*.test.*
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const pwa = require(path.join(__dirname, '..', '..', 'static', 'js', 'pwa.js'));

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';

// ── A minimal fake page ───────────────────────────────────────────────────
function el() {
  const classes = new Set();
  const handlers = {};
  return {
    hidden: false,
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    addEventListener: (t, fn) => { (handlers[t] = handlers[t] || []).push(fn); },
    fire: (t, e = {}) => (handlers[t] || []).forEach((fn) => fn(e)),
  };
}
function fakeTarget() {
  const handlers = {};
  return {
    addEventListener: (t, fn) => { (handlers[t] = handlers[t] || []).push(fn); },
    fire: (t, e = {}) => (handlers[t] || []).forEach((fn) => fn(e)),
  };
}
function page({ ua = IPHONE_UA, platform = 'iPhone', touch = 5, standalone = false, storage } = {}) {
  const ids = {};
  for (const id of ['install-banner', 'install-text-ios', 'install-text-prompt', 'install-btn',
    'install-dismiss', 'update-notice', 'update-reload', 'update-dismiss', 'privacy-cover']) {
    ids[id] = el();
  }
  ids['install-banner'].classList.add('hidden');
  ids['update-notice'].hidden = true;
  ids['privacy-cover'].hidden = true;
  const doc = Object.assign(fakeTarget(), {
    visibilityState: 'visible',
    getElementById: (id) => ids[id] || null,
  });
  const mem = {};
  const win = Object.assign(fakeTarget(), {
    document: doc,
    navigator: { userAgent: ua, platform, maxTouchPoints: touch, standalone },
    matchMedia: () => ({ matches: standalone }),
    localStorage: storage || {
      getItem: (k) => (k in mem ? mem[k] : null),
      setItem: (k, v) => { mem[k] = String(v); },
    },
    location: { origin: 'https://waypoint.example', reload: () => { win.reloaded = true; } },
    reloaded: false,
  });
  return { win, doc, ids, mem };
}

// ── Pure decisions ────────────────────────────────────────────────────────
test('detects iPhone, iPad (incl. iPadOS posing as a Mac), not desktop Mac', () => {
  assert.equal(pwa.isIOSDevice({ userAgent: IPHONE_UA, platform: 'iPhone', maxTouchPoints: 5 }), true);
  assert.equal(pwa.isIOSDevice({ userAgent: MAC_UA, platform: 'MacIntel', maxTouchPoints: 5 }), true);
  assert.equal(pwa.isIOSDevice({ userAgent: MAC_UA, platform: 'MacIntel', maxTouchPoints: 0 }), false);
});

test('install hint: iOS Safari only when not installed and not dismissed', () => {
  assert.equal(pwa.installHintMode({ ios: true, standalone: false, dismissed: false }), 'ios');
  assert.equal(pwa.installHintMode({ ios: true, standalone: true, dismissed: false }), null);
  assert.equal(pwa.installHintMode({ ios: true, standalone: false, dismissed: true }), null);
  assert.equal(pwa.installHintMode({ ios: false, standalone: false, dismissed: false }), 'prompt');
});

test('external links: other sites only, http(s) only', () => {
  const o = 'https://waypoint.example';
  assert.equal(pwa.isExternalLink('https://maps.google.com/?q=1', o), true);
  assert.equal(pwa.isExternalLink('/locations/1/', o), false);
  assert.equal(pwa.isExternalLink('https://waypoint.example/help/', o), false);
  assert.equal(pwa.isExternalLink('mailto:a@b.c', o), false);
  assert.equal(pwa.isExternalLink('tel:123', o), false);
});

test('update notice only when replacing an earlier worker', () => {
  assert.equal(pwa.shouldOfferUpdate(true), true);
  assert.equal(pwa.shouldOfferUpdate(false), false);
});

test('dismissal flag survives storage that throws (private mode)', () => {
  const broken = { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } };
  assert.equal(pwa.readFlag(broken, 'k'), false);
  assert.doesNotThrow(() => pwa.writeFlag(broken, 'k'));
});

// ── Install hint wiring ───────────────────────────────────────────────────
test('install hint shows in iPhone Safari and dismissal is remembered as a flag', () => {
  const p = page();
  pwa.setupInstallHint(p.win, p.doc);
  assert.equal(p.ids['install-banner'].classList.contains('hidden'), false);
  assert.equal(p.ids['install-text-ios'].classList.contains('hidden'), false);
  p.ids['install-dismiss'].fire('click');
  assert.equal(p.ids['install-banner'].classList.contains('hidden'), true);
  assert.deepEqual(p.mem, { [pwa.INSTALL_DISMISSED_KEY]: '1' }, 'stores only the flag');

  const again = page({ storage: p.win.localStorage });
  pwa.setupInstallHint(again.win, again.doc);
  assert.equal(again.ids['install-banner'].classList.contains('hidden'), true);
});

test('install hint stays hidden in the home-screen app', () => {
  const p = page({ standalone: true });
  pwa.setupInstallHint(p.win, p.doc);
  assert.equal(p.ids['install-banner'].classList.contains('hidden'), true);
});

// ── Service worker registration + update notice ───────────────────────────
function fakeServiceWorker({ controller }) {
  const sw = Object.assign(fakeTarget(), {
    controller,
    registered: null,
    unregistered: 0,
    getRegistrations: async () => [{ scope: 'https://waypoint.example/static/', unregister: () => { sw.unregistered++; } },
      { scope: 'https://waypoint.example/', unregister: () => { sw.unregistered++; } }],
    register: async (url, opts) => { sw.registered = { url, opts }; return { update: async () => {} }; },
  });
  return sw;
}
const CFG = { enabled: true, swUrl: '/sw.js', staticPrefix: '/static/' };
const tick = () => new Promise((r) => setImmediate(r));

test('registers /sw.js at the root and retires the old /static/ worker', async () => {
  const p = page();
  const sw = fakeServiceWorker({ controller: null });
  p.win.navigator.serviceWorker = sw;
  pwa.registerServiceWorker(p.win, p.doc, CFG);
  await tick();
  assert.deepEqual(sw.registered, { url: '/sw.js', opts: { scope: '/' } });
  assert.equal(sw.unregistered, 1);
});

test('disabled (dev server): registers nothing and removes any worker', async () => {
  const p = page();
  const sw = fakeServiceWorker({ controller: null });
  p.win.navigator.serviceWorker = sw;
  pwa.registerServiceWorker(p.win, p.doc, { ...CFG, enabled: false });
  await tick();
  assert.equal(sw.registered, null);
  assert.equal(sw.unregistered, 2);
});

test('first install shows no update notice', async () => {
  const p = page();
  const sw = fakeServiceWorker({ controller: null });
  p.win.navigator.serviceWorker = sw;
  pwa.registerServiceWorker(p.win, p.doc, CFG);
  sw.fire('controllerchange');
  assert.equal(p.ids['update-notice'].hidden, true);
});

test('a new version shows the notice; it never reloads by itself', async () => {
  const p = page();
  const sw = fakeServiceWorker({ controller: {} });
  p.win.navigator.serviceWorker = sw;
  pwa.registerServiceWorker(p.win, p.doc, CFG);
  sw.fire('controllerchange');
  assert.equal(p.ids['update-notice'].hidden, false);
  assert.equal(p.win.reloaded, false);
  p.ids['update-dismiss'].onclick();
  assert.equal(p.ids['update-notice'].hidden, true);
  assert.equal(p.win.reloaded, false);
});

test('Reload asks first when a form has unsaved changes', async () => {
  const p = page();
  pwa.trackUnsavedWork(p.doc);
  let asked = 0;
  p.win.wpDialog = async () => { asked++; return null; };   // user cancels
  pwa.showUpdateNotice(p.win, p.doc);
  p.doc.fire('input', { target: { form: {}, type: 'text', closest: () => null } });
  assert.equal(pwa._isDirty(), true);
  await p.ids['update-reload'].onclick();
  assert.equal(asked, 1);
  assert.equal(p.win.reloaded, false, 'cancelled: no reload');

  p.doc.fire('submit');
  assert.equal(pwa._isDirty(), false);
  await p.ids['update-reload'].onclick();
  assert.equal(asked, 1, 'nothing unsaved: no question');
  assert.equal(p.win.reloaded, true);
});

test('typing in a search box is not unsaved work', () => {
  const p = page();
  pwa.trackUnsavedWork(p.doc);
  p.doc.fire('submit');
  p.doc.fire('input', { target: { form: {}, type: 'search', closest: () => null } });
  assert.equal(pwa._isDirty(), false);
});

// ── Privacy cover ─────────────────────────────────────────────────────────
test('privacy cover hides the page while it is in the background', () => {
  const p = page();
  pwa.setupPrivacyCover(p.win, p.doc);
  const cover = p.ids['privacy-cover'];
  p.doc.visibilityState = 'hidden';
  p.doc.fire('visibilitychange');
  assert.equal(cover.hidden, false);
  p.doc.visibilityState = 'visible';
  p.doc.fire('visibilitychange');
  assert.equal(cover.hidden, true);
  p.win.fire('pagehide', { persisted: true });
  assert.equal(cover.hidden, false);
  p.win.fire('pageshow', { persisted: true });
  assert.equal(cover.hidden, true);
});

// ── External links ────────────────────────────────────────────────────────
function anchor(href, attrs = {}) {
  const a = { target: '', rel: '', getAttribute: (n) => (n === 'href' ? href : attrs[n]),
    hasAttribute: (n) => n in attrs };
  a.closest = () => a;
  return a;
}

test('in the home-screen app, links to other sites open in the browser', () => {
  const p = page({ standalone: true });
  pwa.setupExternalLinks(p.win, p.doc);
  const ext = anchor('https://www.google.com/maps');
  const own = anchor('/locations/3/');
  p.doc.fire('click', { target: ext });
  p.doc.fire('click', { target: own });
  assert.equal(ext.target, '_blank');
  assert.match(ext.rel, /noopener/);
  assert.equal(own.target, '');
});

test('in a browser tab, links are left as they are', () => {
  const p = page({ standalone: false });
  pwa.setupExternalLinks(p.win, p.doc);
  const ext = anchor('https://www.google.com/maps');
  p.doc.fire('click', { target: ext });
  assert.equal(ext.target, '');
});

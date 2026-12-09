// Service worker behaviour, run against the worker exactly as the server
// renders it. Run through tracker/tests/test_pwa.py (which renders /sw.js and
// passes its path in SW_PATH), or by hand:
//   SW_PATH=/path/to/rendered-sw.js node --test tracker/tests/js/*.test.*
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SW_PATH = process.env.SW_PATH;
const ORIGIN = 'https://waypoint.example';

function req(path, { method = 'GET', mode = 'cors', headers = {} } = {}) {
  return { url: new URL(path, ORIGIN).href, method, mode, headers: new Headers(headers) };
}

function loadWorker({ network } = {}) {
  const fetchCalls = [];
  const fetchImpl = async (r) => {
    const url = typeof r === 'string' ? new URL(r, ORIGIN).href : r.url;
    fetchCalls.push(url);
    const resp = await (network || (() => new Response('ok', { status: 200 })))(url);
    // Real same-origin responses are type "basic"; Node's are "default".
    Object.defineProperty(resp, 'type', { value: 'basic' });
    return resp;
  };
  const store = new Map();
  const keyOf = (r) => (typeof r === 'string' ? new URL(r, ORIGIN).href : r.url);
  const openCache = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const m = store.get(name);
    return {
      match: async (r) => (m.has(keyOf(r)) ? m.get(keyOf(r)).clone() : undefined),
      put: async (r, resp) => { m.set(keyOf(r), resp); },
      add: async (u) => {
        const resp = await fetchImpl(req(u));
        if (!resp.ok) throw new TypeError('bad status');
        m.set(keyOf(u), resp);
      },
    };
  };
  const caches = {
    open: async (name) => openCache(name),
    keys: async () => [...store.keys()],
    delete: async (name) => store.delete(name),
  };
  const listeners = {};
  const self = {
    location: new URL(ORIGIN + '/sw.js'),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  const src = fs.readFileSync(SW_PATH, 'utf8');
  const ctx = vm.createContext({ self, caches, fetch: fetchImpl, Response, Headers, URL, Promise });
  vm.runInContext(src, ctx);
  const consts = vm.runInContext('({ PRECACHE, STATIC_PREFIX, CACHE })', ctx);

  async function lifecycle(type) {
    let p;
    listeners[type]({ waitUntil: (x) => { p = x; } });
    await p;
  }
  /** Dispatch a fetch; resolves to the Response, or null if the worker left
   *  the request to the network untouched (no respondWith). */
  async function dispatch(r) {
    let responded = null;
    listeners.fetch({ request: r, respondWith: (x) => { responded = Promise.resolve(x); } });
    return responded ? await responded : null;
  }
  const cachedUrls = () => [...store.values()].flatMap((m) => [...m.keys()]);
  return { lifecycle, dispatch, store, cachedUrls, fetchCalls, consts };
}

test('SW_PATH is set', () => {
  assert.ok(SW_PATH, 'run via tracker/tests/test_pwa.py, or set SW_PATH');
});

test('precache list holds only static files', () => {
  const { consts } = loadWorker();
  assert.ok(consts.PRECACHE.length > 0);
  for (const u of consts.PRECACHE) {
    assert.ok(u.startsWith(consts.STATIC_PREFIX), `${u} is not a static file`);
    assert.doesNotMatch(u, /\/(api|media|accounts|admin|export)\//);
  }
});

test('install precaches the static files, and survives a missing one', async () => {
  const w = loadWorker({
    network: (url) => new Response('', { status: url.includes('favicon') ? 404 : 200 }),
  });
  await w.lifecycle('install');
  const cached = w.cachedUrls();
  assert.ok(cached.length >= w.consts.PRECACHE.length - 1);
  assert.ok(cached.every((u) => new URL(u).pathname.startsWith(w.consts.STATIC_PREFIX)));
});

test('activate deletes caches from older versions', async () => {
  const w = loadWorker();
  w.store.set('waypoint-static-old', new Map([['x', new Response('')]]));
  await w.lifecycle('install');
  await w.lifecycle('activate');
  assert.deepEqual([...w.store.keys()], [w.consts.CACHE]);
});

for (const path of [
  '/api/osm/search/?q=coffee',
  '/api/geoip/',
  '/api/locations/check-duplicate/?name=x',
  '/locations/geojson/',
  '/media/photos/2026/secret.jpg',
  '/export/?format=csv',
  '/accounts/login/passkey/options/',
]) {
  test(`never handles or caches ${path}`, async () => {
    const w = loadWorker();
    const resp = await w.dispatch(req(path));
    assert.equal(resp, null, 'should go straight to the network');
    assert.deepEqual(w.cachedUrls(), []);
  });
}

test('pages come from the network and are never cached', async () => {
  const w = loadWorker({ network: () => new Response('<p>my private notes</p>', { status: 200 }) });
  const resp = await w.dispatch(req('/locations/5/', { mode: 'navigate' }));
  assert.equal(await resp.text(), '<p>my private notes</p>');
  assert.deepEqual(w.cachedUrls(), []);
});

test('a server error page is passed through, not replaced', async () => {
  const w = loadWorker({ network: () => new Response('Server Error', { status: 500 }) });
  const resp = await w.dispatch(req('/', { mode: 'navigate' }));
  assert.equal(resp.status, 500);
});

test('unreachable server shows the offline screen', async () => {
  const w = loadWorker({ network: () => { throw new TypeError('Failed to fetch'); } });
  const resp = await w.dispatch(req('/collections/', { mode: 'navigate' }));
  assert.equal(resp.status, 503);
  assert.match(resp.headers.get('Content-Type'), /text\/html/);
  const html = await resp.text();
  assert.match(html, /Can(’|'|&#x27;)t reach the server/);
  assert.match(html, /Try again/);
});

test('static files are cached and then served from the cache', async () => {
  const w = loadWorker({ network: () => new Response('body{}', { status: 200 }) });
  const path = w.consts.STATIC_PREFIX + 'css/app.abc123.css';
  const first = await w.dispatch(req(path));
  assert.equal(await first.text(), 'body{}');
  const callsAfterFirst = w.fetchCalls.length;
  const second = await w.dispatch(req(path));
  assert.equal(await second.text(), 'body{}');
  assert.equal(w.fetchCalls.length, callsAfterFirst, 'second load should not hit the network');
});

test('failed static responses are not cached', async () => {
  const w = loadWorker({ network: () => new Response('nope', { status: 404 }) });
  await w.dispatch(req(w.consts.STATIC_PREFIX + 'missing.js'));
  assert.deepEqual(w.cachedUrls(), []);
});

test('non-GET, range and cross-origin requests are left alone', async () => {
  const w = loadWorker();
  const sp = w.consts.STATIC_PREFIX;
  assert.equal(await w.dispatch(req(sp + 'x.js', { method: 'POST' })), null);
  assert.equal(await w.dispatch(req(sp + 'x.mp4', { headers: { range: 'bytes=0-' } })), null);
  assert.equal(await w.dispatch(req('https://cdn.example.com' + sp + 'x.js')), null);
  assert.equal(await w.dispatch(req('https://unpkg.com/htmx.org')), null);
  assert.deepEqual(w.cachedUrls(), []);
});

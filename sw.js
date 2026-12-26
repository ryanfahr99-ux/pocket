/* The phone's copy: the service worker. It keeps the encrypted blobs (Cache Storage) and the key and a small state record
   (IndexedDB), decrypts in memory only, and answers the app's page from that memory:
     - a navigation to the site's own address: the app's index.html (with its policy as real headers) once a copy is here,
       else the loader;
     - any same-origin path the app's files have ('/js/app.js', '/fonts/…', '/phone/server.js', '/phone/data.sqlite',
       '/phone/head.json'), at the root or under the site's address; a path of the app's part ('/vendor/three/…', round 15)
       from the part's own blob, brought and unpacked at the first need of it;
     - '/api/…': 503, never the host; any other path outside the site's address: 404, never the host.
   Every answer it builds carries Cache-Control: no-store. Sync: meta.json?t=<now> with no-store; new hashes are downloaded,
   checked (hash, decryption, the head) and switched to in one write; a changed key id or a removed site wipes the copy.
   Round 15:
     - the state record { keyId, app, data, appSeq, dataSeq, publishedAt } may carry a `next` of the same shape: a newer copy
       that came while the app is open. The open page goes on getting the files of the copy it was drawn from (its modules,
       its database, also when this worker is stopped and starts again); the next opening or reload takes `next`;
     - a blob is had when it is kept AND opens, not when its hash is the known one: whatever the phone deleted comes again;
     - a download with no byte for STALL_MS is dropped, so a later press or opening starts a new one;
     - what the page keeps in memory only (its scrolls, its open parts) crosses a reload through this worker's memory. */
importScripts('core.js?15');

var SCOPE = self.registration.scope;
var SCOPE_PATH = new URL(SCOPE).pathname;
var CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
var VIEW_ONLY = 'כאן אפשר רק לצפות. שינויים עושים במחשב.';
var OFFLINE_PAGE = '<!doctype html><html lang="he" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>הכספים שלי</title><p>אין חיבור לאינטרנט. כדאי לנסות שוב כשיש חיבור.</p></html>';

// A first worker starts at once (there is none before it). One of a newer version waits until the page asks ('take', below):
// a page that is loading as its worker is replaced can be left with none, its every file asked of the host, which has none.
// (as this worker takes over, the one before it may still be ending a sync of its own, and writes the state after it was
// read here: for the first half minute the state is read each time it is asked for)
var STEADY_MS = 30000;
var steadyAt = 0;
self.addEventListener('activate', function (e) {
  steadyAt = Date.now() + STEADY_MS;
  e.waitUntil(self.clients.claim());
});

// ----- what is open in memory ---------------------------------------------------------------------------------------
var keyMemo = null;
var stateMemo = null;
var opened = new Map();

function forget() {
  keyMemo = null;
  stateMemo = null;
  opened.clear();
}
// (a read that failed is not remembered: the next one tries again)
function keyNow() {
  if (!keyMemo) {
    keyMemo = FNP.get('key');
    keyMemo.catch(function () { keyMemo = null; });
  }
  return keyMemo;
}
function stateNow() {
  if (!stateMemo || Date.now() < steadyAt) {
    stateMemo = FNP.get('state');
    stateMemo.catch(function () { stateMemo = null; });
  }
  return stateMemo;
}
var LETTER = { app: 'a', data: 'd', part: 'p' };
var blobUrl = function (kind, h) { return SCOPE + LETTER[kind] + '-' + h + '.bin'; };
/** The bytes of a kept blob, or null. */
async function keptBytes(kind, h) {
  var hit = await (await caches.open(FNP.BLOBS)).match(blobUrl(kind, h));
  return hit ? new Uint8Array(await hit.arrayBuffer()) : null;
}

/** The files of a kept blob, decrypted in memory (one piece of work per blob, whoever asks). */
function openedFiles(kind, h) {
  var id = kind + h;
  if (!opened.has(id)) {
    var work = (async function () {
      var key = await keyNow();
      var bytes = await keptBytes(kind, h);
      if (!key || !bytes) throw new Error('missing');
      return FNP.openBlob(key, kind, bytes);
    })();
    work.catch(function () { opened.delete(id); });
    opened.set(id, work);
  }
  return opened.get(id);
}

/** [app files, data files] of the copy held, or null when there is none (or it does not open). */
async function copyNow(again) {
  var st = await stateNow();
  if (!st || st.wiped || !st.app || !st.data) return null;
  try {
    return await Promise.all([openedFiles('app', st.app), openedFiles('data', st.data)]);
  } catch (e) {
    if (again) return null;
    // (another worker may have put a newer copy in its place meanwhile: the state as it is written now)
    stateMemo = null;
    return copyNow(true);
  }
}

/** A blob is had when it is kept and it opens (both: what is open in memory only is gone with this worker). */
async function have(kind, h) {
  if (!h) return false;
  try {
    if (!(await (await caches.open(FNP.BLOBS)).match(blobUrl(kind, h)))) return false;
    await openedFiles(kind, h);
    return true;
  } catch (e) {
    return false;
  }
}

/** The parts the app's pack names: [{ h, n, files }] (an app of before round 15 names none). */
function partsOf(appFiles) {
  var f = appFiles && appFiles.get('/phone/parts.json');
  try {
    return f ? JSON.parse(new TextDecoder().decode(f.body)) : [];
  } catch (e) {
    return [];
  }
}

/** A file of the app's part: from its blob, brought from the site the first time. null when it cannot be had now. */
async function partFile(appFiles, rel) {
  var part = partsOf(appFiles).filter(function (p) { return p.files.indexOf(rel) >= 0; })[0];
  if (!part) return null;
  try {
    if (!(await have('part', part.h))) await bring('part', part, function () {});
    return (await openedFiles('part', part.h)).get(rel) || null;
  } catch (e) {
    return null;
  }
}

/** Keeps the parts of the copy shown, so they are there without a connection too (the page asks once its first screen stands). */
async function keepParts() {
  var copy = await copyNow();
  if (!copy) return { state: 'none' };
  var parts = partsOf(copy[0]);
  for (var i = 0; i < parts.length; i += 1) if (!(await keptBytes('part', parts[i].h))) await bring('part', parts[i], function () {});
  return { state: 'kept', parts: parts.length };
}

/** The state is read, judged and written by one at a time (nothing in here waits on the network). */
var turn = Promise.resolve();
function alone(fn) {
  var mine = turn.then(fn);
  turn = mine.catch(function () {});
  return mine;
}

/** A newer copy that waits (state.next) takes the place of the one held, in one write; only blobs that open are taken. */
function takeNext() {
  return alone(async function () {
    var st = await stateNow();
    if (!st || st.wiped || !st.next) return;
    var good = (await have('app', st.next.app)) && (await have('data', st.next.data));
    await commit(good ? Object.assign({ keyId: st.keyId }, st.next) : Object.assign({}, st, { next: undefined }));
  }).catch(function () {});
}

/** Writes the state and drops every kept and opened blob it does not name (the parts its copies name stay). In alone() only. */
async function commit(next) {
  if (!next.next) delete next.next;
  await FNP.put({ state: next });
  stateMemo = Promise.resolve(next);
  var ids = [];
  var all = [next].concat(next.next ? [next.next] : []);
  for (var i = 0; i < all.length; i += 1) {
    ids.push(['app', all[i].app], ['data', all[i].data]);
    var app = await openedFiles('app', all[i].app).catch(function () { return null; });
    partsOf(app).forEach(function (p) { ids.push(['part', p.h]); });
  }
  var urls = ids.map(function (x) { return blobUrl(x[0], x[1]); });
  var names = ids.map(function (x) { return x[0] + x[1]; });
  var c = await caches.open(FNP.BLOBS);
  (await c.keys()).forEach(function (r) { if (urls.indexOf(r.url) < 0) c.delete(r); });
  Array.from(opened.keys()).forEach(function (id) { if (names.indexOf(id) < 0) opened.delete(id); });
}

/** What the page that is about to load again keeps in memory only ({ local, session }: pairs), for the page after it. */
var carried = null;
var CARRY_MS = 20000;
function withCarried(page) {
  var c = carried;
  carried = null;
  if (!c || Date.now() - c.at > CARRY_MS) return page;
  var json = JSON.stringify(c.memory).replace(/</g, '\\u003c');
  var html = new TextDecoder().decode(page.body).replace('</head>', function (end) { return '<script type="application/json" id="phone-carried">' + json + '</script>' + end; });
  return { type: page.type, body: new TextEncoder().encode(html) };
}

function built(f, extra) {
  var h = { 'Content-Type': f.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  for (var k in extra || {}) h[k] = extra[k];
  return new Response(f.body, { status: 200, headers: h });
}
function plain(status, text, type) {
  return new Response(text, { status: status, headers: { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// ----- answering ----------------------------------------------------------------------------------------------------
self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith(answer(e.request, url));
});

/** The only in-scope paths a page may ask the host for: the loader's own public files. (The worker's own requests for
    meta.json and the blobs do not pass through here.) Anything else in scope is answered here, never by the host. */
var PUBLIC = ['/', '/index.html', '/boot.js', '/core.js', '/sw.js', '/boot.css', '/icon-180.png', '/icon-167.png', '/icon-152.png', '/icon-512.png'];
// By its own address: nothing of the page's request (a query, a header) goes to the host.
function hostFetch(req, rel) {
  return fetch(SCOPE + rel.slice(1), { method: req.method, cache: req.cache === 'only-if-cached' ? 'default' : req.cache });
}

function toHost(req, rel) {
  if (PUBLIC.indexOf(rel) < 0) return plain(404, 'Not Found');
  return hostFetch(req, rel);
}

async function answer(req, url) {
  var p = url.pathname;
  if (p + '/' === SCOPE_PATH) p = SCOPE_PATH;
  var inScope = p.indexOf(SCOPE_PATH) === 0;
  var rel = inScope ? '/' + p.slice(SCOPE_PATH.length) : p;
  if (rel.indexOf('/api/') === 0 || p.indexOf('/api/') === 0) return plain(503, JSON.stringify({ error: VIEW_ONLY }), 'application/json; charset=utf-8');
  if (req.method !== 'GET' && req.method !== 'HEAD') return plain(405, 'Method Not Allowed');
  if (req.mode === 'navigate') {
    if (!inScope) return plain(404, 'Not Found');
    if (rel === '/' || rel === '/index.html') {
      await takeNext();
      var copy = await copyNow();
      var page = copy && copy[0].get('/index.html');
      if (page) {
        return built(withCarried(page), {
          'Content-Security-Policy': CSP,
          'Referrer-Policy': 'no-referrer',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
        });
      }
      try {
        return await hostFetch(req, rel);
      } catch (err) {
        return plain(503, OFFLINE_PAGE, 'text/html; charset=utf-8');
      }
    }
    return toHost(req, rel);
  }
  if (rel !== '/index.html') {
    var files = await copyNow();
    if (files) {
      var f = files[0].get(rel) || files[1].get(rel) || (await partFile(files[0], rel));
      // (a script may be a worker's, which goes by the policy of its own answer; on a module of the page it means nothing)
      if (f) return built(f, /\.m?js$/.test(rel) ? { 'Content-Security-Policy': CSP } : null);
    }
  }
  if (!inScope) return plain(404, 'Not Found');
  return toHost(req, rel);
}

// ----- syncing ------------------------------------------------------------------------------------------------------
/** A request with no byte for this long is dropped (a network that fell away without saying so), and what waits on it ends. */
var STALL_MS = 20000;
/** fetch() that is dropped STALL_MS after its last sign of life: `use(res, alive)` calls alive() at every one. */
async function fetchAlive(url, init, use) {
  var gone = new AbortController();
  var timer = 0;
  var fail = null;
  var stalled = new Promise(function (_, reject) { fail = reject; });
  var alive = function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      gone.abort();
      fail(new Error('stalled'));
    }, STALL_MS);
  };
  alive();
  try {
    // (the race: a browser that does not end a read it was told to abort does not hold the rest)
    return await Promise.race([stalled, fetch(url, Object.assign({ signal: gone.signal }, init)).then(function (res) { alive(); return use(res, alive); })]);
  } catch (e) {
    gone.abort();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function readAll(res, alive, progress) {
  if (!res.ok) throw new Error('download');
  var chunks = [];
  var got = 0;
  if (res.body && res.body.getReader) {
    var reader = res.body.getReader();
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      alive();
      chunks.push(r.value);
      got += r.value.length;
      progress(got);
    }
  } else {
    var all = new Uint8Array(await res.arrayBuffer());
    chunks.push(all);
    got = all.length;
  }
  var bytes = new Uint8Array(got);
  var at = 0;
  chunks.forEach(function (c) { bytes.set(c, at); at += c.length; });
  return bytes;
}

/**
 * The blob { h, n } of the site, kept: from what is kept already when its bytes are whole (a sync cut off after one of its
 * two blobs goes on from there), else downloaded; checked by its hash either way. One download of a blob at a time.
 */
var bringing = new Map();
function bring(kind, blob, progress) {
  var id = kind + blob.h;
  var work = bringing.get(id);
  if (!work) {
    work = (async function () {
      var kept = await keptBytes(kind, blob.h);
      if (kept && (await FNP.sha256hex(kept)) === blob.h) return kept;
      var bytes = await fetchAlive(blobUrl(kind, blob.h), kept ? { cache: 'reload' } : {}, function (res, alive) { return readAll(res, alive, function (n) { progress(n); }); });
      if ((await FNP.sha256hex(bytes)) !== blob.h) {
        // (what a cache between here and the site kept wrong is not asked for again)
        bytes = await fetchAlive(blobUrl(kind, blob.h), { cache: 'reload' }, function (res, alive) { return readAll(res, alive, function (n) { progress(n); }); });
        if ((await FNP.sha256hex(bytes)) !== blob.h) throw new Error('hash');
      }
      opened.delete(id);
      await (await caches.open(FNP.BLOBS)).put(blobUrl(kind, blob.h), new Response(bytes));
      return bytes;
    })();
    bringing.set(id, work);
    var over = function () { bringing.delete(id); };
    work.then(over, over);
  }
  return work;
}

async function wipeAll(reason) {
  forget();
  await FNP.wipe(reason);
  var all = await self.clients.matchAll({ includeUncontrolled: true });
  all.forEach(function (c) { c.postMessage({ type: 'wiped', reason: reason }); });
}

async function readMeta() {
  var res;
  var text = '';
  try {
    text = await fetchAlive(SCOPE + 'meta.json?t=' + Date.now(), { cache: 'no-store' }, function (r) { res = r; return r.text(); });
  } catch (e) {
    return { state: 'offline' };
  }
  // (a missing meta.json is "nothing to check now", never a removal: a host can answer 404 for a moment)
  if (res.status === 404 || res.status === 410) return { state: 'unavailable' };
  if (!res.ok) return { state: 'unavailable' };
  var meta;
  try {
    meta = JSON.parse(text);
  } catch (e) {
    return { state: 'unavailable' };
  }
  // Only a well-formed meta.json wipes: { v: 1, revoked: true }, or one under another key id (doSync).
  if (meta && meta.v === 1 && meta.revoked === true) return { state: 'revoked' };
  if (!meta || meta.v !== 1 || typeof meta.keyId !== 'string' || !meta.app || !meta.data || !FNP.HASH.test(meta.app.h) || !FNP.HASH.test(meta.data.h)) return { state: 'unavailable' };
  return { state: 'ok', meta: meta };
}

// One sync at a time; whoever asks while it runs waits for the same one, and sees its progress too.
var syncing = null;
var watching = new Set();
function sync(progress) {
  if (progress) watching.add(progress);
  if (!syncing) {
    syncing = doSync(function (done, total) { watching.forEach(function (w) { w(done, total); }); }).finally(function () {
      syncing = null;
      watching.clear();
    });
  }
  return syncing;
}

async function doSync(progress) {
  var key = await keyNow();
  var st = await stateNow();
  if (!key || !st || st.wiped) return { state: 'none' };
  var m = await readMeta();
  if (m.state === 'revoked') {
    await wipeAll('revoked');
    return { state: 'wiped', reason: 'revoked' };
  }
  if (m.state !== 'ok') return { state: m.state, publishedAt: st.publishedAt || null };
  var meta = m.meta;
  if (meta.keyId !== st.keyId) {
    await wipeAll('key-changed');
    return { state: 'wiped', reason: 'key-changed' };
  }
  var haveApp = await have('app', meta.app.h);
  var haveData = await have('data', meta.data.h);
  if (haveApp && haveData && meta.app.h === st.app && meta.data.h === st.data && !st.next) return { state: 'current', publishedAt: st.publishedAt };
  var ends = null;
  try {
    var got = [0, 0];
    var total = (haveApp ? 0 : meta.app.n) + (haveData ? 0 : meta.data.n);
    var on = function (i) { return function (n) { got[i] = n; progress(got[0] + got[1], total); }; };
    if (total) progress(0, total);
    // (both at once; each ends by itself, well or not, before the sync does)
    ends = await Promise.allSettled([haveApp ? null : bring('app', meta.app, on(0)), haveData ? null : bring('data', meta.data, on(1))]);
    if (ends[0].status === 'rejected' || ends[1].status === 'rejected') throw new Error('download');
    // checked before anything is switched: each opens with the key, the app has its page, the data its head and database
    var appFiles = await openedFiles('app', meta.app.h);
    var dataFiles = await openedFiles('data', meta.data.h);
    if (!appFiles.get('/index.html')) throw new Error('app');
    // Never backwards, by the publisher's order (seq), not by its clock: under the same key id a pack of a lower order than
    // the one held is ignored, app or data.
    var seqFile = appFiles.get('/phone/seq.json');
    var appSeq = seqFile ? JSON.parse(new TextDecoder().decode(seqFile.body)).seq : 0;
    if (typeof appSeq !== 'number') throw new Error('app');
    var head = JSON.parse(new TextDecoder().decode(dataFiles.get('/phone/head.json').body));
    if (typeof head.publishedAt !== 'string' || typeof head.seq !== 'number' || !dataFiles.get('/phone/data.sqlite')) throw new Error('data');
    return await alone(async function () {
      // (as it is now: the page may have been loaded again, or the phone disconnected, while the blobs came)
      st = await stateNow();
      if (!st || st.wiped || st.keyId !== meta.keyId) return { state: 'none' };
      // Is the copy held whole? A blob of it may be gone from the phone while the site moved on, or went back.
      var whole = (await have('app', st.app)) && (await have('data', st.data));
      if (appSeq < (st.appSeq || 0) || head.seq < (st.dataSeq || 0)) {
        await commit(st);
        return { state: whole ? 'current' : 'error', publishedAt: st.publishedAt, older: true };
      }
      // (nor behind the one that waits already)
      if (st.next && (appSeq < (st.next.appSeq || 0) || head.seq < (st.next.dataSeq || 0))) {
        await commit(st);
        return { state: 'current', publishedAt: st.publishedAt, next: true, older: true };
      }
      if (meta.app.h === st.app && meta.data.h === st.data) {
        // (the same copy: what was missing of it is back)
        await commit(Object.assign({}, st, { next: undefined }));
        return { state: 'current', publishedAt: st.publishedAt };
      }
      // (brought already, and waits for the next opening)
      if (whole && st.next && meta.app.h === st.next.app && meta.data.h === st.next.data) return { state: 'current', publishedAt: st.publishedAt, next: true };
      var next = { app: meta.app.h, data: meta.data.h, appSeq: appSeq, dataSeq: head.seq, publishedAt: head.publishedAt };
      // An app that is open keeps the copy it was drawn from until it is opened or loaded again (takeNext).
      await commit(whole ? Object.assign({}, st, { next: next }) : Object.assign({ keyId: st.keyId }, next));
      var all = await self.clients.matchAll();
      all.forEach(function (cl) { cl.postMessage({ type: 'updated', publishedAt: head.publishedAt, waits: whole }); });
      return { state: 'updated', publishedAt: head.publishedAt, waits: whole };
    });
  } catch (e) {
    // A blob that came whole but does not open, or holds the wrong thing, is not kept. One that came while the other did
    // not stays: the next sync goes on from it.
    if (ends && ends[0].status === 'fulfilled' && ends[1].status === 'fulfilled') await alone(async function () { await commit(await stateNow()); }).catch(function () {});
    return { state: 'error', publishedAt: (st && st.publishedAt) || null };
  }
}

/** The code typed or brought in the address: checked against the site's key id before it is kept. */
async function connect(code, progress) {
  var secret = FNP.parseCode(code);
  if (!secret) return { state: 'bad-code' };
  var k = await FNP.keysOf(secret);
  var st = await stateNow();
  if (st && !st.wiped && st.keyId === k.keyId) {
    // (the key alone may be gone from the phone while the record stayed)
    if (!(await keyNow())) {
      await FNP.put({ key: k.key });
      forget();
    }
    return sync(progress);
  }
  var m = await readMeta();
  if (m.state === 'revoked' || m.state === 'unavailable') return { state: 'no-site' };
  if (m.state !== 'ok') return { state: m.state };
  if (m.meta.keyId !== k.keyId) return { state: 'wrong-code' };
  forget();
  await FNP.wipe(null);
  await FNP.put({ key: k.key, state: { keyId: k.keyId, app: null, data: null, publishedAt: null } });
  forget();
  return sync(progress);
}

/** 'ready': the copy opens; 'has-key': connected, but the copy (or a part of it) is not on the phone: a sync brings it. */
async function status() {
  var st = await stateNow();
  if (st && st.wiped) return { state: 'none', reason: st.wiped };
  // The phone may delete either store by itself. Without the key nothing opens: the code is typed again, and the page says so.
  if (!st || !(await keyNow())) return { state: 'none', reason: st || (await caches.has(FNP.BLOBS)) ? 'key-lost' : undefined };
  return { state: (await copyNow()) ? 'ready' : 'has-key', publishedAt: st.publishedAt || null };
}

self.addEventListener('message', function (e) {
  var port = e.ports && e.ports[0];
  if (e.data && e.data.type === 'take') return void e.waitUntil(self.skipWaiting());
  if (!port || !e.data) return;
  var progress = function (done, total) { port.postMessage({ type: 'progress', done: done, total: total }); };
  if (e.data.type === 'carry') carried = { at: Date.now(), memory: e.data.memory };
  var work = e.data.type === 'connect' ? connect(e.data.code, progress) : e.data.type === 'sync' ? sync(progress) : e.data.type === 'parts' ? keepParts() : status();
  e.waitUntil(
    work.then(
      function (r) { port.postMessage({ type: 'done', result: r }); },
      function () { port.postMessage({ type: 'done', result: { state: 'error' } }); }
    )
  );
});

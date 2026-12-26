/* The phone's copy: the loader page. Written plainly (no newer syntax) so that an old iPhone reads it and says it needs an
   update instead of showing a blank page.
   1. What the phone needs: a service worker, WebCrypto with HKDF and AES-GCM, IndexedDB, WebAssembly, DecompressionStream
      and regex lookbehind (iOS 16.4 or later). Missing: one plain sentence.
   2. In Safari (not opened from the home screen): only the steps to add it to the home screen. Nothing is stored, nothing
      is registered, the address is left as it is.
   3. Opened from the home screen: the code the owner types is handed to the worker (sw.js), which checks it against the
      site, keeps the key, and brings the first copy; then the page reloads into the app.
   4. Round 15: a phone that is connected but whose copy is not here (the first download was cut, the phone deleted what it
      kept) brings it by itself, without the code; what did not work says so, with "לנסות שוב". Nothing waits for ever.
   The key never travels in an address: anything after the page's own address (a fragment, a query) is removed from the
   address at once, in Safari too, and never read. */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var WORDS = {
    badCode: 'הקוד צריך להכיל 32 תווים, אותיות באנגלית וספרות.',
    wrongCode: 'הקוד לא מתאים לעותק. כדאי לבדוק אותו ולנסות שוב.',
    offline: 'אין חיבור לאינטרנט. בחיבור הראשון צריך אינטרנט.',
    noSite: 'העותק עוד לא פורסם מהמחשב, או שנמחק מהאינטרנט.',
    failed: 'העותק לא נפתח. אפשר לנסות שוב.',
    keyChanged: 'המפתח הוחלף במחשב, ולכן העותק נמחק מהטלפון. כדי לחבר שוב מקלידים את הקוד החדש.',
    revoked: 'העותק נמחק מהאינטרנט, ולכן נמחק גם מהטלפון.',
    keyLost: 'הטלפון מחק את מה ששמר, ולכן צריך לחבר אותו שוב. מקלידים את קוד החיבור.',
    noNet: 'אין חיבור לאינטרנט, והעותק עוד לא ירד לטלפון.',
    stopped: 'ההורדה לא הסתיימה. כדאי לבדוק את החיבור לאינטרנט ולנסות שוב.',
    retry: 'לנסות שוב',
    downloading: 'מוריד את העותק…',
    opening: 'פותח את העותק…',
  };
  /** No sign of life from the worker for this long (it ends a silent download by itself after 20 s): given up on. */
  var LOST_MS = 35000;

  function show(id) {
    ['wait', 'old', 'steps', 'code-form', 'progress', 'again'].forEach(function (x) { if ($(x)) $(x).hidden = x !== id; });
  }

  /** What went wrong, and "לנסות שוב". (Made here: a page kept from before round 15 has no place for it.) */
  function again(text) {
    var box = $('again');
    if (!box) {
      box = document.createElement('section');
      box.id = 'again';
      var p = document.createElement('p');
      p.id = 'again-text';
      p.setAttribute('role', 'status');
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = WORDS.retry;
      b.addEventListener('click', function () {
        tries(0);
        bring();
      });
      box.appendChild(p);
      box.appendChild(b);
      $('progress').parentNode.appendChild(box);
    }
    show('again');
    $('again-text').textContent = text;
    takeWorker();
  }

  /** The worker of a newer version, which waits while pages load (sw.js), takes over now: it may do better. */
  function takeWorker() {
    navigator.serviceWorker.getRegistration().then(function (reg) {
      var take = function () { if (reg && reg.waiting) reg.waiting.postMessage({ type: 'take' }); };
      if (reg && reg.installing) reg.installing.addEventListener('statechange', take);
      take();
    }).catch(function () {});
  }

  /** How many times in a row this page brought the copy and loaded again, only to be the loader still: two, then it asks. */
  function tries(set) {
    var st = history.state;
    var n = (st && st.fnpTries) || 0;
    if (set !== undefined) history.replaceState({ fnpTries: set }, '');
    return n;
  }

  function hasLookbehind() {
    try {
      return new RegExp('(?<=a)b').test('ab');
    } catch (e) {
      return false;
    }
  }

  /** Resolves true when the phone has all it needs (nothing is stored to find out). */
  function capable() {
    if (!('serviceWorker' in navigator) || typeof indexedDB === 'undefined' || typeof WebAssembly !== 'object' || typeof DecompressionStream !== 'function' || typeof Promise !== 'function' || !hasLookbehind()) return Promise.resolve(false);
    if (!window.crypto || !crypto.subtle) return Promise.resolve(false);
    try {
      var salt = new Uint8Array(4);
      return crypto.subtle
        .importKey('raw', new Uint8Array(20), 'HKDF', false, ['deriveKey'])
        .then(function (base) {
          return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: salt }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
        })
        .then(function () { return true; }, function () { return false; });
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function standalone() {
    return navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  }

  /** One request to the worker; `onProgress(done, total)` while it downloads. */
  function ask(worker, message, onProgress) {
    return new Promise(function (resolve) {
      var ch = new MessageChannel();
      var timer = 0;
      var alive = function () {
        clearTimeout(timer);
        timer = setTimeout(function () { resolve({ state: 'error' }); }, LOST_MS);
      };
      ch.port1.onmessage = function (e) {
        alive();
        if (e.data && e.data.type === 'progress') return onProgress && onProgress(e.data.done, e.data.total);
        if (e.data && e.data.type === 'done') {
          clearTimeout(timer);
          resolve(e.data.result || { state: 'error' });
        }
      };
      alive();
      worker.postMessage(message, [ch.port2]);
    });
  }

  function progress(done, total) {
    show('progress');
    var pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    $('progress-text').textContent = pct >= 100 ? WORDS.opening : WORDS.downloading + ' ' + pct + '%';
    $('progress-bar').value = pct;
  }

  function codeForm(text) {
    show('code-form');
    $('said').textContent = text || '';
  }

  function after(result) {
    var s = result && result.state;
    if (s === 'updated' || s === 'current') {
      $('progress-text').textContent = WORDS.opening;
      tries(tries() + 1);
      location.reload();
      return;
    }
    if (s === 'wiped') return codeForm(result.reason === 'revoked' ? WORDS.revoked : WORDS.keyChanged);
    if (s === 'bad-code') return codeForm(WORDS.badCode);
    if (s === 'wrong-code') return codeForm(WORDS.wrongCode);
    // The rest is not the code's fault. A phone that is connected already asks for no code again: it tries again.
    var asked = function (st) {
      if (st.state === 'has-key' || st.state === 'ready') return again(s === 'offline' ? WORDS.noNet : s === 'no-site' || s === 'unavailable' ? WORDS.noSite : WORDS.stopped);
      codeForm(st.reason === 'key-lost' ? WORDS.keyLost : s === 'offline' ? WORDS.offline : s === 'no-site' ? WORDS.noSite : s === 'none' ? '' : WORDS.failed);
    };
    return worker().then(function (w) { return ask(w, { type: 'status' }); }).then(asked, function () { asked({}); });
  }

  /** The copy of a connected phone, brought without the code. */
  function bring() {
    progress(0, 0);
    return worker().then(function (w) { return ask(w, { type: 'sync' }, progress); }).then(after, function () { again(WORDS.stopped); });
  }

  function worker() {
    return new Promise(function (resolve, reject) {
      setTimeout(reject, LOST_MS);
      navigator.serviceWorker.register('sw.js', { scope: './' }).then(function () {
        return navigator.serviceWorker.ready;
      }).then(function (reg) {
        resolve(reg.active);
      }).catch(reject);
    });
  }

  function connect(code) {
    show('progress');
    progress(0, 0);
    return worker()
      .then(function (w) { return ask(w, { type: 'connect', code: code }, progress); })
      .then(after, function () { codeForm(WORDS.failed); });
  }

  /** The code as typed, in groups of four (upper case; spaces, dashes and anything else dropped). */
  function grouped(text) {
    var raw = String(text).toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 32);
    return (raw.match(/.{1,4}/g) || []).join(' ');
  }

  function start() {
    if (location.hash || location.search) history.replaceState(history.state, '', location.pathname);
    capable().then(function (ok) {
      if (!ok) return show('old');
      if (!standalone()) return show('steps');
      var input = $('code');
      input.addEventListener('input', function () {
        var g = grouped(input.value);
        if (input.value !== g) input.value = g;
      });
      $('code-form').addEventListener('submit', function (e) {
        e.preventDefault();
        connect(input.value);
      });
      // (the worker of a newer version took over while something that went wrong is on screen)
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if ($('again') && !$('again').hidden && tries() < 2) bring();
      });
      // (back in reach of a network: what waited for it goes on by itself)
      window.addEventListener('online', function () {
        if ($('again') && !$('again').hidden) bring();
      });
      worker()
        .then(function (w) { return ask(w, { type: 'status' }); })
        .then(function (st) {
          // 'ready' and yet this page is shown: the copy did not open as the page was asked for (or there was no worker
          // yet). The sync brings what is missing; twice, then it says so and leaves the next try to the person.
          if (st.state === 'has-key' || st.state === 'ready') return tries() < 2 ? bring() : again(WORDS.failed);
          if (st.state === 'error') return again(WORDS.failed);
          codeForm(st.reason === 'revoked' ? WORDS.revoked : st.reason === 'key-changed' ? WORDS.keyChanged : st.reason === 'key-lost' ? WORDS.keyLost : '');
        }, function () { again(WORDS.failed); });
    });
  }

  // A browser may keep this page as it was when it handed over to the app, and show it again as the app's own "back" (a
  // closed layer) or a reload: it would stand at "פותח את העותק…" for ever. Shown again like that, it asks for the page anew;
  // and once more a little later, each time after a longer wait, because a browser may drop what is asked while it shows a kept page.
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) anew(3000);
  });
  function anew(ms) {
    location.reload();
    setTimeout(function () { anew(ms * 2); }, ms);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

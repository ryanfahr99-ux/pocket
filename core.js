/* The phone's copy: what the loader page (boot.js) and the worker (sw.js) share. Plain script; it defines self.FNP.
   The format is the computer's (src/phone/seal.ts, src/phone/secret.ts):
     code  32 Crockford base32 characters = 20 bytes; HKDF-SHA256 (salt "FNP1") -> AES-256-GCM key (info "enc"), key id
           (info "id", 16 bytes hex)
     blob  "FNP1" | 12-byte nonce | AES-GCM(gzip(pack)), AAD "FNP1|app", "FNP1|data" or "FNP1|part"; named by its SHA-256
     pack  4-byte big-endian header length | JSON { files: [[path, type, size], ...] } | the bytes
   Kept on the phone: the key (a CryptoKey that cannot be read back out) and one small state record in IndexedDB, and the
   encrypted blobs in Cache Storage. Nothing decrypted is ever written anywhere. */
(function (g) {
  'use strict';
  var ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  var te = new TextEncoder();
  var DB = 'fnp';
  var STORE = 'kv';
  var BLOBS = 'fnp-blobs';

  /** 20 bytes from the code as typed (any case, spaces or dashes, O for 0, I or L for 1), or null. */
  function parseCode(text) {
    var clean = String(text || '').toUpperCase().replace(/[\s-]+/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    if (!/^[0-9A-HJKMNP-TV-Z]{32}$/.test(clean)) return null;
    var out = new Uint8Array(20);
    var bits = 0, value = 0, i = 0;
    for (var k = 0; k < clean.length; k += 1) {
      value = (value << 5) | ALPHABET.indexOf(clean[k]);
      bits += 5;
      if (bits >= 8) {
        out[i++] = (value >>> (bits - 8)) & 255;
        bits -= 8;
        value &= (1 << bits) - 1;
      }
    }
    return out;
  }

  function hex(buf) {
    return Array.prototype.map.call(new Uint8Array(buf), function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
  }

  /** { key: a non-extractable AES-GCM CryptoKey (decrypt only), keyId } from the 20 bytes. */
  async function keysOf(secret) {
    var base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits']);
    var salt = te.encode('FNP1');
    var key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: te.encode('enc') }, base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    var id = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: te.encode('id') }, base, 128);
    return { key: key, keyId: hex(id) };
  }

  async function sha256hex(bytes) {
    return hex(await crypto.subtle.digest('SHA-256', bytes));
  }

  async function gunzip(bytes) {
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /** The files of a blob, in memory: Map(path -> { type, body }). Throws on a wrong key, a wrong kind or any change. */
  async function openBlob(key, kind, bytes) {
    var b = new Uint8Array(bytes);
    if (b.length < 32 || b[0] !== 70 || b[1] !== 78 || b[2] !== 80 || b[3] !== 49) throw new Error('format');
    var plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(4, 16), additionalData: te.encode('FNP1|' + kind), tagLength: 128 }, key, b.subarray(16));
    var packed = await gunzip(plain);
    var view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
    var n = view.getUint32(0);
    var head = JSON.parse(new TextDecoder().decode(packed.subarray(4, 4 + n)));
    var files = new Map();
    var at = 4 + n;
    for (var i = 0; i < head.files.length; i += 1) {
      var f = head.files[i];
      files.set(f[0], { type: f[1], body: packed.subarray(at, at + f[2]) });
      at += f[2];
    }
    if (at !== packed.length) throw new Error('format');
    return files;
  }

  // ----- IndexedDB: 'key' (the CryptoKey) and 'state' (sw.js) or { wiped: reason } -----
  function idb() {
    return new Promise(function (resolve, reject) {
      var r = indexedDB.open(DB, 1);
      r.onupgradeneeded = function () { r.result.createObjectStore(STORE); };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
  }
  async function tx(mode, fn) {
    var db = await idb();
    try {
      return await new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode);
        var out = fn(t.objectStore(STORE));
        t.oncomplete = function () { resolve(out && 'result' in out ? out.result : undefined); };
        t.onerror = t.onabort = function () { reject(t.error); };
      });
    } finally {
      db.close();
    }
  }
  var get = function (k) { return tx('readonly', function (s) { return s.get(k); }); };
  /** Writes several records in one transaction ({ name: value }; null deletes). */
  var put = function (records) {
    return tx('readwrite', function (s) {
      Object.keys(records).forEach(function (k) { if (records[k] === null) s.delete(k); else s.put(records[k], k); });
    });
  };

  /** Everything this copy keeps on the phone is removed; `reason` stays so the loader can say why. */
  async function wipe(reason) {
    await put({ key: null, state: reason ? { wiped: reason } : null });
    await caches.delete(BLOBS);
  }

  g.FNP = { parseCode: parseCode, keysOf: keysOf, sha256hex: sha256hex, openBlob: openBlob, get: get, put: put, wipe: wipe, BLOBS: BLOBS, HASH: /^[0-9a-f]{64}$/ };
})(self);

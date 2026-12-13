/**
 * diziwatch.app Nuvio provider - v1.0.0
 * =============================================================
 * Kaynak: kullanici saglanan diziwatch-scraper.js (Node CLI) uyarlandi.
 *
 * HAYATA GERCEK ORTAMDA (Hermes/QuickJS): async/await YOK — tamami Promise
 * zinciri, ES5 tarzidir. Buffer/URL/require('crypto')/AbortController yok.
 * Gerekli kripto SAF JS olarak gomulu:
 *   - SHA-256 (proof-of-work gate icin)
 *   - SHA-512 + HMAC-SHA512 + PBKDF2-HMAC-SHA512 (999 iter, dkLen 32)
 *   - AES-256-CBC decrypt (PKCS#7) — player.enc + player.k cozumu
 * SBOX/SHA sabitleri calisma aninda / kanoik tanimdan uretilir.
 *
 * Akis (getStreams):
 *   TMDB/IMDB id -> tr-TR ad + yil -> /api/mj searchContent (yedek: /arama-yap)
 *   -> yil kapili aday eslesme -> /dizi/{slug}/sezon-{s}/bolum-{e}
 *   -> RSC player.enc (PBKDF2+AES) -> pichive iframe -> window.NP_CONFIG
 *   -> gate proof-of-work (SHA-256, &p=nonce) -> m3u8 + altyazilar
 * Cloudflare/geo engelinde Google Translate arac sunucusu yedegi.
 * =============================================================
 */

var BASE_URL = 'https://diziwatch.app';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';
var NP_GATE_SALT = 'MOT_u8HCc5';

// ==========================================================================================
// 1) KUCUK YARDIMCILAR
// ==========================================================================================

function toInt(v) {
  var m = parseInt(v, 10);
  return isNaN(m) ? null : m;
}

function lowerTr(s) {
  return String(s || '')
    .replace(/İ/g, 'i').replace(/I/g, 'ı').replace(/Ç/g, 'ç')
    .replace(/Ğ/g, 'ğ').replace(/Ö/g, 'ö').replace(/Ş/g, 'ş')
    .replace(/Ü/g, 'ü')
    .toLowerCase();
}

function originOf(url) {
  var m = /^https?:\/\/[^\/?#]+/i.exec(String(url || ''));
  return m ? m[0] : '';
}

function slugFromHref(href) {
  var m = /\/dizi\/([^\/?#]+)/i.exec(String(href || ''));
  return m ? m[1] : '';
}

// ==========================================================================================
// 2) BAYT DONUSTURUCULER (Buffer yok)
// ==========================================================================================

function utf8Bytes(str) {
  var out = [], i, c, cp, c2;
  var s = String(str || '');
  for (i = 0; i < s.length; i++) {
    c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      c2 = s.charCodeAt(i + 1);
      cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      i++;
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
  }
  return out;
}

function bytesUtf8(bytes) {
  var out = '', i = 0, c, cp;
  while (i < bytes.length) {
    c = bytes[i];
    if (c < 0x80) { out += String.fromCharCode(c); i++; }
    else if (c < 0xe0) {
      out += String.fromCharCode(((c & 31) << 6) | (bytes[i + 1] & 63)); i += 2;
    } else if (c < 0xf0) {
      out += String.fromCharCode(((c & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63)); i += 3;
    } else {
      cp = ((c & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63);
      i += 4;
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
    }
  }
  return out;
}

function hexToBytes(str) {
  var s = String(str || ''), out = [], i;
  for (i = 0; i + 1 < s.length; i += 2) out.push(parseInt(s.substring(i, i + 2), 16));
  return out;
}

var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = (function () {
  var t = {};
  for (var i = 0; i < B64_CHARS.length; i++) t[B64_CHARS.charAt(i)] = i;
  t['-'] = 62; t['_'] = 63; // url-safe tolerans
  return t;
})();

function b64ToBytes(str) {
  var s = String(str || '').replace(/\s/g, '');
  var out = [], i, acc = 0, bits = 0, v;
  for (i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === '=') break;
    v = B64_LOOKUP[c];
    if (v == null || v < 0) continue;
    acc = ((acc << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return out;
}

// ==========================================================================================
// 3) AES-256-CBC DECRYPT (saf JS; SBOX calisma aninda uretilir)
// ==========================================================================================

var _AES_SBOX = null;
var _AES_INV_SBOX = null;

function _rotl8(b, n) {
  return ((b << n) | (b >>> (8 - n))) & 0xff;
}

function _xtime2(a) {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function _gmul(a, b) {
  var p = 0, i;
  for (i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    var hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return p & 0xff;
}

function _aesBuildTables() {
  if (_AES_SBOX) return;
  var exp = new Array(256), log = new Array(256);
  var x = 1, i, b, bi, s;
  for (i = 0; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    x = (_xtime2(x) ^ x) & 0xff; // generator 3 ile carp
  }
  var sbox = new Array(256), inv = new Array(256);
  sbox[0] = 0x63;
  inv[0x63] = 0;
  for (b = 1; b < 256; b++) {
    bi = exp[(255 - log[b]) % 255]; // GF(2^8) tersi (exp 255'e ulasmaz; b=1 icin modulo sart)
    s = (bi ^ _rotl8(bi, 1) ^ _rotl8(bi, 2) ^ _rotl8(bi, 3) ^ _rotl8(bi, 4) ^ 0x63) & 0xff;
    sbox[b] = s;
    inv[s] = b;
  }
  _AES_SBOX = sbox;
  _AES_INV_SBOX = inv;
}

function _invShiftRows(s) {
  var t;
  t = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t;
  t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
  t = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t;
}

function _invSubBytes(s) {
  for (var i = 0; i < 16; i++) s[i] = _AES_INV_SBOX[s[i]];
}

function _invMixColumns(s) {
  var c, a0, a1, a2, a3;
  for (c = 0; c < 4; c++) {
    a0 = s[4 * c]; a1 = s[4 * c + 1]; a2 = s[4 * c + 2]; a3 = s[4 * c + 3];
    s[4 * c]     = _gmul(a0, 14) ^ _gmul(a1, 11) ^ _gmul(a2, 13) ^ _gmul(a3, 9);
    s[4 * c + 1] = _gmul(a0, 9)  ^ _gmul(a1, 14) ^ _gmul(a2, 11) ^ _gmul(a3, 13);
    s[4 * c + 2] = _gmul(a0, 13) ^ _gmul(a1, 9)  ^ _gmul(a2, 14) ^ _gmul(a3, 11);
    s[4 * c + 3] = _gmul(a0, 11) ^ _gmul(a1, 13) ^ _gmul(a2, 9)  ^ _gmul(a3, 14);
  }
}

function _aesDecryptBlock(rk, block, out, outOff) {
  var s = new Array(16), i, r;
  for (i = 0; i < 16; i++) s[i] = block[i] ^ rk[14 * 16 + i];
  for (r = 13; r >= 1; r--) {
    _invShiftRows(s);
    _invSubBytes(s);
    for (i = 0; i < 16; i++) s[i] ^= rk[r * 16 + i];
    _invMixColumns(s);
  }
  _invShiftRows(s);
  _invSubBytes(s);
  for (i = 0; i < 16; i++) out[outOff + i] = s[i] ^ rk[i];
}

function aes256CbcDecrypt(keyBytes, ivBytes, dataBytes) {
  _aesBuildTables();
  if (!keyBytes || keyBytes.length !== 32) throw new Error('AES anahtari 32 bayt olmali');
  if (!ivBytes || ivBytes.length !== 16) throw new Error('AES iv 16 bayt olmali');
  if (!dataBytes || dataBytes.length % 16 !== 0) throw new Error('AES verisi 16 baytin kati olmali');
  var rk = new Array(60 * 4), i;
  for (i = 0; i < 32; i++) rk[i] = keyBytes[i];
  var rcon = 1;
  for (i = 8; i < 60; i++) {
    var a = [rk[(i - 1) * 4], rk[(i - 1) * 4 + 1], rk[(i - 1) * 4 + 2], rk[(i - 1) * 4 + 3]];
    if (i % 8 === 0) {
      a = [_AES_SBOX[a[1]], _AES_SBOX[a[2]], _AES_SBOX[a[3]], _AES_SBOX[a[0]]];
      a[0] ^= rcon;
      rcon = _xtime2(rcon);
    } else if (i % 8 === 4) {
      a = [_AES_SBOX[a[0]], _AES_SBOX[a[1]], _AES_SBOX[a[2]], _AES_SBOX[a[3]]];
    }
    rk[i * 4]     = rk[(i - 8) * 4]     ^ a[0];
    rk[i * 4 + 1] = rk[(i - 8) * 4 + 1] ^ a[1];
    rk[i * 4 + 2] = rk[(i - 8) * 4 + 2] ^ a[2];
    rk[i * 4 + 3] = rk[(i - 8) * 4 + 3] ^ a[3];
  }
  var out = new Array(dataBytes.length);
  var prev = ivBytes.slice();
  for (var off = 0; off < dataBytes.length; off += 16) {
    var blk = dataBytes.slice(off, off + 16);
    var dec = new Array(16);
    _aesDecryptBlock(rk, blk, dec, 0);
    for (i = 0; i < 16; i++) out[off + i] = dec[i] ^ prev[i];
    prev = blk;
  }
  // PKCS#7 unpad
  var pad = out[out.length - 1];
  if (pad >= 1 && pad <= 16) {
    var ok = true;
    for (i = out.length - pad; i < out.length; i++) if (out[i] !== pad) { ok = false; break; }
    if (ok) out = out.slice(0, out.length - pad);
  }
  return out;
}

var SHA512_K_HI = [
    0x428a2f98,    0x71374491,    0xb5c0fbcf,    0xe9b5dba5,
    0x3956c25b,    0x59f111f1,    0x923f82a4,    0xab1c5ed5,
    0xd807aa98,    0x12835b01,    0x243185be,    0x550c7dc3,
    0x72be5d74,    0x80deb1fe,    0x9bdc06a7,    0xc19bf174,
    0xe49b69c1,    0xefbe4786,    0x0fc19dc6,    0x240ca1cc,
    0x2de92c6f,    0x4a7484aa,    0x5cb0a9dc,    0x76f988da,
    0x983e5152,    0xa831c66d,    0xb00327c8,    0xbf597fc7,
    0xc6e00bf3,    0xd5a79147,    0x06ca6351,    0x14292967,
    0x27b70a85,    0x2e1b2138,    0x4d2c6dfc,    0x53380d13,
    0x650a7354,    0x766a0abb,    0x81c2c92e,    0x92722c85,
    0xa2bfe8a1,    0xa81a664b,    0xc24b8b70,    0xc76c51a3,
    0xd192e819,    0xd6990624,    0xf40e3585,    0x106aa070,
    0x19a4c116,    0x1e376c08,    0x2748774c,    0x34b0bcb5,
    0x391c0cb3,    0x4ed8aa4a,    0x5b9cca4f,    0x682e6ff3,
    0x748f82ee,    0x78a5636f,    0x84c87814,    0x8cc70208,
    0x90befffa,    0xa4506ceb,    0xbef9a3f7,    0xc67178f2,
    0xca273ece,    0xd186b8c7,    0xeada7dd6,    0xf57d4f7f,
    0x06f067aa,    0x0a637dc5,    0x113f9804,    0x1b710b35,
    0x28db77f5,    0x32caab7b,    0x3c9ebe0a,    0x431d67c4,
    0x4cc5d4be,    0x597f299c,    0x5fcb6fab,    0x6c44198c

];

var SHA512_K_LO = [
    0xd728ae22,    0x23ef65cd,    0xec4d3b2f,    0x8189dbbc,
    0xf348b538,    0xb605d019,    0xaf194f9b,    0xda6d8118,
    0xa3030242,    0x45706fbe,    0x4ee4b28c,    0xd5ffb4e2,
    0xf27b896f,    0x3b1696b1,    0x25c71235,    0xcf692694,
    0x9ef14ad2,    0x384f25e3,    0x8b8cd5b5,    0x77ac9c65,
    0x592b0275,    0x6ea6e483,    0xbd41fbd4,    0x831153b5,
    0xee66dfab,    0x2db43210,    0x98fb213f,    0xbeef0ee4,
    0x3da88fc2,    0x930aa725,    0xe003826f,    0x0a0e6e70,
    0x46d22ffc,    0x5c26c926,    0x5ac42aed,    0x9d95b3df,
    0x8baf63de,    0x3c77b2a8,    0x47edaee6,    0x1482353b,
    0x4cf10364,    0xbc423001,    0xd0f89791,    0x0654be30,
    0xd6ef5218,    0x5565a910,    0x5771202a,    0x32bbd1b8,
    0xb8d2d0c8,    0x5141ab53,    0xdf8eeb99,    0xe19b48a8,
    0xc5c95a63,    0xe3418acb,    0x7763e373,    0xd6b2b8a3,
    0x5defb2fc,    0x43172f60,    0xa1f0ab72,    0x1a6439ec,
    0x23631e28,    0xde82bde9,    0xb2c67915,    0xe372532b,
    0xea26619c,    0x21c0c207,    0xcde0eb1e,    0xee6ed178,
    0x72176fba,    0xa2c898a6,    0xbef90dae,    0x131c471b,
    0x23047d84,    0x40c72493,    0x15c9bebc,    0x9c100d4c,
    0xcb3e42b6,    0xfc657e2a,    0x3ad6faec,    0x4a475817

];

var SHA512_H_HI = [
    0x6a09e667,    0xbb67ae85,    0x3c6ef372,    0xa54ff53a,
    0x510e527f,    0x9b05688c,    0x1f83d9ab,    0x5be0cd19

];

var SHA512_H_LO = [
    0xf3bcc908,    0x84caa73b,    0xfe94f82b,    0x5f1d36f1,
    0xade682d1,    0x2b3e6c1f,    0xfb41bd6b,    0x137e2179

];

var SHA256_K = [
    0x428a2f98,    0x71374491,    0xb5c0fbcf,    0xe9b5dba5,
    0x3956c25b,    0x59f111f1,    0x923f82a4,    0xab1c5ed5,
    0xd807aa98,    0x12835b01,    0x243185be,    0x550c7dc3,
    0x72be5d74,    0x80deb1fe,    0x9bdc06a7,    0xc19bf174,
    0xe49b69c1,    0xefbe4786,    0x0fc19dc6,    0x240ca1cc,
    0x2de92c6f,    0x4a7484aa,    0x5cb0a9dc,    0x76f988da,
    0x983e5152,    0xa831c66d,    0xb00327c8,    0xbf597fc7,
    0xc6e00bf3,    0xd5a79147,    0x06ca6351,    0x14292967,
    0x27b70a85,    0x2e1b2138,    0x4d2c6dfc,    0x53380d13,
    0x650a7354,    0x766a0abb,    0x81c2c92e,    0x92722c85,
    0xa2bfe8a1,    0xa81a664b,    0xc24b8b70,    0xc76c51a3,
    0xd192e819,    0xd6990624,    0xf40e3585,    0x106aa070,
    0x19a4c116,    0x1e376c08,    0x2748774c,    0x34b0bcb5,
    0x391c0cb3,    0x4ed8aa4a,    0x5b9cca4f,    0x682e6ff3,
    0x748f82ee,    0x78a5636f,    0x84c87814,    0x8cc70208,
    0x90befffa,    0xa4506ceb,    0xbef9a3f7,    0xc67178f2

];

var SHA256_H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

// ==========================================================================================
// 4) SHA-256 / SHA-512 / HMAC / PBKDF2 (saf JS)
// ==========================================================================================

function sha256Bytes(msg) {
  var K = SHA256_K;
  var H = SHA256_H0.slice();
  var len = msg.length;
  var bitLen = len * 8;
  var total = Math.ceil((len + 9) / 64) * 64;
  var m = new Array(total), i, off;
  for (i = 0; i < len; i++) m[i] = msg[i];
  m[len] = 0x80;
  for (i = len + 1; i < total; i++) m[i] = 0;
  var hiBits = Math.floor(bitLen / 4294967296);
  m[total - 8] = 0; m[total - 7] = 0; m[total - 6] = 0; m[total - 5] = hiBits & 0xff;
  m[total - 4] = (bitLen >>> 24) & 0xff;
  m[total - 3] = (bitLen >>> 16) & 0xff;
  m[total - 2] = (bitLen >>> 8) & 0xff;
  m[total - 1] = bitLen & 0xff;

  var w = new Array(64);
  for (off = 0; off < total; off += 64) {
    for (i = 0; i < 16; i++) {
      w[i] = ((m[off + i * 4] << 24) | (m[off + i * 4 + 1] << 16) | (m[off + i * 4 + 2] << 8) | m[off + i * 4 + 3]) >>> 0;
    }
    for (i = 16; i < 64; i++) {
      var x0 = w[i - 15], x1 = w[i - 2];
      var s0 = (((x0 >>> 7) | (x0 << 25)) ^ ((x0 >>> 18) | (x0 << 14)) ^ (x0 >>> 3));
      var s1 = (((x1 >>> 17) | (x1 << 15)) ^ ((x1 >>> 19) | (x1 << 13)) ^ (x1 >>> 10));
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (i = 0; i < 64; i++) {
      var S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7)));
      var ch = (e & f) ^ (~e & g);
      var t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      var S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10)));
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  var out = new Array(32);
  for (i = 0; i < 8; i++) {
    out[i * 4] = (H[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
    out[i * 4 + 3] = H[i] & 0xff;
  }
  return out;
}

function _rotr64(h, l, n) {
  if (n < 32) {
    return [((h >>> n) | (l << (32 - n))) >>> 0, ((l >>> n) | (h << (32 - n))) >>> 0];
  }
  var m = n - 32;
  return [((l >>> m) | (h << (32 - m))) >>> 0, ((h >>> m) | (l << (32 - m))) >>> 0];
}

function _shr64(h, l, n) {
  return [(h >>> n) >>> 0, ((l >>> n) | (h << (32 - n))) >>> 0];
}

function _xor3(a, b, c) {
  // XOR isaretli 32-bit donebilir; add64 carry mantigi icin isaretsizlestir
  return [(a[0] ^ b[0] ^ c[0]) >>> 0, (a[1] ^ b[1] ^ c[1]) >>> 0];
}

function _add64(ah, al, bh, bl) {
  var sum = al + bl;
  var lo = sum >>> 0;
  var carry = (sum - lo) / 4294967296;
  return [(ah + bh + carry) >>> 0, lo];
}

function sha512Bytes(msg) {
  var Hh = SHA512_H_HI.slice(), Hl = SHA512_H_LO.slice();
  var len = msg.length;
  var bitLen = len * 8;
  var total = Math.ceil((len + 17) / 128) * 128;
  var m = new Array(total), i, off;
  for (i = 0; i < len; i++) m[i] = msg[i];
  m[len] = 0x80;
  for (i = len + 1; i < total; i++) m[i] = 0;
  var hiBits = Math.floor(bitLen / 4294967296);
  var loBits = bitLen - hiBits * 4294967296;
  m[total - 8] = (hiBits >>> 24) & 0xff;
  m[total - 7] = (hiBits >>> 16) & 0xff;
  m[total - 6] = (hiBits >>> 8) & 0xff;
  m[total - 5] = hiBits & 0xff;
  m[total - 4] = (loBits >>> 24) & 0xff;
  m[total - 3] = (loBits >>> 16) & 0xff;
  m[total - 2] = (loBits >>> 8) & 0xff;
  m[total - 1] = loBits & 0xff;

  for (off = 0; off < total; off += 128) {
    var W = new Array(80);
    for (i = 0; i < 16; i++) {
      W[i] = [
        ((m[off + i * 8] << 24) | (m[off + i * 8 + 1] << 16) | (m[off + i * 8 + 2] << 8) | m[off + i * 8 + 3]) >>> 0,
        ((m[off + i * 8 + 4] << 24) | (m[off + i * 8 + 5] << 16) | (m[off + i * 8 + 6] << 8) | m[off + i * 8 + 7]) >>> 0,
      ];
    }
    for (i = 16; i < 80; i++) {
      var x = W[i - 15], y = W[i - 2];
      var s0 = _xor3(_rotr64(x[0], x[1], 1), _rotr64(x[0], x[1], 8), _shr64(x[0], x[1], 7));
      var s1 = _xor3(_rotr64(y[0], y[1], 19), _rotr64(y[0], y[1], 61), _shr64(y[0], y[1], 6));
      // W[i] = sigma1(W[i-2]) + W[i-7] + sigma0(W[i-15]) + W[i-16]  (K girmez)
      var t = _add64(W[i - 16][0], W[i - 16][1], s0[0], s0[1]);
      t = _add64(t[0], t[1], s1[0], s1[1]);
      t = _add64(t[0], t[1], W[i - 7][0], W[i - 7][1]);
      W[i] = t;
    }
    var ah = Hh[0], al = Hl[0], bh = Hh[1], bl = Hl[1], ch = Hh[2], cl = Hl[2], dh = Hh[3], dl = Hl[3];
    var eh = Hh[4], el = Hl[4], fh = Hh[5], fl = Hl[5], gh = Hh[6], gl = Hl[6], hh = Hh[7], hl = Hl[7];
    for (i = 0; i < 80; i++) {
      var S1 = _xor3(_rotr64(eh, el, 14), _rotr64(eh, el, 18), _rotr64(eh, el, 41));
      var chv = [((eh & fh) ^ (~eh & gh)) >>> 0, ((el & fl) ^ (~el & gl)) >>> 0];
      var t1 = _add64(hh, hl, S1[0], S1[1]);
      t1 = _add64(t1[0], t1[1], chv[0], chv[1]);
      t1 = _add64(t1[0], t1[1], SHA512_K_HI[i], SHA512_K_LO[i]);
      t1 = _add64(t1[0], t1[1], W[i][0], W[i][1]);
      var S0 = _xor3(_rotr64(ah, al, 28), _rotr64(ah, al, 34), _rotr64(ah, al, 39));
      var maj = [((ah & bh) ^ (ah & ch) ^ (bh & ch)) >>> 0, ((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0];
      var t2 = _add64(S0[0], S0[1], maj[0], maj[1]);
      hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
      var de = _add64(dh, dl, t1[0], t1[1]); eh = de[0]; el = de[1];
      dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
      var at = _add64(t1[0], t1[1], t2[0], t2[1]); ah = at[0]; al = at[1];
    }
    var r;
    r = _add64(Hh[0], Hl[0], ah, al); Hh[0] = r[0]; Hl[0] = r[1];
    r = _add64(Hh[1], Hl[1], bh, bl); Hh[1] = r[0]; Hl[1] = r[1];
    r = _add64(Hh[2], Hl[2], ch, cl); Hh[2] = r[0]; Hl[2] = r[1];
    r = _add64(Hh[3], Hl[3], dh, dl); Hh[3] = r[0]; Hl[3] = r[1];
    r = _add64(Hh[4], Hl[4], eh, el); Hh[4] = r[0]; Hl[4] = r[1];
    r = _add64(Hh[5], Hl[5], fh, fl); Hh[5] = r[0]; Hl[5] = r[1];
    r = _add64(Hh[6], Hl[6], gh, gl); Hh[6] = r[0]; Hl[6] = r[1];
    r = _add64(Hh[7], Hl[7], hh, hl); Hh[7] = r[0]; Hl[7] = r[1];
  }
  var out = new Array(64);
  for (i = 0; i < 8; i++) {
    out[i * 8] = (Hh[i] >>> 24) & 0xff;
    out[i * 8 + 1] = (Hh[i] >>> 16) & 0xff;
    out[i * 8 + 2] = (Hh[i] >>> 8) & 0xff;
    out[i * 8 + 3] = Hh[i] & 0xff;
    out[i * 8 + 4] = (Hl[i] >>> 24) & 0xff;
    out[i * 8 + 5] = (Hl[i] >>> 16) & 0xff;
    out[i * 8 + 6] = (Hl[i] >>> 8) & 0xff;
    out[i * 8 + 7] = Hl[i] & 0xff;
  }
  return out;
}

function hmacSha512(keyBytes, msgBytes) {
  var k = keyBytes;
  if (k.length > 128) k = sha512Bytes(k);
  var pad = new Array(128), i;
  for (i = 0; i < 128; i++) pad[i] = i < k.length ? k[i] : 0;
  var inner = new Array(128 + msgBytes.length);
  var outer = new Array(128 + 64);
  for (i = 0; i < 128; i++) { inner[i] = pad[i] ^ 0x36; outer[i] = pad[i] ^ 0x5c; }
  for (i = 0; i < msgBytes.length; i++) inner[128 + i] = msgBytes[i];
  var ih = sha512Bytes(inner);
  for (i = 0; i < 64; i++) outer[128 + i] = ih[i];
  return sha512Bytes(outer);
}

function pbkdf2Sha512(passwordBytes, saltBytes, iterations, dkLen) {
  var out = [], blockIndex = 1;
  while (out.length < dkLen) {
    var saltBlock = saltBytes.concat([0, 0, 0, blockIndex & 0xff]);
    var u = hmacSha512(passwordBytes, saltBlock);
    var t = u.slice();
    for (var j = 1; j < iterations; j++) {
      u = hmacSha512(passwordBytes, u);
      for (var b = 0; b < 64; b++) t[b] ^= u[b];
    }
    out = out.concat(t);
    blockIndex++;
  }
  return out.slice(0, dkLen);
}

/** RSC "player" icindeki enc{ciphertext,iv,salt} + k degerini iframe adresine cozer. */
function decryptEnc(enc, k) {
  if (!enc || !enc.ciphertext || !enc.iv || !enc.salt) throw new Error('enc payload eksik');
  if (!k) throw new Error('player.k (anahtar) bulunamadi');
  var salt = hexToBytes(enc.salt);
  var iv = hexToBytes(enc.iv);
  var key = pbkdf2Sha512(utf8Bytes(String(k)), salt, 999, 32);
  var plain = aes256CbcDecrypt(key, iv, b64ToBytes(enc.ciphertext));
  return bytesUtf8(plain).replace(/\u0000+$/, '').trim();
}

/** Proof-of-work: SHA-256(n + ":SALT:" + base36(nonce)) son 4 bayti & 0xFFF == 0. */
function solveGate(n, maxIter) {
  var cap = maxIter || 20000000;
  var prefixBytes = utf8Bytes(String(n) + ':' + NP_GATE_SALT + ':');
  for (var i = 0; i < cap; i++) {
    var nonce = i.toString(36);
    var input = prefixBytes.concat(utf8Bytes(nonce));
    var h = sha256Bytes(input);
    var v = (((h[12] << 24) | (h[13] << 16) | (h[14] << 8) | h[15]) >>> 0) & 0xfff;
    if (v === 0) return nonce;
  }
  return '';
}

// ==========================================================================================
// 5) RSC (React Server Component) PAYLOAD AYRISTIRMA
// ==========================================================================================

/** JS string literal govdesini cozer; bilinmeyen escape'leri oldugu gibi birakir. */
function decodeJsStringBody(s) {
  var out = '', i, c, n;
  for (i = 0; i < s.length; i++) {
    c = s.charAt(i);
    if (c !== '\\') { out += c; continue; }
    i++;
    n = s.charAt(i);
    if (n === 'n') out += '\n';
    else if (n === 't') out += '\t';
    else if (n === 'r') out += '\r';
    else if (n === 'b') out += '\b';
    else if (n === 'f') out += '\f';
    else if (n === 'v') out += '\v';
    else if (n === '0') out += '\0';
    else if (n === 'u') {
      if (s.charAt(i + 1) === '{') {
        var end = s.indexOf('}', i + 2);
        if (end > 0) {
          var cp = parseInt(s.substring(i + 2, end), 16);
          if (!isNaN(cp)) {
            if (cp > 0xffff) {
              cp -= 0x10000;
              out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
            } else out += String.fromCharCode(cp);
          }
          i = end;
        }
      } else {
        var hex = s.substring(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; }
        else out += 'u';
      }
    } else if (n === 'x') {
      var hx = s.substring(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hx)) { out += String.fromCharCode(parseInt(hx, 16)); i += 2; }
      else out += 'x';
    } else if (n === '\n') { /* devam */ }
    else if (n === '') { /* son */ }
    else out += n;
  }
  return out;
}

/** Next.js RSC payload toplar: self.__next_f.push([1,"..."]) bloklari. */
function collectRsc(html) {
  var re = /self\.__next_f\.push\(\[1,([\s\S]*?)\]\)/g;
  var m, raw = '';
  while ((m = re.exec(html)) !== null) {
    var body = m[1].trim();
    if (body.charAt(0) === '"') body = body.substring(1);
    if (body.charAt(body.length - 1) === '"') body = body.substring(0, body.length - 1);
    raw += body;
  }
  return { text: decodeJsStringBody(raw), raw: raw };
}

function matchBraces(text, start) {
  var depth = 0, inStr = false, esc = false, i, c;
  for (i = start; i < text.length; i++) {
    c = text.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function matchBrackets(text, start) {
  var depth = 0, inStr = false, esc = false, i, c;
  for (i = start; i < text.length; i++) {
    c = text.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function _skipWs(text, i) {
  while (i < text.length && /\s/.test(text.charAt(i))) i++;
  return i;
}

function findJsonObject(text, key) {
  var needle = '"' + key + '":';
  var from = 0, idx, i, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    i = _skipWs(text, idx + needle.length);
    if (text.charAt(i) !== '{') { from = idx + needle.length; continue; }
    end = matchBraces(text, i);
    if (end < 0) { from = idx + needle.length; continue; }
    try { return JSON.parse(text.substring(i, end + 1)); } catch (e) { /* bozuk parcaya gec */ }
    from = idx + needle.length;
  }
  return null;
}

function findJsonArray(text, key) {
  var needle = '"' + key + '":';
  var from = 0, idx, i, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    i = _skipWs(text, idx + needle.length);
    if (text.charAt(i) !== '[') { from = idx + needle.length; continue; }
    end = matchBrackets(text, i);
    if (end < 0) { from = idx + needle.length; continue; }
    try { return JSON.parse(text.substring(i, end + 1)); } catch (e) { /* bozuk parcaya gec */ }
    from = idx + needle.length;
  }
  return null;
}

function parseJsonLd(html) {
  var out = [];
  var re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var raw = m[1].trim();
    try { out.push(JSON.parse(raw)); }
    catch (e) {
      try { out.push(JSON.parse(raw.replace(/[\u0000-\u001f]/g, ''))); } catch (e2) { /* atla */ }
    }
  }
  return out;
}

function pickJsonLd(blocks, type) {
  var i, b;
  for (i = 0; i < blocks.length; i++) {
    b = blocks[i];
    if (!b || typeof b !== 'object') continue;
    if (b['@type'] === type) return b;
    if (Object.prototype.toString.call(b['@type']) === '[object Array]' && b['@type'].indexOf(type) >= 0) return b;
    if (b['@graph'] && Object.prototype.toString.call(b['@graph']) === '[object Array]') {
      for (var j = 0; j < b['@graph'].length; j++) {
        if (b['@graph'][j] && b['@graph'][j]['@type'] === type) return b['@graph'][j];
      }
    }
  }
  return null;
}

/** RSC icindeki "slots" (mj*) nesnesini bulur. */
function findSlotsObject(text) {
  var needle = '"slots":{';
  var from = 0, idx, start, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    start = idx + needle.length - 1;
    end = matchBraces(text, start);
    if (end > 0) {
      try {
        var obj = JSON.parse(text.substring(start, end + 1));
        if (obj && (obj.mjTitle || obj.mjImdb || obj.mjGenres)) return obj;
      } catch (e) { /* devam */ }
    }
    from = idx + needle.length;
  }
  return null;
}

/** Dizi/bolum sayfasindaki "data" nesnesini (seasons/episodes) bulur. */
function findSeriesData(text) {
  var needle = '"data":{';
  var from = 0, idx, start, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    start = idx + needle.length - 1;
    end = matchBraces(text, start);
    if (end > 0) {
      try {
        var obj = JSON.parse(text.substring(start, end + 1));
        if (obj && (obj.seasons || obj.mjTitle || obj.title)) return obj;
      } catch (e) { /* devam */ }
    }
    from = idx + needle.length;
  }
  return null;
}

// ==========================================================================================
// 6) BOLUM SAYFASI AYRISTIRMA
// ==========================================================================================

function normalizeEpisode(html, url) {
  var ld = parseJsonLd(html);
  var epLd = pickJsonLd(ld, 'TVEpisode') || pickJsonLd(ld, 'Movie') || pickJsonLd(ld, 'VideoObject');
  var text = collectRsc(html).text;
  var player = findJsonObject(text, 'player') || {};
  var data = findSeriesData(text) || {};
  var uS = (String(url).match(/\/sezon-(\d+)/) || [])[1];
  var uE = (String(url).match(/\/bolum-(\d+)/) || [])[1];
  var sources = [];
  var cfgSources = player.sources || [];
  for (var i = 0; i < cfgSources.length; i++) {
    var s = cfgSources[i];
    sources.push({
      label: s.label || '',
      quality: s.quality || '',
      href: s.href || null,
      active: !!s.on,
      dub: !!s.dub,
    });
  }
  return {
    url: url,
    title: player.title || (epLd && epLd.name) || '',
    seriesTitle: data.title || '',
    season: data.seasonNo != null ? data.seasonNo : (uS ? parseInt(uS, 10) : null),
    episode: data.episodeNo != null ? data.episodeNo : (uE ? parseInt(uE, 10) : null),
    language: player.language || null,
    sources: sources,
    enc: player.enc || null,
    k: player.k || null,
    blocked: player.error || null,
  };
}

/** iframe sayfasindaki window.NP_CONFIG nesnesini cikarir. */
function extractNpConfig(html) {
  var start = html.indexOf('window.NP_CONFIG');
  if (start < 0) return null;
  var braceStart = html.indexOf('{', start);
  if (braceStart < 0) return null;
  var end = html.indexOf('window.localStorage2', braceStart);
  if (end < 0) end = html.indexOf('</script>', braceStart);
  if (end < 0) return null;
  var json = html.substring(braceStart, end).trim().replace(/;\s*$/, '');
  var last = json.lastIndexOf('}');
  if (last >= 0) json = json.substring(0, last + 1);
  try { return JSON.parse(json); } catch (e) { /* toleransli cozum */ }
  try { return JSON.parse(json.replace(/,\s*([}\]])/g, '$1')); } catch (e2) { return null; }
}

function _isArray(v) {
  return Object.prototype.toString.call(v) === '[object Array]';
}

// ==========================================================================================
// 7) HTTP KATMANI (fetch + CF/geo yedegi)
// ==========================================================================================

var _lastRequestAt = 0;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  var wait = _lastRequestAt + 400 - Date.now();
  _lastRequestAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

/** CF/geo engelini asmak icin Google Translate arac sunucusu. */
function toGoogleProxy(url) {
  var m = /^https?:\/\/([^\/?#]+)([^?#]*)(\?[^#]*)?/.exec(String(url || ''));
  if (!m) return url;
  var host = m[1].replace(/\./g, '-') + '.translate.goog';
  var q = m[3] ? m[3].substring(1) + '&' : '';
  return 'https://' + host + m[2] + '?' + q + '_x_tr_sl=tr&_x_tr_tl=en&_x_tr_hl=en';
}

function _isCfBlocked(status, body) {
  return status === 403 || status === 503 ||
    /Just a moment|Attention Required|Sorry, you have been blocked|challenge-platform|cf-mitigated/i.test(String(body || '').substring(0, 4000));
}

/** Tum istekler buradan gecer; CF'te translate aracisi, 429/ag hatasinda 1 yeniden deneme. */
function siteGet(url, options, attemptNo, viaProxy) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    var headers = {
      'User-Agent': USER_AGENT,
      'Accept': opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
      'Cache-Control': 'no-cache',
    };
    if (opts.referer) headers['Referer'] = opts.referer;
    var init = { method: opts.method || 'GET', headers: headers };
    if (opts.body !== undefined && opts.body !== null) {
      init.body = opts.body;
      headers['Content-Type'] = opts.contentType || 'application/json';
    }
    var target = viaProxy ? toGoogleProxy(url) : url;
    return fetch(target, init).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body, url: res.url || target };
      });
    });
  }).then(function (r) {
    if (_isCfBlocked(r.status, r.body) && !viaProxy && n < 1) {
      console.log('[DiziWatch] CF/geo engeli -> translate aracisi deneniyor: ' + url);
      return sleep(500).then(function () { return siteGet(url, opts, n + 1, true); });
    }
    if (r.status === 429 && n < 1) {
      return sleep(3000).then(function () { return siteGet(url, opts, n + 1, viaProxy); });
    }
    return r;
  }).catch(function (err) {
    if (n < 1) {
      return sleep(800).then(function () { return siteGet(url, opts, n + 1, viaProxy); });
    }
    throw err;
  });
}

function getPage(url, options) {
  return siteGet(url, options).then(function (r) {
    if (r.status !== 200) throw new Error('Sayfa ' + r.status + ': ' + url);
    return r.body;
  });
}

function postJson(url, payload, options) {
  return siteGet(url, Object.assign({ method: 'POST', body: JSON.stringify(payload) }, options || {})).then(function (r) {
    if (r.status !== 200) throw new Error('API ' + r.status + ': ' + url);
    try { return JSON.parse(r.body); } catch (e) { return null; }
  });
}

// ==========================================================================================
// 8) ARAMA + TMDB/CINEMETA META
// ==========================================================================================

function normalizeSearch(result) {
  var list = _isArray(result) ? result : (result && _isArray(result.items) ? result.items : []);
  var out = [], i, it;
  for (i = 0; i < list.length; i++) {
    it = list[i];
    if (!it) continue;
    var usedType = String(it.used_type || it.type || '');
    var kind = /^cast/i.test(usedType) ? 'oyuncu'
      : (/^series$/i.test(usedType) ? 'dizi'
        : (/^(movies|movieseries)$/i.test(usedType) ? 'film' : 'dizi'));
    var rawSlug = String(it.used_slug || '').trim().replace(/^\/+/, '');
    if (kind === 'oyuncu' || !rawSlug) continue;
    var href = rawSlug.indexOf('/') >= 0 ? '/' + rawSlug
      : (kind === 'film' ? '/film/' + rawSlug : '/dizi/' + rawSlug);
    out.push({
      kind: kind,
      title: it.object_name || it.title || '',
      altTitle: it.object_alternative_name || it.object_name_alternative || null,
      href: href,
      year: it.object_release_year || null,
    });
  }
  return out;
}

function searchSsr(query) {
  return getPage(BASE_URL + '/arama-yap?s=' + encodeURIComponent(String(query))).then(function (html) {
    var text = collectRsc(html).text;
    var arr = findJsonArray(text, 'items') || [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var x = arr[i];
      if (!x || !(x.t || x.title)) continue;
      out.push({
        kind: x.kind || 'dizi',
        title: x.t || x.title,
        altTitle: x.alt || null,
        href: x.href,
        year: x.year || null,
      });
    }
    return out;
  });
}

/** Arama: POST /api/mj searchContent, bos/hata durumunda SSR arama yedegi. */
function searchSite(query) {
  return postJson(BASE_URL + '/api/mj', { action: 'searchContent', params: [query] }, { referer: BASE_URL + '/' })
    .then(function (res) {
      if (res && typeof res === 'object' && 'result' in res) res = res.result; // api sarmalayici
      if (res && res.ok === false) throw new Error('API hata: ' + (res.error || 'bilinmiyor'));
      var items = normalizeSearch(res);
      if (items.length) return items;
      return searchSsr(query);
    })
    .catch(function () {
      return searchSsr(query);
    });
}

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + encodeURIComponent(String(id)) + '?api_key=' + TMDB_API_KEY + '&language=tr-TR';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB HTTP ' + r.status + ': ' + id);
    var j = JSON.parse(r.body);
    var names = [j.name || j.title];
    if (j.original_name) names.push(j.original_name);
    if (j.original_title) names.push(j.original_title);
    var date = j.first_air_date || j.release_date || '';
    return { names: names, year: toInt(String(date).substring(0, 4)), type: type };
  });
}

/** IMDB id'yi TMDB /find uzerinden cozer. */
function fetchTmdbFind(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/find/' + encodeURIComponent(String(id)) + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&external_source=imdb_id';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) return null;
    var j = JSON.parse(r.body);
    var bucket = (j.tv_results && j.tv_results.length) ? j.tv_results
      : ((j.movie_results && j.movie_results.length) ? j.movie_results : null);
    if (!bucket) return null;
    var it = bucket[0];
    var names = [it.name || it.title];
    if (it.original_name) names.push(it.original_name);
    if (it.original_title) names.push(it.original_title);
    var date = it.first_air_date || it.release_date || '';
    return { names: names, year: toInt(String(date).substring(0, 4)), type: type };
  }).catch(function () {
    return null;
  });
}

function fetchCinemetaMeta(id, mediaType) {
  var types = mediaType === 'movie' ? ['movie', 'series'] : ['series', 'movie'];
  var idx = 0;
  function tryType() {
    if (idx >= types.length) throw new Error('Cinemeta kaydi bulunamadi: ' + id);
    var url = CINEMETA_URL + types[idx++] + '/' + encodeURIComponent(String(id)) + '.json';
    return siteGet(url, { accept: 'application/json' }).then(function (r) {
      if (r.status !== 200) return tryType();
      var j = JSON.parse(r.body);
      var meta = j.meta || {};
      var names = [meta.name];
      if (meta.originalName) names.push(meta.originalName);
      if (meta.aliases && typeof meta.aliases.length === 'number') {
        for (var i = 0; i < meta.aliases.length && i < 5; i++) names.push(meta.aliases[i]);
      }
      return {
        names: names,
        year: meta.releaseInfo ? toInt(String(meta.releaseInfo).substring(0, 4)) : null,
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

function resolveMeta(id, mediaType) {
  var strId = String(id || '');
  var first = (strId.indexOf('tt') === 0)
    ? fetchTmdbFind(strId, mediaType)
    : fetchTmdbMeta(strId, mediaType);
  return first.then(function (meta) {
    if (meta && meta.names && meta.names[0]) return meta;
    return fetchCinemetaMeta(strId, mediaType);
  }).catch(function () {
    return fetchCinemetaMeta(strId, mediaType);
  });
}

/** Adaylari ad + yil kapisiyla puanlar; sadece /dizi/ hedefleri (dizi/anime). */
function rankCandidates(list, names, year) {
  var scored = [], i, k;
  for (i = 0; i < list.length; i++) {
    var it = list[i];
    if (!it || !it.href || String(it.href).indexOf('/dizi/') !== 0) continue;
    var t = lowerTr(it.title || ''), a = lowerTr(it.altTitle || '');
    var best = 0;
    for (k = 0; k < names.length; k++) {
      var n = lowerTr(names[k]);
      if (!n) continue;
      var sc = 0;
      if (t && t === n) sc = 100;
      else if (a && a === n) sc = 90;
      else if (t && (t.indexOf(n) === 0 || n.indexOf(t) === 0)) sc = 60;
      else if (t && n.indexOf(t) >= 0) sc = 50;
      else if (a && a.indexOf(n) >= 0) sc = 45;
      else if (t && t.indexOf(n) >= 0) sc = 40;
      if (sc > best) best = sc;
    }
    if (!best) continue;
    var iy = toInt(it.year), my = toInt(year);
    if (iy && my && Math.abs(iy - my) > 1) continue; // yil kapisi
    scored.push({ slug: slugFromHref(it.href), href: it.href, score: best, year: iy || null });
  }
  scored.sort(function (x, y) { return y.score - x.score; });
  return scored;
}

// ==========================================================================================
// 9) PICHIVE EMBED COZUMU
// ==========================================================================================

function normalizeQuality(v) {
  var m = /(\d{3,4})/.exec(String(v || ''));
  return m ? m[1] + 'p' : 'auto';
}

/** Embed (pichive) adresini video kaynaklarina cevirir. */
function resolveEmbed(embedUrl, logPrefix) {
  var abs = String(embedUrl).indexOf('//') === 0 ? 'https:' + embedUrl : embedUrl;
  var referer = originOf(abs) + '/';
  return getPage(abs, { referer: referer }).then(function (body) {
    var cfg = extractNpConfig(body);
    if (!cfg) {
      var direct = body.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/gi) || [];
      if (direct.length) {
        var ds = [];
        for (var d = 0; d < direct.length; d++) ds.push({ title: 'Kaynak', quality: '', master: direct[d] });
        return { sources: ds, subtitles: [], referer: referer, label: 'Direct' };
      }
      throw new Error('NP_CONFIG bulunamadi (embed cozulemedi): ' + abs);
    }
    var nonce = '';
    var gateN = cfg.gate && typeof cfg.gate.n === 'string' ? cfg.gate.n.trim() : '';
    if (gateN) {
      nonce = solveGate(gateN);
      console.log(logPrefix + ' gate cozuldu: n=' + gateN + ' nonce=' + (nonce || '-'));
    }
    function suffixFor(u) {
      if (!nonce) return u;
      return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'p=' + nonce;
    }
    var sources = [];
    var cfgSources = _isArray(cfg.sources) ? cfg.sources : [];
    for (var j = 0; j < cfgSources.length; j++) {
      var s = cfgSources[j];
      if (!s || !(s.master || s.url)) continue;
      sources.push({
        title: s.title || s.label || '',
        quality: s.quality || '',
        master: suffixFor(String(s.master || s.url)),
      });
    }
    var subtitles = [];
    var cfgSubs = _isArray(cfg.subtitles) ? cfg.subtitles : [];
    for (var q = 0; q < cfgSubs.length; q++) {
      var st = cfgSubs[q];
      if (!st || !st.url) continue;
      subtitles.push({ label: st.label || 'Altyazi', url: suffixFor(String(st.url)), lang: st.lang || 'tr' });
    }
    return { sources: sources, subtitles: subtitles, referer: referer, label: 'NP' };
  });
}

function streamsFrom(res, ep) {
  var streams = [];
  var subs = [];
  var i;
  for (i = 0; i < res.subtitles.length; i++) {
    var st = res.subtitles[i];
    if (st.url) subs.push({ url: st.url, lang: st.lang || 'tr', label: st.label || 'Altyazi' });
  }
  for (i = 0; i < res.sources.length; i++) {
    var s = res.sources[i];
    if (!s.master) continue;
    var quality = normalizeQuality(s.title || s.quality);
    streams.push({
      name: '\u231c DiziWatch \u231f | ' + res.label + ' | HLS | ' + quality,
      title: ep.seriesTitle ? (ep.seriesTitle + ' ' + toInt(ep.season) + 'x' + toInt(ep.episode)) : '',
      url: s.master,
      quality: quality,
      size: 'Unknown',
      headers: {
        'User-Agent': USER_AGENT,
        'Referer': res.referer,
      },
      subtitles: subs,
    });
  }
  return streams;
}

/** Bolum sayfasini cozer; enc/k -> iframe -> NP_CONFIG -> akislar. */
function episodeToStreams(slug, season, episode, logPrefix) {
  var s = toInt(season), e = toInt(episode);
  var path = '/dizi/' + slug + '/sezon-' + s + '/bolum-' + e;
  return getPage(BASE_URL + path).then(function (html) {
    var ep = normalizeEpisode(html, BASE_URL + path);
    if (ep.blocked) throw new Error('bolum engelli: ' + ep.blocked);
    if (!ep.enc || !ep.k) throw new Error('player.enc/k bulunamadi');
    console.log(logPrefix + ' bolum: ' + (ep.seriesTitle || '') + ' S' + s + 'E' + e);
    var embed = decryptEnc(ep.enc, ep.k);
    if (String(embed).indexOf('//') === 0) embed = 'https:' + embed;
    console.log(logPrefix + ' embed: ' + embed);
    return resolveEmbed(embed, logPrefix).then(function (res) {
      var streams = streamsFrom(res, ep);
      if (streams.length) return streams;
      // yedek: bolum sayfasindaki diger oynatici kaynaklari (?player=ID)
      var alts = [];
      for (var i = 0; i < ep.sources.length; i++) {
        var s2 = ep.sources[i];
        if (s2.href && String(s2.href).indexOf('player=') >= 0 && alts.length < 2) alts.push(s2.href);
      }
      var idx = 0;
      function tryAlt() {
        if (idx >= alts.length) return streams;
        var href = alts[idx++];
        console.log(logPrefix + ' yedek kaynak deneniyor: ' + href);
        return getPage(BASE_URL + href).then(function (html2) {
          var ep2 = normalizeEpisode(html2, BASE_URL + href);
          if (!ep2.enc || !ep2.k) throw new Error('yedekte enc yok');
          var emb2 = decryptEnc(ep2.enc, ep2.k);
          if (String(emb2).indexOf('//') === 0) emb2 = 'https:' + emb2;
          return resolveEmbed(emb2, logPrefix);
        }).then(function (res2) {
          var st2 = streamsFrom(res2, ep);
          if (st2.length) return st2;
          return tryAlt();
        }).catch(function () {
          return tryAlt();
        });
      }
      return tryAlt();
    });
  });
}

// ==========================================================================================
// 10) NUVIO CIKIS + getStreams ANA GIRISI
// ==========================================================================================

function getStreams(id, mediaType, season, episode) {
  if (mediaType === 'movie') return Promise.resolve([]);
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[DiziWatch][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  return resolveMeta(id, mediaType).then(function (meta) {
    var nameIdx = 0;
    function nextName() {
      if (nameIdx >= meta.names.length) {
        throw new Error('diziwatch uzerinde bulunamadi: ' + meta.names.join(' / '));
      }
      var q = meta.names[nameIdx++];
      if (!q) return nextName();
      return searchSite(q).then(function (list) {
        var cands = rankCandidates(list, meta.names, meta.year);
        console.log(logPrefix + ' arama "' + q + '" -> ' + list.length + ' sonuc, ' + cands.length + ' aday');
        if (!cands.length) return nextName();
        return episodeToStreams(cands[0].slug, season, episode, logPrefix).catch(function (err) {
          console.log(logPrefix + ' aday 1 basarisiz (' + (err && err.message ? err.message : err) + '), sonraki aday');
          if (cands.length > 1) return episodeToStreams(cands[1].slug, season, episode, logPrefix);
          throw err;
        });
      });
    }
    return nextName();
  }).then(function (streams) {
    console.log(logPrefix + ' tamamlandi: ' + streams.length + ' akis');
    return streams;
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

// Nuvio yerel scraper sozlesmesi
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getStreams: getStreams,
    _internals: {
      sha256Bytes: sha256Bytes,
      sha512Bytes: sha512Bytes,
      hmacSha512: hmacSha512,
      pbkdf2Sha512: pbkdf2Sha512,
      aes256CbcDecrypt: aes256CbcDecrypt,
      decryptEnc: decryptEnc,
      solveGate: solveGate,
      b64ToBytes: b64ToBytes,
      hexToBytes: hexToBytes,
      utf8Bytes: utf8Bytes,
      bytesUtf8: bytesUtf8,
      collectRsc: collectRsc,
      findJsonObject: findJsonObject,
      findJsonArray: findJsonArray,
      parseJsonLd: parseJsonLd,
      normalizeEpisode: normalizeEpisode,
      extractNpConfig: extractNpConfig,
      resolveEmbed: resolveEmbed,
      searchSite: searchSite,
      rankCandidates: rankCandidates,
      toGoogleProxy: toGoogleProxy,
    },
  };
}

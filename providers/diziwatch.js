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

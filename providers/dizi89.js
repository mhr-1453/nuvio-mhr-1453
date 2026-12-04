// ==========================================================================================
// Dizi89 Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: dizi89-scraper.js (tek dosya Node CLI scraper, dizi89.life) Nuvio saglayici
// bicimine cevirilmistir (ES5 + Promise zinciri, Hermes uyumlu).
//
// Site  : dizi89.life (yabanci dizi + film; Turkce altyazi/dublaj)
// Tur   : Dizi, film, anime
//
// URL YAPISI
//   Dizi detay : /dizi/<slug>             bolum : /dizi/<slug>/sezon/<S>/bolum/<E>
//   Film detay : /film/<slug>
//   Arama      : /ara?q=<q>               (>= 2 karakter)
//   Katalog    : /diziler, /filmler       (?page=N, server-side)
//
// VERI
//   Liste/arama kartlari: <a href=".../dizi|film/<slug>"> + media-card bloklari
//   Sezon/bolum: detay sayfasinda Alpine "x-show=\"activeSeason === N\"" kutulari
//
// VIDEO ZINCIRI (UxPlayer)
//   1. icerik sayfasinda <iframe src="https://<embed-host>/player/<id>">
//   2. embed sayfasindaki inline script obfuscated: atob(reverse(b64)) payload +
//      CryptoJS AES (OpenSSL "Salted__" KDF) ile sifreli; document.write ile
//      gercek oynatici HTML'i yazilir. Cozum icin Node "vm" KULLANILMAZ; bu
//      dosyada saf ES5 crypto gömülü: MD5 + EVP_BytesToKey + AES-256-CBC
//      (MD5/AES-256 Node crypto referansi ile dogrulanmistir).
//   3. Cozumunden UxPlayer config -> file: https://<cdn-host>/<id>/master.m3u8
//      (junk eki "?aztsdxdevfqwea" tipinde, generic temizlenir)
//   4. master.m3u8: 720p (3.0 Mbps) / 1080p (5.0 Mbps) + turkish/english ses
//      + sub_turkish/sub_english altyazi (HLS rendisyon; ayri subtitles gecirilmez)
//   CDN segmentleri "re.*.click" / "one.makesomthingup.click" hostlari; referer
//   GEREKMEZ (canli dogrulandi).
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv" | "anime"
//
// NOTLAR
//   - Eslesme korumasi: TMDB/Cinemeta adlari + yil kapisi (fark > 1 elenir),
//     birebir ad eslesmesi ve dice benzerligi; yanlis dizi/film oynatma onlenir.
//   - Tum regex desenleri ES5 guvenli; async/await, template literal, Map/Set,
//     spread, for...of, URL/Buffer kullanilmaz.
// ==========================================================================================
'use strict';

// Sabitler
var BASE = 'https://dizi89.life';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

/** Oynatici cozumu basarisizsa denenecek CDN hostlari (embed id ile master.m3u8). */
var FALLBACK_CDN_HOSTS = ['https://one.makesomthingup.click'];

// ==========================================================================================
// 0) Metin yardimcilari
// ==========================================================================================

var ENTITIES = [
  ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "'"], ['&apos;', "'"],
  ['&nbsp;', ' '], ['&ndash;', String.fromCharCode(8211)], ['&mdash;', String.fromCharCode(8212)],
  ['&hellip;', String.fromCharCode(8230)],
  ['&uuml;', 'u'], ['&ouml;', 'o'], ['&ccedil;', 'c'],
  ['&Uuml;', 'U'], ['&Ouml;', 'O'], ['&Ccedil;', 'C']
];

function decodeEntities(s) {
  var out = String(s == null ? '' : s);
  var hexRe = /&#x([0-9A-Fa-f]+);/g;
  out = out.replace(hexRe, function (m, h) {
    return String.fromCharCode(parseInt(h, 16));
  });
  var decRe = /&#([0-9]+);/g;
  out = out.replace(decRe, function (m, d) {
    return String.fromCharCode(parseInt(d, 10));
  });
  for (var i = 0; i < ENTITIES.length; i++) {
    out = out.split(ENTITIES[i][0]).join(ENTITIES[i][1]);
  }
  return out;
}

function stripTags(html) {
  var t = String(html == null ? '' : html);
  t = t.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  t = t.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  t = t.replace(/<!--[\s\S]*?-->/g, ' ');
  t = t.replace(/<[^>]+>/g, ' ');
  return decodeEntities(t.replace(/\s+/g, ' ')).trim();
}

function clean(s) {
  return stripTags(s);
}

function toInt(v) {
  var n = parseInt(String(v == null ? '' : v).replace(/[^0-9-]/g, ''), 10);
  return isNaN(n) ? null : n;
}

function attr(tag, name) {
  var re = new RegExp(name + '=["\\u0027]([^"\\u0027]*)["\\u0027]', 'i');
  var m = re.exec(String(tag || ''));
  return m ? decodeEntities(m[1]) : null;
}

/** URL'nin origin kismini verir (URL sinifi kullanmadan). */
function originOf(u) {
  var idx = String(u || '').indexOf('://');
  if (idx === -1) return null;
  var rest = String(u).substring(idx + 3);
  var slash = rest.indexOf('/');
  return String(u).substring(0, idx + 3) + (slash === -1 ? rest : rest.substring(0, slash));
}

/** Goreli yolu mutlak yapar (base: mutlak URL). */
function absolutize(u, base) {
  if (!u) return null;
  u = String(u);
  if (u.indexOf('://') !== -1) return u;
  if (u.indexOf('//') === 0) return 'https:' + u;
  if (u.charAt(0) === '/') return originOf(base) + u;
  return String(base).substring(0, String(base).lastIndexOf('/') + 1) + u;
}

// ==========================================================================================
// 1) Saf ES5 crypto katmani (embed obfuscation cozumu icin)
//    MD5 + EVP_BytesToKey + AES-256-CBC — Node vm/crypto yok, her yerde calisir.
// ==========================================================================================

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function () {
  for (var i = 0; i < 64; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
  B64_LOOKUP['-'] = 62;
  B64_LOOKUP['_'] = 63;
})();

/** base64 string -> bayt dizisi. */
function b64ToBytes(s) {
  s = String(s || '').replace(/[^A-Za-z0-9+\/\-_]/g, '');
  var out = [];
  var acc = 0;
  var bits = 0;
  for (var i = 0; i < s.length; i++) {
    var v = B64_LOOKUP[s.charAt(i)];
    if (v === undefined) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return out;
}

/** ters cevirip base64 coz: embed decoder'inin saf JS karsiligi */
function revB64(s) {
  var r = String(s || '').split('').reverse().join('');
  return b64ToBytes(r);
}

/** bayt dizisi -> UTF-8 string (manuel, ES5). */
function bytesToUtf8(bytes) {
  var out = '';
  var i = 0;
  while (i < bytes.length) {
    var c = bytes[i];
    if (c < 0x80) { out += String.fromCharCode(c); i += 1; }
    else if (c < 0xe0) {
      out += String.fromCharCode(((c & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (c < 0xf0) {
      out += String.fromCharCode(((c & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
      i += 3;
    } else {
      var cp = ((c & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      i += 4;
    }
  }
  return out;
}

/** string -> UTF-8 baytlari (manuel, ES5). */
function utf8ToBytes(s) {
  s = String(s == null ? '' : s);
  var out = [];
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0xd800 || c >= 0xe000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else {
      var cp = 0x10000 + ((c - 0xd800) << 10) + (s.charCodeAt(++i) - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return out;
}

/** MD5 (RFC 1321): bayt dizisi -> 16 bayt. */
function md5Bytes(msg) {
  var S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  var K = [];
  for (var ki = 0; ki < 64; ki++) K[ki] = Math.floor(Math.abs(Math.sin(ki + 1)) * 4294967296);

  var len = msg.length;
  var total = (Math.floor((len + 9) / 64) + 1) * 64;
  var m = new Array(total);
  for (var i = 0; i < len; i++) m[i] = msg[i];
  m[len] = 0x80;
  for (var j = len + 1; j < total; j++) m[j] = 0;
  var bitLen = len * 8;
  for (var k = 0; k < 8; k++) {
    var sh = 8 * k;
    m[total - 8 + k] = sh < 32 ? ((bitLen >>> sh) & 0xff) : 0;
  }

  var a0 = 1732584193, b0 = -271733879, c0 = -1732584194, d0 = 271733878;
  for (var chunk = 0; chunk < total; chunk += 64) {
    var M = [];
    for (var q = 0; q < 16; q++) {
      M[q] = m[chunk + q * 4] | (m[chunk + q * 4 + 1] << 8) | (m[chunk + q * 4 + 2] << 16) | (m[chunk + q * 4 + 3] << 24);
    }
    var A = a0, B = b0, C = c0, D = d0;
    for (var r = 0; r < 64; r++) {
      var F, g;
      if (r < 16) { F = (B & C) | (~B & D); g = r; }
      else if (r < 32) { F = (D & B) | (~D & C); g = (5 * r + 1) % 16; }
      else if (r < 48) { F = B ^ C ^ D; g = (3 * r + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * r) % 16; }
      F = (F + A + K[r] + M[g]) | 0;
      A = D; D = C; C = B;
      B = (B + ((F << S[r]) | (F >>> (32 - S[r])))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  var out = [];
  var words = [a0, b0, c0, d0];
  for (var w = 0; w < 4; w++) {
    out.push(words[w] & 0xff, (words[w] >>> 8) & 0xff, (words[w] >>> 16) & 0xff, (words[w] >>> 24) & 0xff);
  }
  return out;
}

/** OpenSSL EVP_BytesToKey (MD5): key+iv turetimi. */
function evpBytesToKey(passBytes, salt, keyLen, ivLen) {
  var d = [];
  var prev = [];
  while (d.length < keyLen + ivLen) {
    prev = md5Bytes(prev.concat(passBytes, salt));
    d = d.concat(prev);
  }
  return { key: d.slice(0, keyLen), iv: d.slice(keyLen, keyLen + ivLen) };
}

var AES_SBOX = [0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16];
var AES_INV_SBOX = new Array(256);
(function () {
  for (var i = 0; i < 256; i++) AES_INV_SBOX[AES_SBOX[i]] = i;
})();
var AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36, 0x6c, 0xd8];

/** AES-256 round key uretimi (Nk=8, Nr=14): 240 bayt. */
function aesExpandKey256(key) {
  var Nk = 8, Nr = 14;
  var W = new Array(16 * (Nr + 1));
  for (var i = 0; i < Nk * 4; i++) W[i] = key[i];
  var rconIdx = 0;
  for (var kk = Nk; kk < 4 * (Nr + 1); kk++) {
    var temp = [W[(kk - 1) * 4], W[(kk - 1) * 4 + 1], W[(kk - 1) * 4 + 2], W[(kk - 1) * 4 + 3]];
    if (kk % Nk === 0) {
      var rot = [temp[1], temp[2], temp[3], temp[0]];
      var sub = [AES_SBOX[rot[0]], AES_SBOX[rot[1]], AES_SBOX[rot[2]], AES_SBOX[rot[3]]];
      sub[0] ^= AES_RCON[rconIdx++];
      for (var b1 = 0; b1 < 4; b1++) W[kk * 4 + b1] = W[(kk - Nk) * 4 + b1] ^ sub[b1];
    } else if (kk % Nk === 4) {
      for (var b2 = 0; b2 < 4; b2++) W[kk * 4 + b2] = W[(kk - Nk) * 4 + b2] ^ AES_SBOX[temp[b2]];
    } else {
      for (var b3 = 0; b3 < 4; b3++) W[kk * 4 + b3] = W[(kk - Nk) * 4 + b3] ^ temp[b3];
    }
  }
  return W;
}

function aesXtime(a) {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

/** GF(2^8) carpimi. */
function aesGmul(a, b) {
  var r = 0;
  for (var i = 0; i < 8; i++) {
    if (b & 1) r ^= a;
    a = aesXtime(a);
    b >>= 1;
  }
  return r & 0xff;
}

/** Tek AES blok decrypt (16 bayt). */
function aesDecryptBlock(input, W) {
  var Nr = 14;
  var state = input.slice(0, 16);
  var t, i, k, s, col;
  var rkOff = Nr * 16;
  for (i = 0; i < 16; i++) state[i] ^= W[rkOff + i];
  for (var round = Nr - 1; round >= 1; round--) {
    // InvShiftRows (satirlar saga kaydirilir; idx = kolon*4 + satir)
    t = state[13]; state[13] = state[9]; state[9] = state[5]; state[5] = state[1]; state[1] = t;
    t = state[2]; state[2] = state[10]; state[10] = t;
    t = state[6]; state[6] = state[14]; state[14] = t;
    t = state[3]; state[3] = state[7]; state[7] = state[11]; state[11] = state[15]; state[15] = t;
    // InvSubBytes
    for (s = 0; s < 16; s++) state[s] = AES_INV_SBOX[state[s]];
    // AddRoundKey
    rkOff = round * 16;
    for (k = 0; k < 16; k++) state[k] ^= W[rkOff + k];
    // InvMixColumns (14, 11, 13, 9)
    for (col = 0; col < 4; col++) {
      var c0 = state[col * 4], c1 = state[col * 4 + 1], c2 = state[col * 4 + 2], c3 = state[col * 4 + 3];
      state[col * 4] = (aesGmul(c0, 14) ^ aesGmul(c1, 11) ^ aesGmul(c2, 13) ^ aesGmul(c3, 9)) & 0xff;
      state[col * 4 + 1] = (aesGmul(c0, 9) ^ aesGmul(c1, 14) ^ aesGmul(c2, 11) ^ aesGmul(c3, 13)) & 0xff;
      state[col * 4 + 2] = (aesGmul(c0, 13) ^ aesGmul(c1, 9) ^ aesGmul(c2, 14) ^ aesGmul(c3, 11)) & 0xff;
      state[col * 4 + 3] = (aesGmul(c0, 11) ^ aesGmul(c1, 13) ^ aesGmul(c2, 9) ^ aesGmul(c3, 14)) & 0xff;
    }
  }
  // son round
  t = state[13]; state[13] = state[9]; state[9] = state[5]; state[5] = state[1]; state[1] = t;
  t = state[2]; state[2] = state[10]; state[10] = t;
  t = state[6]; state[6] = state[14]; state[14] = t;
  t = state[3]; state[3] = state[7]; state[7] = state[11]; state[11] = state[15]; state[15] = t;
  for (s = 0; s < 16; s++) state[s] = AES_INV_SBOX[state[s]];
  for (k = 0; k < 16; k++) state[k] ^= W[k];
  return state;
}

/** OpenSSL "Salted__" bicimli CryptoJS AES decrypt: baytlar + sifre -> duz metin baytlari. */
function opensslAesDecrypt(data, passBytes) {
  var magic = [0x53, 0x61, 0x6c, 0x74, 0x65, 0x64, 0x5f, 0x5f]; // "Salted__"
  for (var i = 0; i < 8; i++) {
    if (data[i] !== magic[i]) throw new Error('Salted__ basligi yok');
  }
  var salt = data.slice(8, 16);
  var ct = data.slice(16);
  var km = evpBytesToKey(passBytes, salt, 32, 16);
  var W = aesExpandKey256(km.key);
  if (ct.length % 16 !== 0) throw new Error('blok uzunlugu 16 katlami degil: ' + ct.length);
  var out = [];
  var prev = km.iv;
  for (var off = 0; off < ct.length; off += 16) {
    var block = ct.slice(off, off + 16);
    var dec = aesDecryptBlock(block, W);
    for (var b = 0; b < 16; b++) out.push(dec[b] ^ prev[b]);
    prev = block;
  }
  var pad = out.length ? out[out.length - 1] : 0;
  if (pad >= 1 && pad <= 16) out = out.slice(0, out.length - pad);
  return out;
}

// ==========================================================================================
// 2) Embed inline script generic cozumleyici
//    Kalip: decoder = atob(reverse(s)); payload = decoder(uzunLiteral) ->
//    base64 metin ("U2FsdGVk..." = Salted__'in base64'i) -> CryptoJS AES
//    OpenSSL sifresi; ["a","b",...].join('') kalibi = URL'deki junk eki.
// ==========================================================================================

function decodeInlineScript(scriptText) {
  var candidates = [];
  var re = /["']([A-Za-z0-9+\/=_-]{12,})["']/g;
  var m;
  while ((m = re.exec(scriptText))) {
    var lit = m[1];
    if (/^[0-9]+$/.test(lit)) continue;
    try {
      var dec1 = revB64(lit);
      var text1 = bytesToUtf8(dec1);
      var bytes = dec1;
      if (/^[A-Za-z0-9+\/=\r\n]+$/.test(text1) && text1.length >= 24) {
        var dec2 = b64ToBytes(text1);
        if (dec2.length > 16) bytes = dec2;
      }
      candidates.push({ literal: lit, bytes: bytes, text1: text1 });
    } catch (e) { /* atla */ }
  }
  var payload = null;
  var passphrase = '';
  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i];
    if (c.bytes.length > 16 &&
        c.bytes[0] === 0x53 && c.bytes[1] === 0x61 && c.bytes[2] === 0x6c && c.bytes[3] === 0x74) {
      payload = c;
      break;
    }
  }
  for (var j = 0; j < candidates.length; j++) {
    var c2 = candidates[j];
    if (payload && c2 === payload) continue;
    if (c2.text1.length > passphrase.length) passphrase = c2.text1;
  }
  if (!payload) throw new Error('embed payload (Salted__) bulunamadi');

  // ["a","b",...].join('') kalibi: URL'lerdeki junk ekin parcalari
  var junk = '';
  var junkRe = /\[\s*"([^"]{1,12})"\s*(?:,\s*"([^"]{1,12})"\s*){1,6}\]\s*\.\s*join\s*\(\s*['"]['"]\s*\)/;
  var jm = junkRe.exec(scriptText);
  if (jm) {
    var partRe = /"([^"]{1,12})"/g;
    var pm;
    while ((pm = partRe.exec(jm[0]))) junk += pm[1];
  }

  var plainBytes = opensslAesDecrypt(payload.bytes, utf8ToBytes(passphrase));
  var html = bytesToUtf8(plainBytes);
  if (junk) html = html.split(junk).join('');
  return { html: html, passphrase: passphrase, junk: junk, payloadLen: payload.bytes.length };
}

/** Cozulmus oynatici HTML'inden UxPlayer config alanlarini cikarir. */
function extractPlayerConfig(html) {
  var cfg = { file: null, license: null, language: null, adTagUrl: null };
  if (!html) return cfg;
  var fm = /file\s*:\s*["']([^"']+)["']/.exec(html);
  if (fm) cfg.file = fm[1];
  var lm = /license\s*:\s*["']([^"']+)["']/.exec(html);
  if (lm) cfg.license = lm[1];
  var gm = /language\s*:\s*["']([^"']+)["']/.exec(html);
  if (gm) cfg.language = gm[1];
  var am = /adTagUrl\s*:\s*["']([^"']+)["']/.exec(html);
  if (am) cfg.adTagUrl = am[1];
  return cfg;
}

// ==========================================================================================
// 3) Ag katmani (throttle + cookie kavanozu + yeniden deneme)
// ==========================================================================================

var _lastRequestAt = 0;
var _siteCookie = null;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  var wait = _lastRequestAt + 250 - Date.now();
  _lastRequestAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

function baseHeaders(referer, accept) {
  return {
    'User-Agent': USER_AGENT,
    'Accept': accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'sec-ch-ua': '"Chromium";v="126", "Not-A.Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'Referer': referer || BASE + '/',
  };
}

function mergeCookies(existing, incoming) {
  if (!incoming) return existing || null;
  var map = {};
  var i, one, eq;
  var cur = String(existing || '').split(';');
  for (i = 0; i < cur.length; i++) {
    one = cur[i].trim();
    eq = one.indexOf('=');
    if (eq > 0) map[one.substring(0, eq)] = one.substring(eq + 1);
  }
  var add = String(incoming).split(/,(?=[^;]+?=)/);
  for (i = 0; i < add.length; i++) {
    one = add[i].split(';')[0].trim();
    eq = one.indexOf('=');
    if (eq > 0) map[one.substring(0, eq)] = one.substring(eq + 1);
  }
  var out = [];
  for (var k in map) {
    if (Object.prototype.hasOwnProperty.call(map, k)) out.push(k + '=' + map[k]);
  }
  return out.length ? out.join('; ') : (existing || null);
}

/** Set-Cookie basliklarini savunmaci bicimde toplar. */
function cookieFromHeaders(headers) {
  if (!headers) return null;
  var parts = [];
  try {
    var got = typeof headers.get === 'function' ? headers.get('set-cookie') : null;
    if (got) {
      if (typeof got === 'string') parts = got.split(/,(?=[^;]+?=)/);
      else if (typeof got.length === 'number') parts = got;
    }
  } catch (e) { parts = []; }
  if (!parts.length) {
    try {
      var map = headers.map || headers._headers || null;
      var raw = map ? (map['set-cookie'] || map['Set-Cookie']) : null;
      if (raw) parts = typeof raw.length === 'number' ? raw : [String(raw)];
    } catch (e2) { parts = []; }
  }
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var one = String(parts[i]).split(';')[0];
    if (one && one.indexOf('=') !== -1 && out.indexOf(one) === -1) out.push(one);
  }
  return out.length ? out.join('; ') : null;
}

/** Genel istek. Yanit {status, body, headers, finalUrl} dondurur; 403/5xx'te tekrar dener. */
function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    var reqHeaders = Object.assign(baseHeaders(opts.referer, opts.accept), opts.extraHeaders || {});
    if (String(url).indexOf(BASE) === 0 && _siteCookie) reqHeaders['Cookie'] = _siteCookie;
    return fetch(url, {
      method: opts.method || 'GET',
      headers: reqHeaders,
      body: opts.body,
    }).then(function (res) {
      if (String(url).indexOf(BASE) === 0) {
        var got = cookieFromHeaders(res.headers);
        if (got) _siteCookie = mergeCookies(_siteCookie, got);
      }
      return res.text().then(function (body) {
        return { status: res.status, body: body, headers: res.headers, finalUrl: res.url || url };
      });
    });
  }).then(function (r) {
    if (n < 2 && (r.status === 403 || r.status === 429 || r.status >= 500)) {
      return sleep(1500 * (n + 1)).then(function () { return siteGet(url, opts, n + 1); });
    }
    return r;
  }).catch(function (err) {
    if (n < 2) {
      return sleep(600 * (n + 1)).then(function () { return siteGet(url, opts, n + 1); });
    }
    throw err;
  });
}

/** HTML sayfa ceker; 200 degilse hata firlatir. */
function getPage(url, options) {
  return siteGet(url, options).then(function (r) {
    if (r.status !== 200) throw new Error('Sayfa ' + r.status + ': ' + url);
    return r.body;
  });
}

/** JSON istek. */
function getJson(url, options) {
  var opts = Object.assign({ accept: 'application/json, text/plain, */*' }, options || {});
  return siteGet(url, opts).then(function (r) {
    if (r.status !== 200) throw new Error('JSON ' + r.status + ': ' + url);
    try {
      return JSON.parse(r.body);
    } catch (e) {
      throw new Error('JSON cozumleme hatasi: ' + url);
    }
  });
}

// ==========================================================================================
// 4) Sayfa cozumleyiciler (kartlar, sezon/bolum)
// ==========================================================================================

/** Liste/arama sayfasindaki dizi/film kartlari. */
function parseMediaCards(html, base) {
  var cards = [];
  var seen = {};
  var re = /<a\s+href="((?:https?:\/\/[^"]*)?\/(?:dizi|film)\/[^"]+)"[^>]*>([\s\S]{0,5000}?)<\/a>/g;
  var m;
  while ((m = re.exec(html))) {
    var url = absolutize(decodeEntities(m[1]), base);
    if (/\/sezon\/\d+\/bolum\/\d+/.test(url)) continue;
    if (seen[url]) continue;
    seen[url] = 1;
    var block = m[2];
    var slugM = url.match(/\/(?:dizi|film)\/([^\/?#]+)/);
    var card = {
      url: url,
      slug: slugM ? decodeURIComponent(slugM[1]) : null,
      type: url.indexOf('/dizi/') !== -1 ? 'tv' : 'movie',
      title: null,
      year: null
    };
    var imgTag = block.match(/<img[^>]*>/);
    if (imgTag) {
      var alt = attr(imgTag[0], 'alt');
      if (alt) card.title = alt.replace(/\s*posteri$/i, '').trim();
    }
    var titleDiv = block.match(/font-display[^>]*>\s*([^<]*)</);
    if (titleDiv && titleDiv[1].replace(/\s+/g, '').length) card.title = clean(titleDiv[1]);
    var year = block.match(/<span>\s*(1[89][0-9][0-9]|20[0-9][0-9])\s*<\/span>/);
    if (year) card.year = parseInt(year[1], 10);
    if (card.title) cards.push(card);
  }
  return cards;
}

/** Dizi detay sayfasindaki sezon kutulari (Alpine x-show) + bolum kartlari. */
function parseSeasons(html, base) {
  var seasons = [];
  var marker = 'x-show="activeSeason === ';
  var idx = html.indexOf(marker);
  var guard = 0;
  while (idx !== -1 && guard++ < 500) {
    var idM = /x-show="activeSeason === (\d+)"/.exec(html.slice(idx, idx + 60));
    if (!idM) break;
    var next = html.indexOf(marker, idx + marker.length);
    var block = html.slice(idx, next === -1 ? html.length : next);
    var episodes = [];
    var re = /<a[^>]+href="([^"]*\/dizi\/[^"]*\/sezon\/(\d+)\/bolum\/(\d+))"[^>]*>([\s\S]{0,4000}?)<\/a>/g;
    var m;
    while ((m = re.exec(block))) {
      var url = absolutize(decodeEntities(m[1]), base);
      var imgTag = m[4].match(/<img[^>]*>/);
      episodes.push({
        season: parseInt(m[2], 10),
        episode: parseInt(m[3], 10),
        title: imgTag ? (attr(imgTag[0], 'alt') || null) : null,
        url: url
      });
    }
    var seen = {};
    var uniq = [];
    for (var i = 0; i < episodes.length; i++) {
      if (!seen[episodes[i].url]) { seen[episodes[i].url] = 1; uniq.push(episodes[i]); }
    }
    seasons.push({ number: parseInt(idM[1], 10), episodes: uniq });
    idx = next;
  }
  return seasons;
}

/** (S,E) eslesmesi: sezon kutularindan, yoksa tum sayfa regex yedegi. */
function findEpisodeUrl(html, base, season, episode) {
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;
  var seasons = parseSeasons(html, base);
  for (var i = 0; i < seasons.length; i++) {
    if (seasons[i].number !== s) continue;
    for (var j = 0; j < seasons[i].episodes.length; j++) {
      if (seasons[i].episodes[j].episode === e) return seasons[i].episodes[j].url;
    }
    // sezon kutusu eslesmedi: sira numarasi ile dene
    if (e <= seasons[i].episodes.length) return seasons[i].episodes[e - 1].url;
  }
  var re = new RegExp('href="([^"]*/dizi/[^"]*/sezon/' + s + '/bolum/' + e + ')"', 'i');
  var m = re.exec(html);
  if (m) return absolutize(decodeEntities(m[1]), base);
  return null;
}

// ==========================================================================================
// 5) HLS master cozumleyici
// ==========================================================================================

function parseM3u8Attrs(str) {
  var out = {};
  var re = /([A-Za-z0-9_-]+)=("[^"]*"|[^,]*)/g;
  var m;
  while ((m = re.exec(str))) {
    var v = m[2].trim();
    if (v.charAt(0) === '"') v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** master.m3u8 -> {master, quality, variants}. */
function parseMaster(text, masterUrl) {
  var lines = text.split(/\r?\n/);
  var variants = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (line.indexOf('#EXT-X-STREAM-INF:') !== 0) continue;
    var b = parseM3u8Attrs(line.slice('#EXT-X-STREAM-INF:'.length));
    var uri = null;
    for (var j = i + 1; j < lines.length; j++) {
      var l2 = lines[j].trim();
      if (l2 && l2.charAt(0) !== '#') { uri = l2; i = j; break; }
    }
    var res = b.RESOLUTION || null;
    variants.push({
      quality: res ? res.split('x')[1] + 'p' : null,
      resolution: res,
      bandwidth: b.BANDWIDTH ? parseInt(b.BANDWIDTH, 10) : null,
      url: uri ? absolutize(uri, masterUrl) : null
    });
  }
  var best = null;
  for (var v = 0; v < variants.length; v++) {
    if (!best || (variants[v].bandwidth || 0) > (best.bandwidth || 0)) best = variants[v];
  }
  return {
    master: masterUrl,
    isMaster: variants.length > 0,
    quality: best ? best.quality : null,
    variants: variants
  };
}

// ==========================================================================================
// 6) Eslesme yardimcilari (TMDB/Cinemeta -> site arama kaydi)
// ==========================================================================================

function normalizeTitle(s) {
  var map = { 'ı': 'i', 'İ': 'i', 'ş': 's', 'Ş': 's', 'ğ': 'g', 'Ğ': 'g', 'ü': 'u', 'Ü': 'u', 'ö': 'o', 'Ö': 'o', 'ç': 'c', 'Ç': 'c', 'â': 'a', 'î': 'i', 'û': 'u', 'ê': 'e', 'é': 'e' };
  var out = '';
  var str = String(s || '');
  for (var i = 0; i < str.length; i++) {
    var c = map[str[i]];
    out += (typeof c !== 'undefined') ? c : str[i];
  }
  return out.toLowerCase();
}

function normalizeForCompare(s) {
  return normalizeTitle(String(s || '')).replace(/[^a-z0-9]+/g, '');
}

function diceSimilarity(a, b) {
  var s1 = normalizeTitle(a);
  var s2 = normalizeTitle(b);
  if (s1 === s2) return 100;
  if (s1.length < 2 || s2.length < 2) return 0;
  var bigrams1 = {};
  var count1 = 0;
  for (var i = 0; i < s1.length - 1; i++) {
    var g = s1.substring(i, i + 2);
    bigrams1[g] = (bigrams1[g] || 0) + 1;
    count1++;
  }
  var count2 = 0;
  var hits = 0;
  for (var j = 0; j < s2.length - 1; j++) {
    var g2 = s2.substring(j, j + 2);
    count2++;
    if (bigrams1[g2]) { hits++; bigrams1[g2]--; }
  }
  return Math.round((2 * hits / (count1 + count2)) * 100);
}

function commonPrefixLen(a, b) {
  var n = Math.min(a.length, b.length);
  var p = 0;
  while (p < n && a.charAt(p) === b.charAt(p)) p++;
  return p;
}

/**
 * Arama sonucu icinden en iyi eslesmeyi secer (ad+tip > ad+yil).
 * Yil farki 1 yildan fazlaysa aday elenir; yil farki tam 1 ise gevsek
 * (dice) eslesme kullanilmaz.
 */
function pickBestMatch(items, names, year, wantType) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < (items || []).length; i++) {
    var it = items[i];
    if (!it || !it.title || !it.url) continue;
    var itYear = toInt(it.year);
    var yearKnown = !!year && !!itYear;
    if (yearKnown && Math.abs(itYear - year) > 1) continue;
    var nameScore = 0;
    var itNorm = normalizeForCompare(it.title);
    for (var j = 0; j < names.length; j++) {
      if (!names[j]) continue;
      var nb = normalizeForCompare(names[j]);
      var eq = itNorm === nb;
      var pfxOk = commonPrefixLen(itNorm, nb) >= 10 && (!yearKnown || itYear === year);
      var sim = (yearKnown && itYear !== year) ? 0 : diceSimilarity(it.title, names[j]);
      var cand;
      if (eq) cand = 85;
      else if (pfxOk) cand = Math.max(75, sim * 0.85);
      else if (nb.length >= 6 && itNorm.indexOf(nb) !== -1) cand = 75;
      else cand = sim * 0.85;
      if (cand > nameScore) nameScore = cand;
    }
    var score = nameScore;
    if (yearKnown) score += (itYear === year) ? 15 : 8;
    if (wantType === 'movie' && it.type === 'movie') score += 5;
    if (wantType !== 'movie' && it.type !== 'movie') score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 60 ? best : null;
}

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&append_to_response=external_ids';
  return getJson(url, { referer: 'https://www.themoviedb.org/' }).then(function (j) {
    var names = [j.name || j.title];
    if (j.original_name) names.push(j.original_name);
    if (j.original_title) names.push(j.original_title);
    var date = j.first_air_date || j.release_date || '';
    return {
      names: names,
      year: parseInt(String(date).substring(0, 4), 10) || null,
      type: type
    };
  });
}

function fetchTmdbFindMeta(imdbId, mediaType) {
  var url = TMDB_BASE_URL + '/find/' + imdbId + '?api_key=' + TMDB_API_KEY + '&external_source=imdb_id&language=tr-TR';
  return getJson(url, { referer: 'https://www.themoviedb.org/' }).then(function (j) {
    var rec = null, type = mediaType === 'movie' ? 'movie' : 'tv';
    if (type === 'movie' && j.movie_results && j.movie_results.length) rec = j.movie_results[0];
    else if (type !== 'movie' && j.tv_results && j.tv_results.length) rec = j.tv_results[0];
    else if (j.movie_results && j.movie_results.length) { rec = j.movie_results[0]; type = 'movie'; }
    else if (j.tv_results && j.tv_results.length) { rec = j.tv_results[0]; type = 'tv'; }
    if (!rec) throw new Error('TMDB find kaydi bos: ' + imdbId);
    var names = [rec.title || rec.name];
    if (rec.original_title) names.push(rec.original_title);
    if (rec.original_name) names.push(rec.original_name);
    var date = rec.release_date || rec.first_air_date || '';
    return { names: names, year: parseInt(String(date).substring(0, 4), 10) || null, type: type };
  });
}

function fetchCinemetaMeta(id, mediaType) {
  var types = mediaType === 'movie' ? ['movie', 'series'] : ['series', 'movie'];
  var idx = 0;
  function tryType() {
    if (idx >= types.length) throw new Error('Cinemeta kaydi bulunamadi: ' + id);
    var url = CINEMETA_URL + types[idx++] + '/' + id + '.json';
    return siteGet(url, { accept: 'application/json', referer: 'https://v3-cinemeta.strem.io/' }).then(function (r) {
      if (r.status !== 200) return tryType();
      var j = JSON.parse(r.body);
      var meta = j.meta || {};
      var names = [meta.name];
      if (meta.originalName) names.push(meta.originalName);
      if (meta.aliases && typeof meta.aliases.length === 'number') {
        for (var i = 0; i < meta.aliases.length && i < 5; i++) names.push(meta.aliases[i]);
      }
      return { names: names, year: toInt(String(meta.releaseInfo || '').substring(0, 4)), type: types[idx - 1] === 'movie' ? 'movie' : 'tv' };
    });
  }
  return tryType();
}

/** Site aramasi: /ara?q= -> kart listesi. */
function siteSearch(query) {
  var url = BASE + '/ara?q=' + encodeURIComponent(query);
  return getPage(url).then(function (html) {
    return parseMediaCards(html, BASE);
  });
}

/** TMDB/IMDB id -> site kart eslesmesi (ad sirasiyla arama + yil kapisi). */
function resolveItem(id, mediaType) {
  var isImdb = typeof id === 'string' && id.indexOf('tt') === 0;
  var metaTask = isImdb
    ? fetchTmdbFindMeta(id, mediaType).catch(function () {
        return fetchCinemetaMeta(id, mediaType);
      })
    : fetchTmdbMeta(id, mediaType);

  return metaTask.then(function (meta) {
    var names = [];
    for (var i = 0; i < meta.names.length; i++) {
      if (meta.names[i]) names.push(meta.names[i]);
    }
    if (!names.length) throw new Error('Baslik adi bulunamadi (id: ' + id + ')');
    var wantType = meta.type === 'movie' ? 'movie' : 'tv';
    var tryIndex = 0;
    function tryNext() {
      if (tryIndex >= names.length) {
        throw new Error('Dizi89 uzerinde bulunamadi: ' + names.join(' / '));
      }
      var query = names[tryIndex++];
      return siteSearch(query).then(function (items) {
        var match = pickBestMatch(items, names, meta.year, wantType);
        if (match) return match;
        return tryNext();
      });
    }
    return tryNext();
  });
}

// ==========================================================================================
// 7) Oynatici zinciri: iframe -> embed obfuscation -> UxPlayer file -> master.m3u8
// ==========================================================================================

/** Icerik sayfasindaki <iframe> oynatici adresini bulur. */
function embedFromPage(pageHtml, pageUrl) {
  var m = /<iframe[^>]+src=["']([^"']+)["']/i.exec(pageHtml);
  if (!m) m = /src=["'](https?:\/\/[^"']+\/player\/[^"']+)["']/i.exec(pageHtml);
  if (!m) throw new Error('Oynatici iframe bulunamadi: ' + pageUrl);
  var embedUrl = absolutize(decodeEntities(m[1]), pageUrl);
  var idM = embedUrl.match(/\/player\/([^\/?#]+)/);
  return {
    embedUrl: embedUrl,
    embedId: idM ? decodeURIComponent(idM[1]) : null,
    embedHost: originOf(embedUrl)
  };
}

/** Embed sayfasini indirip obfuscation katmanini saf JS ile cozer. */
function decryptEmbed(embedUrl) {
  return getPage(embedUrl, { referer: BASE + '/' }).then(function (html) {
    var m = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/i.exec(html);
    if (!m) throw new Error('Embed inline script bulunamadi: ' + embedUrl);
    var dec = decodeInlineScript(m[1]);
    var cfg = extractPlayerConfig(dec.html);
    cfg.embedUrl = embedUrl;
    cfg.embedId = (embedUrl.match(/\/player\/([^\/?#]+)/) || [])[1] || null;
    return cfg;
  });
}

/** Icerik sayfasindan master.m3u8 adresini ve kalitesini cozer. */
function resolvePlayer(contentUrl) {
  return getPage(contentUrl).then(function (pageHtml) {
    var embed = embedFromPage(pageHtml, contentUrl);
    return decryptEmbed(embed.embedUrl).then(function (cfg) {
      if (cfg.file) return cfg.file;
      // yedek: CDN hostlari + embed id
      var hosts = FALLBACK_CDN_HOSTS.slice();
      if (embed.embedHost && embed.embedHost.indexOf('dizi89') === -1) hosts.push(embed.embedHost);
      var tryIdx = 0;
      function tryHost() {
        if (tryIdx >= hosts.length) throw new Error('UxPlayer file alani cozulemedi: ' + embed.embedUrl);
        var cand = hosts[tryIdx++].replace(/\/+$/, '') + '/' + embed.embedId + '/master.m3u8';
        return siteGet(cand, { accept: 'application/vnd.apple.mpegurl,*/*' }).then(function (r) {
          if (r.status === 200 && r.body.indexOf('#EXTM3U') !== -1) return cand;
          return tryHost();
        });
      }
      return tryHost();
    });
  }).then(function (masterUrl) {
    return siteGet(masterUrl, { accept: 'application/vnd.apple.mpegurl,*/*' }).then(function (r) {
      if (r.status !== 200 || r.body.indexOf('#EXTM3U') === -1) {
        // master cekilemediyse URL'yi yine de dondurur (oynatici dener)
        return { master: masterUrl, quality: null };
      }
      var parsed = parseMaster(r.body, masterUrl);
      return { master: parsed.master, quality: parsed.quality, variants: parsed.variants };
    });
  });
}

// ==========================================================================================
// 8) Nuvio cikti: getStreams
// ==========================================================================================

function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[Dizi89][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var wantMovie = mediaType === 'movie';

  return resolveItem(id, mediaType).then(function (item) {
    console.log(logPrefix + ' eslesme { title: ' + item.title + ', tip: ' + item.type + ', url: ' + item.url + ' }');
    var isMovie = wantMovie || item.type === 'movie';
    if (isMovie) {
      return resolvePlayer(item.url).then(function (player) {
        var headers = {
          'User-Agent': USER_AGENT,
          'Referer': BASE + '/',
        };
        return [{
          name: '⌜ Dizi89 ⌟ | HLS' + (player.quality ? ' | ' + player.quality : ''),
          title: item.title || '',
          url: player.master,
          quality: player.quality || 'HLS',
          size: 'Unknown',
          headers: headers,
          subtitles: [],
        }];
      });
    }
    var s = toInt(season) || 1;
    var e = toInt(episode) || 1;
    return getPage(item.url, { referer: BASE + '/' }).then(function (seriesHtml) {
      var epUrl = findEpisodeUrl(seriesHtml, BASE, s, e);
      if (!epUrl) throw new Error('bolum bulunamadi: S' + s + 'E' + e + ' (' + item.url + ')');
      console.log(logPrefix + ' bolum eslesti { S' + s + 'E' + e + ', url: ' + epUrl + ' }');
      return resolvePlayer(epUrl);
    }).then(function (player) {
      var headers = {
        'User-Agent': USER_AGENT,
        'Referer': BASE + '/',
      };
      var epTitle = (item.title || '') + ' ' + s + 'x' + (e < 10 ? '0' + e : e);
      return [{
        name: '⌜ Dizi89 ⌟ | HLS' + (player.quality ? ' | ' + player.quality : ''),
        title: epTitle,
        url: player.master,
        quality: player.quality || 'HLS',
        size: 'Unknown',
        headers: headers,
        subtitles: [],
      }];
    });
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
  module.exports = { getStreams: getStreams };
}

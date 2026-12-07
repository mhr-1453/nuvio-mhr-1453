// ==========================================================================================
// HdFilmDiziIzle Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: hdfilmdiziizle-scraper.js (tek dosya Node scraper) Nuvio saglayici bicimine
// cevirilmistir (ES5 + Promise zinciri, Hermes uyumlu).
//
// Site  : hdfilmdiziizle.com (WordPress + "playhd" temasi + JetEngine)
// Tur   : Film, dizi (Turkce dublaj / altyazi)
//
// URL YAPISI
//   Film    : /film/<slug>            bolum : /bolum/<slug>
//   Dizi    : /dizi/<slug>            sezon butonlari + phd-episode-card kartlari
//   Arama   : REST /wp-json/wp/v2/search (yedek: /?s=<terim> HTML)
//   Liste   : /film/, /dizi/ (sayfali)
//
// VERI
//   Metadata : JSON-LD (Movie / TVSeries), .phd-single-title, .phd-meta-item,
//              .phd-genre-tag, .phd-hero-poster / .phd-hero-backdrop
//   Oynatici : #playhd-buttons[data-jet-post-id][data-source-profile]
//              -> button.playhd-btn[data-source="<kaynak>"]
//              Kaynaklar HTML'e gomulu + POST admin-ajax get_jet_sources
//
// VIDEO ZINCIRI
//   1. POST admin-ajax.php  action=get_source_url & post_id=<id> & source=<kaynak>
//   2. Yanit: AES-256-CBC sifreli base64 metin
//      key = "0123456789abcdef0123456789abcdef" (32 karakter), iv = "abcdef9876543210"
//      Cozum saf ES5 crypto ile yapilir (Node crypto/Buffer KULLANILMAZ).
//   3. Cozulen metin = iframe src (embed adresi); embed sayfasindan m3u8/mp4/mpd
//      adresleri cikarilir (TUM atob(...) gizli bloklari acilir, ic ice iframe'ler
//      2 seviyeye kadar takip edilir).
//   4. Master m3u8: en yuksek cozunurluk etiketi + EXT-X-MEDIA altyazi izleri.
//      200 dondugu halde m3u8 olmayan adresler oynaticiya GONDERILMEZ
//      (ExoPlayer HTML'i konteyner sanip PARSING_CONTAINER_UNSUPPORTED verir).
//      Embed sayfasinin kendisi de asla akis adresi olarak sunulmaz.
//
// CLOUDFLARE
//   Site "Just a moment!" / Turnstile kullanir. Istek zinciri
//   DIRECT -> TRANSLATE (translate.goog) -> ALLOWORIGINS -> CODETABS -> CORSLOL
//   hata durumunda otomatik sonraki kanala gecer; temiz yanit yoksa en dolu
//   govde secilir.
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv" | "anime"
//
// NOTLAR
//   - Eslesme korumasi: TMDB tr-TR adlari + yil kapisi (fark > 1 elenir),
//     birebir ad eslesmesi ve dice benzerligi; yanlis dizi/film oynatma onlenir.
//   - IMDB id'ler TMDB /find uzerinden Turkce adla dondurulur (yedek: Cinemeta).
//   - async/await, ok fonksiyon, template literal, Map/Set, spread, for...of,
//     URL/Buffer kullanilmaz — tamami ES5 Promise zinciri.
// ==========================================================================================
'use strict';

// Sabitler
var BASE = 'https://www.hdfilmdiziizle.com';
var API_BASE = BASE + '/wp-admin/admin-ajax.php';
var REST_BASE = BASE + '/wp-json/wp/v2';

var AES_KEY = '0123456789abcdef0123456789abcdef'; // 32 karakter -> AES-256
var AES_IV = 'abcdef9876543210';                  // 16 karakter

var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

// Kaynak anahtari -> etiket (tema PLAYHD kaynaklari)
var SOURCE_LABELS = {
  ufilm_url: 'UHD',
  ufilm_altyazili_url: 'UHD (Altyazili)',
  kaynak5_url: 'Kaynak 5',
  web_vidmoly_url: 'VidMoly',
  web_vidmoly_altyazili_url: 'VidMoly (Altyazili)',
  dizibox_moly: 'VidMoly',
  vidmoly_url: 'VidMoly',
  web_okru_url: 'Okru',
  web_okru_altyazili_url: 'Okru (Altyazili)',
  okru_url: 'Okru',
  cehennem_url: 'PlayHD',
  vidrame_url: 'Vidrame',
  best_url: 'Best',
  kaynak4_url: 'Kaynak 4',
  kaynak4_fallback_url: 'Kaynak 4 (yedek)',
  fragman_url: 'Fragman',
};

var MAX_SOURCE_TRIES = 6; // oynatici kaynak deneme ust siniri

// ==========================================================================================
// 0) Metin yardimcilari
// ==========================================================================================

var ENTITIES = [
  ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "'"], ['&apos;', "'"],
  ['&nbsp;', ' '], ['&ndash;', String.fromCharCode(8211)], ['&mdash;', String.fromCharCode(8212)],
  ['&hellip;', String.fromCharCode(8230)], ['&middot;', String.fromCharCode(183)],
  ['&uuml;', 'u'], ['&ouml;', 'o'], ['&ccedil;', 'c'], ['&Uuml;', 'U'], ['&Ouml;', 'O'], ['&Ccedil;', 'C'],
  ['&eacute;', 'e'], ['&egrave;', 'e'], ['&iacute;', 'i'], ['&ntilde;', 'n'],
  ['&ldquo;', String.fromCharCode(8220)], ['&rdquo;', String.fromCharCode(8221)],
  ['&lsquo;', String.fromCharCode(8216)], ['&rsquo;', String.fromCharCode(8217)],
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
  var re = new RegExp('[\\s]' + name + '=["\\u0027]([^"\\u0027]*)["\\u0027]', 'i');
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

/** translate.goog gibi relay adreslerini orijinale cevirir; _x_tr_ parametrelerini temizler. */
function deRelay(url) {
  if (!url) return url;
  var out = String(url).replace(/amp%3B/gi, '&').replace(/&amp;/gi, '&');
  var tm = /https?:\/\/([a-z0-9-]+)\.translate\.goog/i.exec(out);
  if (tm) {
    var host = tm[1].split('-').join('.');
    if (host.indexOf('www.') !== 0) host = 'www.' + host;
    out = out.replace(tm[0], 'https://' + host);
  }
  var trRe = /([?&])_x_tr_[a-z]+=[^&#]*/gi;
  out = out.replace(trRe, '$1');
  // param temizliginden sonra bos kalan sorgu izlerini sil (?&, &&, sondaki ? veya &)
  out = out.replace(/\?&+/g, '?').replace(/&{2,}/g, '&').replace(/[?&]$/, '');
  return out;
}

/** Sayfalardaki meta etiketinden content degeri (og:image vb). */
function getMeta(html, name) {
  var esc = name.split('.').join('[.]');
  var re = new RegExp('<meta[^>]+(?:name|property)=["\\u0027]' + esc + '["\\u0027][^>]*>', 'i');
  var m = re.exec(String(html || ''));
  if (!m) return null;
  var c = m[0].match(new RegExp('content=["\\u0027]([^"\\u0027]*)["\\u0027]', 'i'));
  return c ? decodeEntities(c[1]) : null;
}

/** Sayfadaki tum <a href> linkleri ({href, text, raw}). */
function extractLinks(html) {
  var out = [];
  var re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  while ((m = re.exec(html))) {
    out.push({ href: deRelay(m[1]), text: stripTags(m[2]), raw: m[0] });
  }
  return out;
}

/** HTML'den JSON-LD bloklarini cikarir (@graph dugumleri duzlestirilir). */
function extractJsonLd(html) {
  var out = [];
  var re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  var m;
  while ((m = re.exec(html))) {
    var raw = decodeEntities(m[1]).trim();
    if (!raw) continue;
    try {
      var parsed = JSON.parse(raw);
      if (Object.prototype.toString.call(parsed) === '[object Array]') {
        for (var i = 0; i < parsed.length; i++) out.push(parsed[i]);
      } else out.push(parsed);
    } catch (e) { /* bozuk blok: atla */ }
  }
  var flat = [];
  for (var j = 0; j < out.length; j++) {
    var node = out[j];
    if (node && Object.prototype.toString.call(node['@graph']) === '[object Array]') {
      for (var k = 0; k < node['@graph'].length; k++) flat.push(node['@graph'][k]);
    } else if (node) flat.push(node);
  }
  return flat;
}

function pickLd(nodes, types) {
  for (var t = 0; t < types.length; t++) {
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      var nt = n['@type'];
      if (nt === types[t]) return n;
      if (Object.prototype.toString.call(nt) === '[object Array]' && nt.indexOf(types[t]) !== -1) return n;
    }
  }
  return null;
}

/** Sayilar: "7,4" -> 7.4 */
function parseRating(s) {
  var t = String(s == null ? '' : s).replace(/[^0-9.,]/g, '');
  if (!t) return null;
  var n = parseFloat(t.replace(',', '.'));
  return isFinite(n) ? n : null;
}

/** Binlik ayracli sayi: "1.676" -> 1676 */
function parseCount(s) {
  var t = String(s == null ? '' : s).replace(/[^0-9]/g, '');
  if (!t) return null;
  var n = parseInt(t, 10);
  return isFinite(n) ? n : null;
}

// ==========================================================================================
// 1) Saf ES5 crypto katmani (admin-ajax AES-256-CBC cozumu icin)
//    base64/hex -> bayt -> AES-256-CBC (PKCS7) -> UTF-8. Node crypto/Buffer yok.
// ==========================================================================================

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function () {
  for (var i = 0; i < 64; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
  B64_LOOKUP['-'] = 62;
  B64_LOOKUP['_'] = 63;
})();

/** base64 / base64url string -> bayt dizisi. */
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
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return out;
}

function hexToBytes(hex) {
  var out = [];
  for (var i = 0; i + 1 < hex.length; i += 2) {
    out.push(parseInt(hex.substring(i, i + 2), 16));
  }
  return out;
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

/** AES-256-CBC decrypt (PKCS7 dolgu temizligi ile). */
function aesCbcDecrypt(data, keyBytes, ivBytes) {
  var W = aesExpandKey256(keyBytes);
  if (data.length === 0 || data.length % 16 !== 0) throw new Error('blok uzunlugu 16 katlami degil: ' + data.length);
  var out = [];
  var prev = ivBytes.slice(0, 16);
  for (var off = 0; off < data.length; off += 16) {
    var block = data.slice(off, off + 16);
    var dec = aesDecryptBlock(block, W);
    for (var b = 0; b < 16; b++) out.push(dec[b] ^ prev[b]);
    prev = block;
  }
  var pad = out.length ? out[out.length - 1] : 0;
  if (pad >= 1 && pad <= 16) out = out.slice(0, out.length - pad);
  return out;
}

/**
 * admin-ajax "get_source_url" yanitini cozer.
 * Girdi base64 / base64url / hex olabilir; sunucu "base64(base64)" gibi
 * cift katmanli da gonderebilir.
 * @returns {string|null} cozulen metin (genellikle iframe src)
 */
function decryptPayload(payload) {
  if (!payload) return null;
  var cleanStr = String(payload).trim();
  if (!cleanStr || cleanStr === '0' || cleanStr === 'error' || cleanStr === '-1') return null;
  cleanStr = cleanStr.replace(/\s+/g, '');
  if (cleanStr.length > 1 && cleanStr.charAt(0) === '"' && cleanStr.charAt(cleanStr.length - 1) === '"') {
    cleanStr = cleanStr.slice(1, -1);
  }

  var keyBytes = utf8ToBytes(AES_KEY);
  var ivBytes = utf8ToBytes(AES_IV);
  var candidates = [];

  // base64 adayi (16 baytin katli olmali)
  if (/^[A-Za-z0-9+\/=\-_.]+$/.test(cleanStr)) {
    var buf = b64ToBytes(cleanStr);
    if (buf.length && buf.length % 16 === 0) candidates.push(buf);
  }
  // hex adayi
  if (/^[0-9a-f]+$/i.test(cleanStr) && cleanStr.length % 32 === 0) {
    candidates.push(hexToBytes(cleanStr));
  }

  // tum adaylar denenir; URL bicimli sonuc onceliklidir, digerleri yedektir
  var plainFallback = null;
  for (var i = 0; i < candidates.length; i++) {
    try {
      var outBytes = aesCbcDecrypt(candidates[i], keyBytes, ivBytes);
      if (!outBytes.length) continue;
      var trimmed = bytesToUtf8(outBytes).trim();
      if (!trimmed) continue;
      // cift katman: cozulen metin de base64 ise bir kez daha coz
      if (/^[A-Za-z0-9+/=]{16,}$/.test(trimmed)) {
        try {
          var inner = b64ToBytes(trimmed);
          if (inner.length && inner.length % 16 === 0) {
            var out2 = bytesToUtf8(aesCbcDecrypt(inner, keyBytes, ivBytes)).trim();
            if (/^https?:\/\//i.test(out2)) return out2;
          }
        } catch (e2) { /* tek katmanla devam */ }
      }
      if (/^https?:\/\//i.test(trimmed) || trimmed.indexOf('//') === 0) return trimmed;
      // kontrol karakteri iceren sonucu ele (yanlis aday cozumu)
      if (!/[\u0000-\u0008\u000e-\u001f]/.test(trimmed) && !plainFallback) plainFallback = trimmed;
    } catch (e) { /* sonraki aday */ }
  }
  return plainFallback;
}

// ==========================================================================================
// 2) Ag katmani: Cloudflare kanal zinciri
//    DIRECT -> TRANSLATE -> ALLOWORIGINS -> CODETABS -> CORSLOL
// ==========================================================================================

var _lastRequestAt = 0;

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
    'Referer': referer || BASE + '/',
  };
}

/** Tek fetch; {status, body, finalUrl} dondurur. */
function rawFetch(url, opts) {
  var o = opts || {};
  return throttle().then(function () {
    return fetch(url, {
      method: o.method || 'GET',
      headers: o.headers || baseHeaders(o.referer, o.accept),
      body: o.body || undefined,
    }).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body, finalUrl: res.url || url };
      });
    });
  });
}

var CF_MARKERS = [
  'Just a moment...',
  'Bir dakika lutfen',
  'Attention Required!',
  'cf-browser-verification',
  'challenge-platform',
  '__cf_chl',
  'Checking your browser',
];

function isCloudflareBlock(body, status) {
  if (!body) return true;
  var head = String(body).slice(0, 4000);
  for (var i = 0; i < CF_MARKERS.length; i++) {
    if (head.indexOf(CF_MARKERS[i]) !== -1) return true;
  }
  if (status === 403 || status === 429 || status >= 500) return true;
  return false;
}

/** Google Translate relay uzerinden GET. */
function fetchTranslate(url) {
  var host = String(url).replace(/^https?:\/\//i, '').split('/')[0].replace(/\./g, '-');
  var path = String(url).replace(/^https?:\/\/[^/]+/, '');
  var sep = path.indexOf('?') !== -1 ? '&' : '?';
  var tUrl = 'https://' + host + '.translate.goog' + path + sep + '_x_tr_sl=tr&_x_tr_tl=en&_x_tr_hl=en';
  return rawFetch(tUrl, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,application/xhtml+xml,*/*' } });
}

function fetchAllOrigins(url) {
  return rawFetch('https://api.allorigins.win/raw?url=' + encodeURIComponent(url), {
    headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' },
  });
}

function fetchCodeTabs(url) {
  return rawFetch('https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(url), {
    headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' },
  });
}

function fetchCorsLol(url) {
  return rawFetch('https://api.cors.lol/?url=' + encodeURIComponent(url), {
    headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' },
  });
}

/**
 * GET istegi: kanal sirasiyla dener, ilk temiz yaniti dondurur.
 * Temiz yanit yoksa CF olmayan en dolu govdeyi (yoksa en dolu govdeyi) verir.
 */
function siteGet(url, opts) {
  var o = opts || {};
  var seen = [];
  var lastErr = null;
  var directTries = 2;

  function directAttempt(n) {
    return rawFetch(url, {
      method: 'GET',
      headers: Object.assign(baseHeaders(o.referer, o.accept), o.extraHeaders || {}),
    }).then(function (r) {
      if (r.body) seen.push(r);
      if (r.status >= 200 && r.status < 400 && !isCloudflareBlock(r.body, r.status)) return r;
      if (n + 1 < directTries) return sleep(900).then(function () { return directAttempt(n + 1); });
      return tryChannel(0);
    }).catch(function (e) {
      lastErr = e;
      if (n + 1 < directTries) return sleep(900).then(function () { return directAttempt(n + 1); });
      return tryChannel(0);
    });
  }

  var CHANNELS = [
    { name: 'TRANSLATE', fn: fetchTranslate },
    { name: 'ALLOWORIGINS', fn: fetchAllOrigins },
    { name: 'CODETABS', fn: fetchCodeTabs },
    { name: 'CORSLOL', fn: fetchCorsLol },
  ];

  function tryChannel(i, attemptNo) {
    if (i >= CHANNELS.length) return pickFallback();
    var ch = CHANNELS[i];
    var n = attemptNo || 0;
    return ch.fn(url).then(function (r) {
      if (r.body) seen.push(r);
      if (r.status >= 200 && r.status < 400 && !isCloudflareBlock(r.body, r.status)) {
        r.channel = ch.name;
        return r;
      }
      // 429 / gecici hata: ayni kanalda kisa bekleme sonrasi bir kez daha dene
      if (n + 1 < 2) {
        return sleep(r.status === 429 ? 3200 : 1400).then(function () {
          return tryChannel(i, n + 1);
        });
      }
      return tryChannel(i + 1);
    }).catch(function (e) {
      lastErr = e;
      if (n + 1 < 2) return sleep(1600).then(function () { return tryChannel(i, n + 1); });
      return tryChannel(i + 1);
    });
  }

  function pickFallback() {
    var clean = [];
    for (var i = 0; i < seen.length; i++) {
      if (!isCloudflareBlock(seen[i].body, seen[i].status)) clean.push(seen[i]);
    }
    var pool = clean.length ? clean : seen;
    if (pool.length) {
      pool.sort(function (a, b) { return (b.body || '').length - (a.body || '').length; });
      return pool[0];
    }
    throw lastErr || new Error('Hicbir kanal yanit vermedi: ' + url);
  }

  return directAttempt(0);
}

/** HTML sayfa ceker; 200 degilse hata firlatir. */
function getPage(url, opts) {
  return siteGet(url, opts).then(function (r) {
    if (r.status !== 200) throw new Error('Sayfa ' + r.status + ': ' + url);
    return r.body;
  });
}

/**
 * POST istegi (admin-ajax): dogrudan POST; basarisizsa GET sorgu dizesi yedegi.
 * (Tema GET ucuyla da ayni yaniti verir.)
 */
function sitePost(url, bodyStr, opts) {
  var o = opts || {};
  var headers = Object.assign({
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': BASE,
    'Referer': o.referer || BASE + '/',
  }, o.extraHeaders || {});

  function attempt(n) {
    return rawFetch(url, { method: 'POST', headers: headers, body: bodyStr }).then(function (r) {
      if (r.status >= 200 && r.status < 400 && r.body && !isCloudflareBlock(r.body, r.status)) return r;
      throw new Error('POST HTTP ' + r.status);
    }).catch(function (e) {
      if (n + 1 < 2) return sleep(1200).then(function () { return attempt(n + 1); });
      // yedek: GET sorgu dizesi (kanal zinciriyle)
      return siteGet(url + '?' + bodyStr, { accept: '*/*', referer: o.referer });
    });
  }
  return attempt(0);
}

/** JSON istek. */
function getJson(url, opts) {
  var o = Object.assign({ accept: 'application/json, text/plain, */*' }, opts || {});
  return siteGet(url, o).then(function (r) {
    if (r.status !== 200) throw new Error('JSON ' + r.status + ': ' + url);
    try {
      return JSON.parse(r.body);
    } catch (e) {
      throw new Error('JSON cozumleme hatasi: ' + url);
    }
  });
}

// ==========================================================================================
// 3) Detay sayfasi ayristirma (JSON-LD + phd-* DOM kaliparlari)
// ==========================================================================================

/** Sitenin kaynak oncelik sirasi (tema sourcePriority). */
function sourcePriority(key, label, profile) {
  var src = String(key || '');
  var up = src.toUpperCase();
  var lb = String(label || '').toUpperCase();
  var isSub = /ALTYAZI|SUBTITLE/.test(lb) || /(^|_)ALTYAZILI(_|$)/.test(up);
  if (profile === 'episode') {
    if (src === 'dizibox_moly') return 0;
    if (src.indexOf('jet_') === 0) return 10;
    if (src === 'best_url') return 20;
    if (src === 'cehennem_url') return 30;
    if (src === 'vidrame_url') return 40;
    if (src === 'fragman_url') return 110;
    return 50;
  }
  if (src.indexOf('jet_') === 0 && lb.indexOf('TR-EN') !== -1) return 0;
  if (src === 'best_url') return 9;
  if (src === 'ufilm_url') return 10;
  if (src === 'ufilm_altyazili_url') return 11;
  if (src.indexOf('jet_') === 0 && lb.indexOf('VIP') !== -1) return isSub ? 21 : 20;
  if (src.indexOf('jet_') === 0 && lb.indexOf('OPLAY') !== -1) return isSub ? 31 : 30;
  if (src.indexOf('web_') === 0) return 40;
  if (src.indexOf('jet_') === 0 && lb.indexOf('GOLD') !== -1) return isSub ? 51 : 50;
  if (src.indexOf('jet_') === 0) return 60;
  if (src === 'cehennem_url') return 70;
  if (src === 'kaynak4_url') return 80;
  if (src === 'kaynak4_fallback_url') return 81;
  if (src === 'vidrame_url') return 90;
  if (src === 'fragman_url') return 110;
  return 100;
}

/** Oynatici butonlarindaki kaynak etiketini cozer. */
function labelForKey(key, fallbackText) {
  if (SOURCE_LABELS[key]) return SOURCE_LABELS[key];
  return fallbackText || key;
}

/**
 * Detay HTML'ini ayristirir: JSON-LD metadata + playhd oynatici + sezon/bolumler.
 */
function parseDetailHtml(html, url) {
  var ldNodes = extractJsonLd(html);
  var ldMovie = pickLd(ldNodes, ['Movie', 'TVSeries', 'VideoObject', 'CreativeWork']);
  var detail = {
    url: deRelay(url),
    kind: /\/dizi\//.test(url) ? 'tv' : (/\/bolum\//.test(url) ? 'episode' : 'movie'),
    title: null,
    year: null,
    description: null,
    poster: null,
    genres: [],
    imdb: { rating: null },
    seasons: [],
    seasonCount: null,
    episodeCount: null,
    sources: [],
    player: null,
  };

  // ---- JSON-LD ----
  if (ldMovie) {
    detail.title = ldMovie.name || null;
    detail.description = ldMovie.description || null;
    detail.poster = typeof ldMovie.image === 'string' ? ldMovie.image : (ldMovie.image && ldMovie.image.url) || null;
    if (Object.prototype.toString.call(ldMovie.genre) === '[object Array]') detail.genres = ldMovie.genre.filter(Boolean);
    else if (ldMovie.genre) detail.genres = [ldMovie.genre];
    if (ldMovie.aggregateRating) detail.imdb.rating = parseRating(ldMovie.aggregateRating.ratingValue);
    if (ldMovie.numberOfSeasons) detail.seasonCount = parseCount(ldMovie.numberOfSeasons);
    if (ldMovie.numberOfEpisodes) detail.episodeCount = parseCount(ldMovie.numberOfEpisodes);
    if (ldMovie.datePublished) detail.year = parseInt(String(ldMovie.datePublished).substring(0, 4), 10) || null;
  }

  // ---- baslik (h1) ----
  var h1 = /<h1[^>]*class=["'][^"']*phd-single-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (h1) {
    var t = stripTags(h1[1]).replace(/\s+izle\s*$/i, '').trim();
    if (t) detail.title = t;
  }

  // ---- meta satiri: IMDb puan / yil ----
  var metaItems = html.match(/<div[^>]*class=["'][^"']*phd-meta-item[^"']*["'][^>]*>[\s\S]*?<\/div>/gi) || [];
  for (var i = 0; i < metaItems.length; i++) {
    var mi = metaItems[i];
    var text = stripTags(mi);
    var cls = attr(mi, 'class') || '';
    if (/phd-imdb-badge/.test(cls)) {
      var im = /IMDb\s*([0-9]+(?:[.,][0-9]+)?)/i.exec(text);
      if (im) detail.imdb.rating = parseRating(im[1]);
    } else if (/dashicons-calendar/.test(mi)) {
      var y = /(?:19|20)\d{2}/.exec(text);
      if (y) detail.year = parseInt(y[0], 10);
    }
  }
  if (!detail.year && detail.title) {
    var y2 = /(?:19|20)\d{2}/.exec(detail.title);
    if (y2) detail.year = parseInt(y2[0], 10);
  }

  // ---- turler ----
  var genreRe = /<a[^>]*class=["'][^"']*phd-genre-tag[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  var gm;
  while ((gm = genreRe.exec(html))) {
    var g = stripTags(gm[1]);
    if (g && detail.genres.indexOf(g) === -1) detail.genres.push(g);
  }

  // ---- gorseller ----
  var pm = /<[^>]*class=["'][^"']*phd-(?:hero-)?poster[^"']*["'][^>]*>/i.exec(html);
  if (pm) {
    var inner = html.slice(pm.index, pm.index + 900);
    var img = /<img[^>]*>/i.exec(inner);
    if (img) detail.poster = attr(img[0], 'data-src') || attr(img[0], 'src');
  }
  if (!detail.poster) detail.poster = getMeta(html, 'og:image');

  // ---- oynatici (playhd) ----
  var btnWrap = /<div[^>]*id=["']playhd-buttons["'][^>]*>/i.exec(html);
  if (btnWrap) {
    var wrapTag = btnWrap[0];
    var postId = attr(wrapTag, 'data-jet-post-id');
    var profile = attr(wrapTag, 'data-source-profile') || 'film';
    detail.player = {
      postId: postId ? parseInt(postId, 10) : null,
      profile: profile,
    };
    var region = html.slice(btnWrap.index, btnWrap.index + 40000);
    var btnRe = /<button\b([^>]*class=["'][^"']*playhd-btn[^"']*["'][^>]*)>([\s\S]*?)<\/button>/gi;
    var b;
    while ((b = btnRe.exec(region))) {
      var key = attr(b[0], 'data-source');
      if (!key) continue;
      var label = stripTags(b[2]) || attr(b[0], 'aria-label') || '';
      var exists = false;
      for (var s = 0; s < detail.sources.length; s++) {
        if (detail.sources[s].key === key) { exists = true; break; }
      }
      if (!exists) {
        detail.sources.push({ key: key, label: labelForKey(key, label) });
      }
    }
  }

  // ---- sezonlar / bolumler ----
  var seasonTabs = [];
  var tabRe = /<button\b([^>]*class=["'][^"']*phd-season-btn[^"']*["'][^>]*)>([\s\S]*?)<\/button>/gi;
  var tb;
  while ((tb = tabRe.exec(html))) {
    var sn = attr(tb[0], 'data-season');
    if (!sn) continue;
    seasonTabs.push({ number: parseInt(sn, 10), label: stripTags(tb[1]), episodes: [] });
  }
  if (seasonTabs.length) {
    detail.seasons = seasonTabs;
    var epRe = /<a\b([^>]*class=["'][^"']*phd-episode-card[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
    var ep;
    while ((ep = epRe.exec(html))) {
      var href = absolutize(deRelay(attr(ep[0], 'href') || ''), detail.url);
      if (!href) continue;
      var epInner = ep[2] || '';
      var numberTxt = /<span[^>]*class=["'][^"']*phd-ep-number[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(epInner);
      var titleTxt = /<h4[^>]*class=["'][^"']*phd-ep-title[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i.exec(epInner);
      var imgTxt = /<img[^>]*>/i.exec(epInner);
      var label2 = numberTxt ? stripTags(numberTxt[1]) : '';
      var snm = /(\d+)\s*\.?\s*Sezon\s*(\d+)\s*\.?\s*B[o\u00f6]l[\u00fcu]/i.exec(label2);
      var seasonNo = snm ? parseInt(snm[1], 10) : 1;
      var epNo = snm ? parseInt(snm[2], 10) : null;
      var season = null;
      for (var si = 0; si < detail.seasons.length; si++) {
        if (detail.seasons[si].number === seasonNo) { season = detail.seasons[si]; break; }
      }
      if (!season) {
        season = { number: seasonNo, label: seasonNo + '. Sezon', episodes: [] };
        detail.seasons.push(season);
      }
      season.episodes.push({
        number: epNo,
        title: titleTxt ? stripTags(titleTxt[1]) : label2,
        url: href,
        image: imgTxt ? (attr(imgTxt[0], 'data-src') || attr(imgTxt[0], 'src')) : null,
      });
    }
    // numarasiz bolumlere sira numarasi ver
    for (var sj = 0; sj < detail.seasons.length; sj++) {
      var seenNo = {};
      var eps = detail.seasons[sj].episodes;
      for (var ej = 0; ej < eps.length; ej++) {
        if (!eps[ej].number) {
          // onceki bolum numaralarindan buyuk ilk bos sayi
          var cand = 1;
          while (seenNo[cand]) cand++;
          eps[ej].number = cand;
        }
        seenNo[eps[ej].number] = true;
      }
      detail.seasons[sj].episodes.sort(function (x, yy) { return (x.number || 0) - (yy.number || 0); });
    }
    detail.seasons.sort(function (a, b2) { return a.number - b2.number; });
    if (!detail.seasonCount) detail.seasonCount = detail.seasons.length;
    if (!detail.episodeCount) {
      var total = 0;
      for (var sk = 0; sk < detail.seasons.length; sk++) total += detail.seasons[sk].episodes.length;
      detail.episodeCount = total;
    }
  }

  return detail;
}

/** Jet kaynak listesi (butonlarda gomulu olmayan ek kaynaklar). */
function fetchJetSources(postId, referer) {
  var bodyStr = 'action=get_jet_sources&post_id=' + encodeURIComponent(postId);
  return sitePost(API_BASE, bodyStr, { referer: referer }).then(function (r) {
    var txt = String(r.body || '').trim();
    if (!txt || txt === '0') return [];
    var json = JSON.parse(txt);
    if (json && json.success && json.data && typeof json.data === 'object') {
      var out = [];
      for (var k in json.data) {
        if (Object.prototype.hasOwnProperty.call(json.data, k)) {
          out.push({ key: k, label: String(json.data[k]) });
        }
      }
      return out;
    }
    return [];
  }).catch(function () { return []; });
}

/** Detay sayfasini indirip ayristirir + jet kaynaklarini ekler. */
function getDetail(url) {
  return getPage(url).then(function (html) {
    var detail = parseDetailHtml(html, url);
    if (detail.player && detail.player.postId) {
      return fetchJetSources(detail.player.postId, detail.url).then(function (extra) {
        for (var i = 0; i < extra.length; i++) {
          var e = extra[i];
          var exists = false;
          for (var s = 0; s < detail.sources.length; s++) {
            if (detail.sources[s].key === e.key) { exists = true; break; }
          }
          if (!exists) detail.sources.push({ key: e.key, label: e.label });
        }
        return detail;
      });
    }
    return detail;
  });
}

// ==========================================================================================
// 4) Kaynak cozumleme: get_source_url -> AES -> embed -> m3u8/mp4
// ==========================================================================================

/** admin-ajax get_source_url -> AES coz -> embed adresi. */
function fetchSourceUrl(postId, sourceKey, referer) {
  var bodyStr = 'action=get_source_url&post_id=' + encodeURIComponent(postId) +
    '&source=' + encodeURIComponent(sourceKey);
  return sitePost(API_BASE, bodyStr, { referer: referer || BASE + '/' }).then(function (r) {
    var payload = String(r.body || '').trim();
    var plain = decryptPayload(payload);
    if (!plain) {
      return { ok: false, error: 'cozulemedi (yanit: ' + payload.slice(0, 80) + ')' };
    }
    return { ok: true, url: plain };
  });
}

/** Embed HTML'lerinden m3u8 / mp4 / mpd adreslerini toplar. */
function extractStreamsFromHtml(html) {
  var found = [];
  function push(u, type) {
    if (!u) return;
    var cleanUrl = String(u).replace(/\\\//g, '/').replace(/\\u0026/g, '&').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) return;
    for (var i = 0; i < found.length; i++) {
      if (found[i].url === cleanUrl) return;
    }
    found.push({ url: cleanUrl, type: type || 'unknown' });
  }
  var keys = ['file', 'src', 'hls', 'url', 'mp4', 'master', 'manifest', 'playlist'];
  for (var k = 0; k < keys.length; k++) {
    var re = new RegExp('["\\u0027]?' + keys[k] + '["\\u0027]?\\s*[:=]\\s*["\\u0027](https?:[^"\\u0027]+?)["\\u0027]', 'gi');
    var m;
    while ((m = re.exec(html))) {
      var u = m[1];
      var type = /\.m3u8/i.test(u) ? 'hls' : (/\.mpd/i.test(u) ? 'dash' : (/\.mp4/i.test(u) ? 'mp4' : 'unknown'));
      push(u, type);
    }
  }
  var plain = /https?:\\?\/\\?\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+?\.(?:m3u8|mpd|mp4)(?:\?[^"'\s<]*)?/gi;
  var mm;
  while ((mm = plain.exec(html))) {
    var u2 = mm[0].replace(/\\\//g, '/');
    push(u2, /\.m3u8/i.test(u2) ? 'hls' : (/\.mpd/i.test(u2) ? 'dash' : 'mp4'));
  }
  return found;
}

/** Embed adresinden oynatilabilir yayin adreslerini cozer. */
function resolveEmbedStreams(embedUrl, depth) {
  if (!embedUrl) return Promise.resolve([]);
  var d = depth || 0;
  if (/\.(m3u8|mp4|mpd)(\?|$)/i.test(embedUrl)) {
    var type = /\.m3u8/i.test(embedUrl) ? 'hls' : (/\.mpd/i.test(embedUrl) ? 'dash' : 'mp4');
    return Promise.resolve([{ url: embedUrl, type: type, direct: true }]);
  }
  return siteGet(embedUrl, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,*/*', 'Referer': BASE + '/' } }).then(function (r) {
    var html = r.body || '';
    // atob("...") gizli bloklarinin TAMAMINI ac (yalnizca ilki degil)
    var atobRe = /atob\(\s*["']([A-Za-z0-9+/=_-]{24,})["']\s*\)/g;
    var am;
    while ((am = atobRe.exec(html))) {
      try {
        html += '\n' + bytesToUtf8(b64ToBytes(am[1]));
      } catch (e) { /* bozuk blok: atla */ }
    }
    var found = extractStreamsFromHtml(html);
    if (found.length || d >= 2) return found;
    // dogrudan akis yoksa embed sayfasindaki iframe'lere bir seviye daha in
    var iframeRe = /<iframe\b[^>]*src=["']([^"']+)["']/gi;
    var im;
    var iframeUrls = [];
    while ((im = iframeRe.exec(html))) {
      var iu = absolutize(deRelay(im[1]), embedUrl);
      if (iu && iu !== embedUrl && /^https?:/i.test(iu) && iframeUrls.indexOf(iu) === -1) iframeUrls.push(iu);
    }
    if (!iframeUrls.length) return found;
    var chain = Promise.resolve(found);
    for (var i = 0; i < iframeUrls.length && i < 3; i++) {
      (function (u) {
        chain = chain.then(function (acc) {
          return resolveEmbedStreams(u, d + 1).then(function (more) {
            for (var x = 0; x < more.length; x++) {
              var dupe = false;
              for (var y = 0; y < acc.length; y++) { if (acc[y].url === more[x].url) { dupe = true; break; } }
              if (!dupe) acc.push(more[x]);
            }
            return acc;
          });
        });
      })(iframeUrls[i]);
    }
    return chain.catch(function () { return found; });
  }).catch(function () { return []; });
}

/** HLS master playlist ozellik listesi ayristirici. */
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

/**
 * m3u8 adresini dogrular; master ise en yuksek cozunurluk + altyazi izlerini cikarir.
 * valid=false durumunda assumeOk bilgisi verilir:
 *   assumeOk=true  -> gecici engel (403/5xx/ag hatasi): oynatici yine de denesin
 *   assumeOk=false -> 200 dondu ama icerik m3u8 degil (HTML hata sayfasi): OYNATICIYA VERME
 *     (bu adres verilirse ExoPlayer HTML'i konteyner sanir -> PARSING_CONTAINER_UNSUPPORTED)
 */
function inspectHls(url, referer) {
  return siteGet(url, {
    accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
    referer: referer,
  }).then(function (r) {
    var body = String(r.body || '');
    if (r.status !== 200 || body.indexOf('#EXTM3U') === -1) {
      return { url: url, valid: false, assumeOk: r.status !== 200, quality: null, subtitles: [], variants: [] };
    }
    var lines = body.split(/\r?\n/);
    var variants = [];
    var subtitles = [];
    var pending = null;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf('#EXT-X-STREAM-INF:') === 0) {
        pending = parseM3u8Attrs(line.substring(line.indexOf(':') + 1));
        continue;
      }
      if (line.indexOf('#EXT-X-MEDIA:') === 0) {
        var a = parseM3u8Attrs(line.substring(line.indexOf(':') + 1));
        if ((a.TYPE === 'SUBTITLES' || a.TYPE === 'CLOSED-CAPTIONS') && a.URI) {
          subtitles.push({
            url: absolutize(a.URI, url),
            lang: a.LANGUAGE || 'tr',
            label: a.NAME || a.LANGUAGE || 'Altyazi',
          });
        }
        continue;
      }
      if (line.charAt(0) === '#') continue;
      if (pending) {
        var res = pending.RESOLUTION || null;
        variants.push({
          url: absolutize(line, url),
          height: res ? toInt(res.split('x')[1]) : null,
          bandwidth: pending.BANDWIDTH ? parseInt(pending.BANDWIDTH, 10) : 0,
        });
        pending = null;
      }
    }
    var best = null;
    for (var v = 0; v < variants.length; v++) {
      if (!best || (variants[v].bandwidth || 0) > (best.bandwidth || 0)) best = variants[v];
    }
    return {
      url: url,
      valid: true,
      assumeOk: false,
      quality: best && best.height ? best.height + 'p' : (variants.length ? 'HLS' : null),
      subtitles: subtitles,
      variants: variants,
    };
  }).catch(function () {
    return { url: url, valid: false, assumeOk: true, quality: null, subtitles: [], variants: [] };
  });
}

// ==========================================================================================
// 5) Eslesme yardimcilari (TMDB/Cinemeta -> site arama kaydi)
// ==========================================================================================

function normalizeTitle(s) {
  var map = { '\u0131': 'i', '\u0130': 'i', '\u015f': 's', '\u015e': 's', '\u011f': 'g', '\u011e': 'g', '\u00fc': 'u', '\u00dc': 'u', '\u00f6': 'o', '\u00d6': 'o', '\u00e7': 'c', '\u00c7': 'c', '\u00e2': 'a', '\u00ee': 'i', '\u00fb': 'u', '\u00ea': 'e', '\u00e9': 'e' };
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
 * KAYNAK KARISIKLIGI KORUMASI:
 *  - yil farki 1 yildan fazlaysa aday tamamen elenir
 *  - yil farki tam 1 olan adaylarda gevsek (dice) eslesme kullanilmaz
 *  - >= 10 karakter ortak on ek yalnizca birebir yil eslesmesinde kabul edilir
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
      type: type,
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
      return { names: names, year: toInt(String(meta.releaseInfo || '').substring(0, 4)), type: types[0] === 'movie' ? 'movie' : 'tv' };
    });
  }
  return tryType();
}

/** Site aramasi: once REST (/wp-json/wp/v2/search), gerekirse HTML (/?s=). */
function siteSearch(query) {
  var restUrl = REST_BASE + '/search?search=' + encodeURIComponent(query) + '&per_page=20';
  return siteGet(restUrl, { accept: 'application/json' }).then(function (r) {
    var data = null;
    try { data = JSON.parse(r.body); } catch (e) { data = null; }
    if (data && typeof data.length === 'number' && data.length) {
      var out = [];
      for (var i = 0; i < data.length; i++) {
        var x = data[i];
        var u = x.url || x.link;
        if (!u) continue;
        var sub = x.subtype || '';
        if (sub !== 'film' && sub !== 'dizi') continue; // yalnizca film/dizi CPT kayitlari (bolum ve sayfa linkleri eslemede kullanilmaz)
        var title = typeof x.title === 'string' ? x.title : (x.title && x.title.rendered) || null;
        if (!title) continue;
        title = decodeEntities(title).trim();
        // baslik icindeki "(2025)" sonekini yil olarak ayir
        var itemYear = null;
        var py = /\(((?:19|20)\d{2})\)\s*$/.exec(title);
        if (py) {
          itemYear = parseInt(py[1], 10);
          title = title.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
        }
        out.push({
          title: title,
          url: deRelay(u),
          type: sub === 'dizi' ? 'tv' : (sub === 'film' ? 'movie' : null),
          image: null,
          year: itemYear,
        });
      }
      if (out.length) return out;
    }
    return htmlSearch(query);
  }).catch(function () {
    return htmlSearch(query);
  });
}

/** HTML arama yedegi: /?s=<terim> sayfasindaki film/dizi kartlari. */
function htmlSearch(query) {
  var url = BASE + '/?s=' + encodeURIComponent(query);
  return getPage(url).then(function (html) {
    var items = [];
    var seen = {};
    var links = extractLinks(html);
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      if (!/\/(?:film|dizi)\/[^/]+\/?$/.test(a.href)) continue;
      // arsiv/filtre/feed linkleri icerik degildir (/film/?yil&tur..., /film/feed/)
      if (a.href.indexOf('?') !== -1 || /\/feed\/?$/i.test(a.href)) continue;
      if (a.href.replace(/\/$/, '').split('/').pop() === 'film' || a.href.replace(/\/$/, '').split('/').pop() === 'dizi') continue;
      if (seen[a.href]) continue;
      seen[a.href] = true;
      var imgTag = /<img[^>]*>/i.exec(a.raw);
      var img = imgTag ? imgTag[0] : null;
      // temiz baslik: phd-card-title h2/h3 icinden; yoksa baglaji metni
      var titleTag = /<h[23][^>]*class=["'][^"']*phd-card-title[^"']*["'][^>]*>([\s\S]*?)<\/h[23]>/i.exec(a.raw);
      var title = titleTag ? stripTags(titleTag[1]) : (a.text || (img ? attr(img, 'alt') : null));
      if (!title) continue;
      // yil: phd-card-meta ("2026 • Dram") icinden
      var year = null;
      var metaTag = /<div[^>]*class=["'][^"']*phd-card-meta[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(a.raw);
      if (metaTag) {
        var ym = /(?:19|20)\d{2}/.exec(stripTags(metaTag[1]));
        if (ym) year = parseInt(ym[0], 10);
      }
      // baslik icindeki "(2025)" sonekini yil olarak ayir
      var py = /\(((?:19|20)\d{2})\)\s*$/.exec(title);
      if (py && !year) year = parseInt(py[1], 10);
      title = title.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
      items.push({
        title: title,
        url: a.href,
        type: a.href.indexOf('/dizi/') !== -1 ? 'tv' : 'movie',
        image: img ? (attr(img, 'data-src') || attr(img, 'src')) : null,
        year: year,
      });
    }
    return items;
  }).catch(function () { return []; });
}

/** TMDB/IMDB kimligini HdFilmDiziIzle arama sonucuna cevirir. */
function resolveItem(id, mediaType) {
  var isImdb = typeof id === 'string' && id.indexOf('tt') === 0;
  // IMDB id: TMDB /find tr-TR adlari ONCE (site adlari Turkce; Cinemeta Ingilizce
  // dondugunde eslesme tutmaz). TMDB find bos donerse Cinemeta yedegi.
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
        throw new Error('HdFilmDiziIzle uzerinde bulunamadi: ' + names.join(' / '));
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
// 6) Bolum eslestirme (sezon/bolum -> bolum sayfasi URL'i)
// ==========================================================================================

/** Detaydaki sezon/bolum listesinden (S,E) bolum URL'ini bulur. */
function findEpisodeUrl(detail, season, episode) {
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;
  var seasons = detail.seasons || [];
  for (var i = 0; i < seasons.length; i++) {
    if (seasons[i].number !== s) continue;
    for (var j = 0; j < seasons[i].episodes.length; j++) {
      if (seasons[i].episodes[j].number === e) return seasons[i].episodes[j].url;
    }
    // sira numarasi ile dene
    if (e <= seasons[i].episodes.length) return seasons[i].episodes[e - 1].url;
  }
  // sezon kutusu yoksa tum bolumler arasinda ara
  for (var k = 0; k < seasons.length; k++) {
    for (var m = 0; m < seasons[k].episodes.length; m++) {
      if (seasons[k].episodes[m].number === e && seasons[k].number === s) return seasons[k].episodes[m].url;
    }
  }
  return null;
}

// ==========================================================================================
// 7) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

function makeStream(nameSuffix, url, quality, referer, subtitles, title) {
  return {
    name: '\u231c HdFilmDiziIzle \u231f | ' + nameSuffix,
    title: title || '',
    url: url,
    quality: quality || 'auto',
    size: 'Unknown',
    headers: {
      'User-Agent': USER_AGENT,
      'Referer': referer || BASE + '/',
    },
    subtitles: subtitles || [],
  };
}

/**
 * Cozulen kaynak sonucunu oynaticiya verilecek akis girdilerine cevirir.
 * HLS master: en yuksek cozunurluk etiketi + altyazi izleri + varyant yedekleri.
 */
function resolvedToStreams(res, mediaTitle, logPrefix) {
  var streams = [];
  var hls = null;
  var mp4 = null;
  for (var i = 0; i < (res.streams || []).length; i++) {
    var st = res.streams[i];
    if (!hls && st.type === 'hls') hls = st;
    if (!mp4 && st.type === 'mp4') mp4 = st;
  }
  var embedReferer = originOf(res.embedUrl) + '/';
  var allSubs = [];

  function pushHls(url, suffix, quality) {
    streams.push(makeStream(suffix, url, quality, embedReferer, allSubs, mediaTitle));
  }

  if (hls) {
    return inspectHls(hls.url, embedReferer).then(function (h) {
      if (h.valid) {
        var quality = h.quality || 'HLS';
        for (var s = 0; s < h.subtitles.length; s++) allSubs.push(h.subtitles[s]);
        pushHls(h.url, 'HLS | ' + quality, quality);
        for (var v = 0; v < h.variants.length && v < 2; v++) {
          var vr = h.variants[v];
          if (!vr.url || vr.url === h.url) continue;
          pushHls(vr.url, 'HLS | ' + (vr.height ? vr.height + 'p (varyant)' : 'varyant'), vr.height ? vr.height + 'p' : 'auto');
        }
      } else if (h.assumeOk) {
        // gecici engel (403/5xx/ag hatasi): oynatici denesin, icerik dogrulanamadi
        pushHls(h.url, 'HLS', 'HLS');
      }
      // assumeOk=false: 200 dondu ama icerik HTML -> OYNATICIYA VERMEZ
      // (ExoPlayer HTML'i konteyner sanir -> PARSING_CONTAINER_UNSUPPORTED)
      if (mp4) {
        streams.push(makeStream('MP4', mp4.url, 'MP4', embedReferer, allSubs, mediaTitle));
      }
      return streams;
    });
  }

  if (mp4) {
    streams.push(makeStream('MP4', mp4.url, 'MP4', embedReferer, allSubs, mediaTitle));
    return Promise.resolve(streams);
  }

  // dogrudan akis cikaramadiysa BOS liste don: embed sayfasini oynaticiya vermek
  // PARSING_CONTAINER_UNSUPPORTED hatasina yol acar (HTML, video konteyneri degil)
  console.log(logPrefix + ' dogrudan akis yok, akis dondurulmuyor (embed: ' + res.embedUrl + ')');
  return Promise.resolve(streams);
}

/**
 * Oynatici kaynaklarini oncelik sirasina gore dener; ilk calisan akisi dondurur.
 */
function resolveBestSource(detail, logPrefix) {
  if (!detail.player || !detail.player.postId) {
    return Promise.reject(new Error('oynatici bulunamadi (sayfa yapisi degismis olabilir)'));
  }
  // kaynaklari anahtar bazinda tekillestir + oncelik sirasina diz
  var seenKey = {};
  var sources = [];
  for (var si = 0; si < detail.sources.length; si++) {
    var sc = detail.sources[si];
    if (sc.key === 'fragman_url') continue;
    if (seenKey[sc.key]) continue;
    seenKey[sc.key] = true;
    sources.push(sc);
  }
  sources.sort(function (a, b) { return sourcePriority(a.key, a.label, detail.player.profile) - sourcePriority(b.key, b.label, detail.player.profile); });
  var tried = [];
  var limit = Math.min(sources.length, MAX_SOURCE_TRIES);

  // yalnizca oynaticiya verilebilir akis turleri (hls/mp4) "calisan kaynak" sayilir;
  // dash/unknown yiginlari ya da bos sonuc sonraki kaynaga gecer
  function hasPlayable(streams) {
    for (var i = 0; i < (streams || []).length; i++) {
      var t = streams[i] && streams[i].type;
      if (t === 'hls' || t === 'mp4') return true;
    }
    return false;
  }

  // Not: hata yakalama iki parametreli then(onF, onR) ile yapilir; boylece
  // zincir kuyrugundaki "sonraki kaynak" reddi bir kez islenir (cogalma yok).
  function tryAt(i) {
    if (i >= limit) {
      return Promise.reject(new Error('calisan kaynak bulunamadi (denenen: ' + tried.join(', ') + ')'));
    }
    var s = sources[i];
    tried.push(s.key);
    return fetchSourceUrl(detail.player.postId, s.key, detail.url).then(function (r) {
      if (!r.ok) return tryAt(i + 1);
      return resolveEmbedStreams(r.url).then(function (streams) {
        if (hasPlayable(streams)) {
          console.log(logPrefix + ' kaynak cozuldu { ' + s.key + ' -> ' + r.url + ' }');
          return { embedUrl: r.url, label: s.label, provider: s.key, streams: streams };
        }
        // oynatilabilir akis uretmedi: sonraki kaynaga gec
        return tryAt(i + 1);
      });
    }, function () {
      // istek hatasi: sonraki kaynaqa gec
      return tryAt(i + 1);
    });
  }

  return tryAt(0);
}

/** Film akislari: detay -> kaynak zinciri. */
function getMovieStreams(item, mediaTitle, logPrefix) {
  return getDetail(item.url).then(function (detail) {
    return resolveBestSource(detail, logPrefix);
  }).then(function (res) {
    return resolvedToStreams(res, mediaTitle, logPrefix);
  });
}

/** Bolum akislari: dizi detay -> (S,E) bolum URL'i -> bolum detay -> kaynak zinciri. */
function getEpisodeStreams(item, season, episode, mediaTitle, logPrefix) {
  return getDetail(item.url).then(function (detail) {
    var epUrl = findEpisodeUrl(detail, season, episode);
    if (!epUrl) {
      throw new Error('bolum bulunamadi: S' + (toInt(season) || 1) + 'E' + (toInt(episode) || 1) + ' (' + item.url + ')');
    }
    console.log(logPrefix + ' bolum eslesti { url: ' + epUrl + ' }');
    return getDetail(epUrl).then(function (epDetail) {
      return resolveBestSource(epDetail, logPrefix);
    });
  }).then(function (res) {
    return resolvedToStreams(res, mediaTitle, logPrefix);
  });
}

/**
 * getStreams ana girisi.
 * 1) TMDB/IMDB -> HdFilmDiziIzle eslesmesi (REST arama; ad + yil kapisi)
 * 2) film : /film/<slug> -> get_source_url (AES-256-CBC) -> embed -> HLS/MP4
 *    dizi  : /dizi/<slug> -> bolum karti -> /bolum/<slug> -> ayni zincir
 */
function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[HdFilmDiziIzle][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var wantMovie = mediaType === 'movie';

  return resolveItem(id, mediaType).then(function (item) {
    console.log(logPrefix + ' eslesme { title: ' + item.title + ', yil: ' + item.year + ', tip: ' + item.type + ', url: ' + item.url + ' }');
    var mediaTitle = item.title || '';
    var isMovie = wantMovie || item.type === 'movie';
    if (isMovie) {
      return getMovieStreams(item, mediaTitle, logPrefix);
    }
    var s = toInt(season) || 1;
    var e = toInt(episode) || 1;
    var label = mediaTitle + ' ' + s + 'x' + (e < 10 ? '0' + e : e);
    return getEpisodeStreams(item, s, e, label, logPrefix);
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

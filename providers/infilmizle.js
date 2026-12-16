// ==========================================================================================
// Filmci Abi Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: infilmizle.com (kendi markasi: "Filmci Abi"). JetFilmIzle scraper bicimine
// uygun ES5 + Promise zinciri, Hermes uyumlu Nuvio saglayicisi.
//
// SITE  : https://infilmizle.com (WordPress "filmplus" temasi)
// Tur   : Film, dizi (Turkce dublaj/altyazi)
//
// URL YAPISI
//   Icerik  : /filmlerss/<slug>     (DIKKAT: sonundaki / olmali DEGIL; / ile istekte
//                                     sunucu 408 donuyor — slash strip edilir)
//   Arama   : /?s=<terim>
//   Dizi    : her sezon ayri bir yazidir (post); bolum N = yazinin N. sayfasi:
//             /filmlerss/<slug>/<N>   (1. bolum = taban sayfa)
//   Bolum listesi: "filmplus_sources" blogundaki post-page-numbers linkleri
//             (<span class="dil">N.BOLUM</span> etiketleri).
//
// VIDEO ZINCIRI
//   1. Icerik sayfasindaki iframe: https://hotstream.club/embed/<ID>
//   2. Embed sayfasindaki div#be-player-config data-config ozelligi HTML escape'li
//      JSON: { ads, options, videoId, settings }.
//   3. settings = CryptoJS AES (parola = videoId) ile sifreli JSON (ct/iv/s).
//      Anahtar turetimi OpenSSL EVP_BytesToKey (MD5, 32 bayt anahtar + 16 bayt IV,
//      tuz = s alani) — scraper icinde saf JS MD5 + AES-256-CBC ile cozulur.
//   4. Cozulen JSON.video_location = https://hotstream.club/list/<b64> (HLS master).
//      /list ve /m3u istekleri "Referer: https://hotstream.club/" ister; referer
//      yoksa "Video Not Found!" doner.
//   5. Master playlist varyantlari (/m3u/<b64>) ayri yedek akis girdileri olarak
//      sunulur; segmentler seyretN.store uzerinden.
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv"
//
// NOTLAR
//   - Eslesme korumasi: TMDB adlari + yil kapisi (fark > 1 elenir), birebir ad
//     eslesmesi ve dice benzerligi; yanlis dizi/film oynatma onlenir.
//   - Dizi eslesmesinde sezon bilgisi de dikkate alinir: kart basligindaki
//     "N.Sezon" ifadesi istenen sezonla kiyaslanir.
//   - Hiz (v1.0.2): aday ad aramalari paralel (Promise.all), throttle 120 ms,
//     tek hizli yeniden deneme; oturum onbellekleri (10 dk TTL) TMDB meta,
//     eslesme ve id|S|E basina akis sonucu tutar — ilk deneme zaman asimina
//     ugrasa bile ikinci deneme aninda doner (Nuvio "X saniye" hatasi icin).
//   - Dosya kasitli olarak hicbir literal backslash icermez (depodaki kurallara
//     uygun); regex'ler new RegExp string biciminde kurulur.
// ==========================================================================================
'use strict';

// Hostler
var HOST = 'https://infilmizle.com';
var PLAYER_REFERER = 'https://hotstream.club/';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';

// Yardimci karakter sabitleri (kacis kullanimini onlemek icin)
var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var NL = String.fromCharCode(10);   // satir sonu
var CR = String.fromCharCode(13);   // satir basi
var TAB = String.fromCharCode(9);   // tab
var WS = ' ' + NL + CR + TAB;
var WSCLASS = '[' + WS + ']';       // regex bosluk sinifi
var Q = '[' + DQ + APOS + ']';      // tirnak sinifi
var NQ = '[^' + DQ + APOS + ']';    // tirnak disi sinifi

// ==========================================================================================
// 0) Metin yardimcilari
// ==========================================================================================

function decodeEntities(s) {
  var out = String(s || '');
  var pairs = [
    ['&nbsp;', ' '], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'],
    ['&quot;', DQ], ['&#39;', APOS], ['&#039;', APOS],
    ['&rsquo;', String.fromCharCode(8217)], ['&lsquo;', String.fromCharCode(8216)],
    ['&ldquo;', String.fromCharCode(8220)], ['&rdquo;', String.fromCharCode(8221)],
    ['&hellip;', String.fromCharCode(8230)],
    ['&mdash;', String.fromCharCode(8212)], ['&ndash;', String.fromCharCode(8211)],
    ['&uuml;', 'u'], ['&ouml;', 'o'], ['&ccedil;', 'c'],
  ];
  for (var i = 0; i < pairs.length; i++) {
    while (out.indexOf(pairs[i][0]) !== -1) out = out.split(pairs[i][0]).join(pairs[i][1]);
  }
  var dec = new RegExp('&#([0-9]+);', 'g');
  out = out.replace(dec, function (m, d) { return String.fromCharCode(parseInt(d, 10)); });
  var hex = new RegExp('&#x([0-9A-Fa-f]+);', 'gi');
  out = out.replace(hex, function (m, h) { return String.fromCharCode(parseInt(h, 16)); });
  return out;
}

function stripTags(html) {
  var t = String(html || '');
  var scriptRe = new RegExp('<script[^]*?</script>', 'gi');
  t = t.replace(scriptRe, ' ');
  var styleRe = new RegExp('<style[^]*?</style>', 'gi');
  t = t.replace(styleRe, ' ');
  var brRe = new RegExp('<br[^>]*>', 'gi');
  t = t.replace(brRe, ' ');
  var blockRe = new RegExp('</(p|div|li|h[1-6]|tr|span)>', 'gi');
  t = t.replace(blockRe, ' ');
  var tagRe = new RegExp('<[^>]+>', 'g');
  t = t.replace(tagRe, ' ');
  return decodeEntities(t.replace(new RegExp(WSCLASS + '+', 'g'), ' ')).trim();
}

function clean(s) {
  return stripTags(s).replace(new RegExp(WSCLASS + '+', 'g'), ' ').trim();
}

function toInt(v) {
  var n = parseInt(String(v || '').replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function attr(tag, name) {
  var re = new RegExp(name + '[=]' + Q + '(' + NQ + '*)' + Q, 'i');
  var m = re.exec(String(tag || ''));
  return m ? decodeEntities(m[1]) : null;
}

function getMeta(html, name) {
  var esc = name.split('.').join('[.]');
  var re = new RegExp('<meta[^>]+(?:name|property)[=]' + Q + esc + Q + '[^>]*>', 'i');
  var m = html.match(re);
  if (!m) return null;
  var c = m[0].match(new RegExp('content[=]' + Q + '(' + NQ + '*)' + Q, 'i'));
  return c ? decodeEntities(c[1]) : null;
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

/** Sondaki tum boluleri kaldirir (site / ile biten istekte 408 donuyor). */
function stripTrailingSlash(u) {
  return String(u || '').replace(/[/]+$/, '');
}

// ==========================================================================================
// 1) Saf JS kripto: MD5 + AES-256-CBC + OpenSSL EVP_BytesToKey (CryptoJS uyumlu)
// ==========================================================================================

function utf8Bytes(str) {
  var out = [];
  var s = String(str || '');
  for (var i = 0; i < s.length; i++) {
    var code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      var lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return out;
}

function bytesToUtf8(b) {
  var out = '';
  var i = 0;
  while (i < b.length) {
    var c = b[i];
    var code;
    if (c < 0x80) { code = c; i += 1; }
    else if ((c & 0xe0) === 0xc0) { code = ((c & 31) << 6) | (b[i + 1] & 63); i += 2; }
    else if ((c & 0xf0) === 0xe0) { code = ((c & 15) << 12) | ((b[i + 1] & 63) << 6) | (b[i + 2] & 63); i += 3; }
    else { code = ((c & 7) << 18) | ((b[i + 1] & 63) << 12) | ((b[i + 2] & 63) << 6) | (b[i + 3] & 63); i += 4; }
    if (code >= 0x10000) {
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

var B64AL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function b64ToBytes(s) {
  var str = String(s || '').replace(new RegExp('[^A-Za-z0-9+/=]', 'g'), '');
  var out = [];
  for (var i = 0; i + 1 < str.length; i += 4) {
    var v0 = B64AL.indexOf(str.charAt(i));
    var v1 = B64AL.indexOf(str.charAt(i + 1));
    var v2 = (i + 2 < str.length && str.charAt(i + 2) !== '=') ? B64AL.indexOf(str.charAt(i + 2)) : -1;
    var v3 = (i + 3 < str.length && str.charAt(i + 3) !== '=') ? B64AL.indexOf(str.charAt(i + 3)) : -1;
    if (v0 < 0 || v1 < 0) continue;
    var n = (v0 << 18) | (v1 << 12) | ((v2 < 0 ? 0 : v2) << 6) | (v3 < 0 ? 0 : v3);
    out.push((n >> 16) & 255);
    if (v2 >= 0) out.push((n >> 8) & 255);
    if (v3 >= 0) out.push(n & 255);
  }
  return out;
}

function hexToBytes(s) {
  var out = [];
  var str = String(s || '');
  for (var i = 0; i + 1 < str.length; i += 2) {
    out.push(parseInt(str.substring(i, i + 2), 16) || 0);
  }
  return out;
}

var MD5_K = [];
var MD5_S = [];
(function buildMd5Tables() {
  var i;
  for (i = 0; i < 64; i++) MD5_K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
  var groups = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
  for (var g = 0; g < 4; g++) {
    for (var rep = 0; rep < 4; rep++) {
      for (var k = 0; k < 4; k++) MD5_S.push(groups[g][k]);
    }
  }
})();

function rotl32(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function md5(msgBytes) {
  var data = msgBytes.slice(0);
  var bitLen = data.length * 8;
  data.push(0x80);
  while (data.length % 64 !== 56) data.push(0);
  var j;
  for (j = 0; j < 8; j++) {
    data.push(Math.floor(bitLen / Math.pow(2, 8 * j)) & 255);
  }
  var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  var bl;
  for (bl = 0; bl < data.length; bl += 64) {
    var M = [];
    for (j = 0; j < 16; j++) {
      M.push((data[bl + 4 * j] | (data[bl + 4 * j + 1] << 8) | (data[bl + 4 * j + 2] << 16) | (data[bl + 4 * j + 3] << 24)) >>> 0);
    }
    var a = a0, b = b0, c = c0, d = d0;
    for (var i = 0; i < 64; i++) {
      var f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      var tmp = d;
      d = c;
      c = b;
      var sum = (a + f + MD5_K[i] + M[g]) >>> 0;
      b = (b + rotl32(sum, MD5_S[i])) >>> 0;
      a = tmp;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  var out = [];
  var regs = [a0, b0, c0, d0];
  for (var r = 0; r < 4; r++) {
    for (j = 0; j < 4; j++) out.push((regs[r] >>> (8 * j)) & 255);
  }
  return out;
}

/** OpenSSL EVP_BytesToKey (MD5): 32 bayt anahtar + 16 bayt IV. */
function evpKdf(password, salt) {
  var d = [];
  var prev = [];
  while (d.length < 48) {
    prev = md5(prev.concat(password, salt));
    d = d.concat(prev);
  }
  return { key: d.slice(0, 32), iv: d.slice(32, 48) };
}

var AES_SBOX = [];
var AES_ISBOX = [];
var AES_RCON = [0];
(function buildAesTables() {
  function xt(a) { return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff; }
  var p = [], l = [];
  var x = 1;
  for (var i = 0; i < 255; i++) {
    p[i] = x;
    l[x] = i;
    x = xt(x) ^ x; // x *= 3
  }
  function inv(a) { return a === 0 ? 0 : p[(255 - l[a]) % 255]; }
  function rotl8(b, n) { return ((b << n) | (b >>> (8 - n))) & 0xff; }
  for (var a = 0; a < 256; a++) {
    var b = inv(a);
    AES_SBOX.push((b ^ rotl8(b, 1) ^ rotl8(b, 2) ^ rotl8(b, 3) ^ rotl8(b, 4) ^ 0x63) & 0xff);
  }
  for (var j = 0; j < 256; j++) AES_ISBOX[AES_SBOX[j]] = j;
  var rc = 1;
  AES_RCON.push(rc);            // RCON[1] = 0x01
  for (var r = 2; r <= 14; r++) { rc = xt(rc); AES_RCON.push(rc); }
})();

function aesXtime(a) {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function gmul(a, b) {
  var p = 0;
  for (var i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    a = aesXtime(a);
    b >>= 1;
  }
  return p & 0xff;
}

function aesExpandKey(key) {
  var Nk = 8, Nr = 14, total = 4 * (Nr + 1);
  var w = [];
  var i;
  for (i = 0; i < Nk; i++) w.push([key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]]);
  for (i = Nk; i < total; i++) {
    var t = w[i - 1].slice();
    if (i % Nk === 0) {
      t = [AES_SBOX[t[1]] ^ AES_RCON[i / Nk], AES_SBOX[t[2]], AES_SBOX[t[3]], AES_SBOX[t[0]]];
    } else if (i % Nk === 4) {
      t = [AES_SBOX[t[0]], AES_SBOX[t[1]], AES_SBOX[t[2]], AES_SBOX[t[3]]];
    }
    var prev = w[i - Nk];
    w.push([prev[0] ^ t[0], prev[1] ^ t[1], prev[2] ^ t[2], prev[3] ^ t[3]]);
  }
  return w;
}

function aesAddRoundKey(state, w, round) {
  for (var c = 0; c < 4; c++) {
    var k = w[round * 4 + c];
    state[4 * c] ^= k[0];
    state[4 * c + 1] ^= k[1];
    state[4 * c + 2] ^= k[2];
    state[4 * c + 3] ^= k[3];
  }
}

function aesInvShiftRows(s) {
  for (var r = 1; r < 4; r++) {
    var row = [s[4 * 0 + r], s[4 * 1 + r], s[4 * 2 + r], s[4 * 3 + r]];
    for (var c = 0; c < 4; c++) s[4 * c + r] = row[(c + 4 - r) % 4];
  }
}

function aesInvMixColumns(s) {
  for (var c = 0; c < 4; c++) {
    var i0 = 4 * c;
    var a = s[i0], b = s[i0 + 1], c2 = s[i0 + 2], d = s[i0 + 3];
    s[i0] = gmul(a, 14) ^ gmul(b, 11) ^ gmul(c2, 13) ^ gmul(d, 9);
    s[i0 + 1] = gmul(a, 9) ^ gmul(b, 14) ^ gmul(c2, 11) ^ gmul(d, 13);
    s[i0 + 2] = gmul(a, 13) ^ gmul(b, 9) ^ gmul(c2, 14) ^ gmul(d, 11);
    s[i0 + 3] = gmul(a, 11) ^ gmul(b, 13) ^ gmul(c2, 9) ^ gmul(d, 14);
  }
}

function aesDecryptBlock(w, block) {
  var state = block.slice();
  aesAddRoundKey(state, w, 14);
  for (var round = 13; round >= 1; round--) {
    aesInvShiftRows(state);
    for (var i = 0; i < 16; i++) state[i] = AES_ISBOX[state[i]];
    aesAddRoundKey(state, w, round);
    aesInvMixColumns(state);
  }
  aesInvShiftRows(state);
  for (var i2 = 0; i2 < 16; i2++) state[i2] = AES_ISBOX[state[i2]];
  aesAddRoundKey(state, w, 0);
  return state;
}

function aesCbcDecrypt(key, iv, data) {
  var w = aesExpandKey(key);
  var out = [];
  var prev = iv.slice(0);
  for (var off = 0; off + 16 <= data.length; off += 16) {
    var block = data.slice(off, off + 16);
    var dec = aesDecryptBlock(w, block);
    for (var i = 0; i < 16; i++) out.push(dec[i] ^ prev[i]);
    prev = block;
  }
  return out;
}

function pkcs7Unpad(b) {
  if (!b.length) return b;
  var v = b[b.length - 1];
  if (v < 1 || v > 16 || v > b.length) return b;
  for (var i = b.length - v; i < b.length; i++) {
    if (b[i] !== v) return b;
  }
  return b.slice(0, b.length - v);
}

/**
 * hotstream data-config "settings" alanini cozer.
 * settings: JSON string {ct: base64, iv: hex, s: hex salt} ; parola = videoId.
 * Donus: cozulmus JSON nesnesi (video_location, title, strSubtitles ...).
 */
function decryptPlayerSettings(settingsJson, password) {
  var j = JSON.parse(settingsJson);
  var ct = b64ToBytes(j.ct);
  var salt = j.s ? hexToBytes(j.s) : [];
  var kd = evpKdf(utf8Bytes(String(password || '')), salt);
  var plain = pkcs7Unpad(aesCbcDecrypt(kd.key, kd.iv, ct));
  return JSON.parse(bytesToUtf8(plain));
}

// ==========================================================================================
// 2) Ag katmani (throttle + yeniden deneme)
// ==========================================================================================

var _lastRequestAt = 0;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  var wait = _lastRequestAt + 120 - Date.now();
  _lastRequestAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

function baseHeaders(referer, accept) {
  return {
    'User-Agent': USER_AGENT,
    'Accept': accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': referer || HOST + '/',
  };
}

function httpGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    return fetch(url, {
      method: 'GET',
      headers: Object.assign(baseHeaders(opts.referer, opts.accept), opts.extraHeaders || {}),
    }).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body, finalUrl: res.url || url };
      });
    });
  }).catch(function (err) {
    if (n < 1) {
      return sleep(400).then(function () { return httpGet(url, opts, n + 1); });
    }
    throw err;
  });
}

/** HTML sayfa ceker; 200 degilse hata firlatir. */
function getPage(url, options) {
  return httpGet(url, options).then(function (r) {
    if (r.status !== 200) throw new Error('Sayfa ' + r.status + ': ' + url);
    return r.body;
  });
}

// Oturum onbellekleri: Nuvio'nun scraper istegine uyguladigi kisa zaman asimina
// karsi zincir kisaltilir; uygulama istegi zaman asimina ugratsa bile ikinci
// deneme onbellekten aninda doner.
var SESSION_TTL = 10 * 60 * 1000;
var _metaCache = {};   // id|tip -> { at, value: TMDB meta }
var _matchCache = {};  // id|tip|sezon -> { at, value: site karti }
var _streamCache = {}; // id|tip|S|E -> { at, value: akis listesi }

function cacheGet(store, key) {
  var e = store[key];
  if (e && (Date.now() - e.at) < SESSION_TTL) return e.value;
  if (e) delete store[key];
  return null;
}

function cacheSet(store, key, value) {
  store[key] = { at: Date.now(), value: value };
}

// ==========================================================================================
// 3) HTML cozumleme: arama kartlari + embed iframe + bolum sayfalari
// ==========================================================================================

/** Liste/arama sayfasindaki kartlar (class="movie-box" parcalarindan). */
function parseCards(html) {
  var out = [];
  var seen = {};
  var chunks = String(html || '').split('class="movie-box"');
  for (var ci = 1; ci < chunks.length; ci++) {
    var chunk = chunks[ci].split('class="movie-box"').join('');
    var aRe = new RegExp('<a[ ]+href[=]' + Q + '(' + NQ + '*filmlerss[/]' + NQ + '*)' + Q + '[^>]*>', 'i');
    var aM = aRe.exec(chunk);
    if (!aM) continue;
    var url = absolutize(aM[1], HOST);
    url = stripTrailingSlash(url);
    if (seen[url]) continue;
    seen[url] = true;

    var title = null;
    var ismiRe = new RegExp('class="film-ismi"[^]*?<a[^>]*>([^]*?)</a>', 'i');
    var ismiM = ismiRe.exec(chunk);
    if (ismiM) title = clean(ismiM[1]);
    if (!title) {
      var altRe = new RegExp('<img[^>]*alt[=]' + Q + '(' + NQ + '*)' + Q, 'i');
      var altM = altRe.exec(chunk);
      if (altM) title = clean(altM[1]);
    }
    if (!title) continue;

    var year = null;
    var yilRe = new RegExp('class="film-yil"[^>]*>([^]*?)</div>', 'i');
    var yilM = yilRe.exec(chunk);
    if (yilM) {
      var numRe = new RegExp('([0-9]{4})');
      var numM = numRe.exec(stripTags(yilM[1]));
      if (numM) year = parseInt(numM[1], 10);
    }
    var poster = null;
    var imgRe = new RegExp('<img[^>]*>', 'i');
    var imgM = imgRe.exec(chunk);
    if (imgM) poster = absolutize(attr(imgM[0], 'data-src') || attr(imgM[0], 'src'), HOST);

    out.push({
      url: url,
      slug: url.substring(url.lastIndexOf('/') + 1),
      title: title,
      year: year,
      season: extractSeason(title) || extractSeasonFromSlug(url.substring(url.lastIndexOf('/') + 1)),
      poster: poster,
    });
  }
  return out;
}

/** Basliktaki "4.Sezon" / "Sezon 4" ifadesinden sezon numarasi. */
function extractSeason(title) {
  var re = new RegExp('([0-9]{1,2})[.][ ]*[Ss]ezon', '');
  var m = re.exec(String(title || ''));
  if (m) return parseInt(m[1], 10);
  var re2 = new RegExp('[Ss]ezon[ ]+([0-9]{1,2})', '');
  var m2 = re2.exec(String(title || ''));
  return m2 ? parseInt(m2[1], 10) : null;
}

/** Slug'dan sezon (gassal-4-sezon-i3 gibi). */
function extractSeasonFromSlug(slug) {
  var re = new RegExp('(^|[-])sezon[-]([0-9]{1,2})($|[-])', 'i');
  var m = re.exec(String(slug || ''));
  if (m) return parseInt(m[2], 10);
  var re2 = new RegExp('-([0-9]{1,2})-sezon', 'i');
  var m2 = re2.exec(String(slug || ''));
  return m2 ? parseInt(m2[1], 10) : null;
}

/** Icerik sayfasindaki /embed/ iframe kaynagi (facebook gibi yabanci iframe'ler elenir). */
function parseEmbedUrl(html) {
  var re = new RegExp('<iframe[^>]*src[=]' + Q + '(' + NQ + '*/embed/' + NQ + '+)' + Q, 'i');
  var m = re.exec(String(html || ''));
  return m ? m[1] : null;
}

/** filmplus_sources blogundaki en buyuk bolum (sayfa) numarasi. */
function parseEpisodeCount(html) {
  var re = new RegExp('href[=]' + Q + '(' + NQ + '*)/([0-9]{1,3})/?' + Q + '[^>]*post-page-numbers', 'gi');
  var max = 1;
  var m;
  while ((m = re.exec(String(html || ''))) !== null) {
    var n = parseInt(m[2], 10);
    if (n > max) max = n;
  }
  return max;
}

// ==========================================================================================
// 4) HLS master playlist cozumleme
// ==========================================================================================

function parseAttributeList(line) {
  var attrs = {};
  var re = new RegExp('([A-Z0-9-]+)=("[^"]*"|[^,]*)', 'g');
  var m;
  while ((m = re.exec(line)) !== null) {
    var v = m[2];
    if (v.charAt(0) === DQ && v.charAt(v.length - 1) === DQ) v = v.substring(1, v.length - 1);
    attrs[m[1]] = v;
  }
  return attrs;
}

function parseMasterPlaylist(url, text) {
  var result = { isMaster: false, variants: [], subtitles: [] };
  if (!text) return result;
  var lines = String(text).split(CR).join(NL).split(NL);
  var pending = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    if (line.indexOf('#EXT-X-STREAM-INF:') === 0) {
      pending = parseAttributeList(line.substring(line.indexOf(':') + 1));
      continue;
    }
    if (line.indexOf('#EXT-X-MEDIA:') === 0) {
      var a = parseAttributeList(line.substring(line.indexOf(':') + 1));
      if (a.TYPE === 'SUBTITLES' || a.TYPE === 'CLOSED-CAPTIONS') {
        result.subtitles.push({
          url: a.URI ? absolutize(a.URI, url) : null,
          lang: a.LANGUAGE || 'tr',
          label: a.NAME || a.LANGUAGE || 'Altyazi',
        });
      }
      continue;
    }
    if (line.charAt(0) === '#') continue;
    if (pending) {
      var resParts = pending.RESOLUTION ? pending.RESOLUTION.split('x') : [];
      result.variants.push({
        url: absolutize(line, url),
        bandwidth: toInt(pending.BANDWIDTH),
        resolution: pending.RESOLUTION || null,
        height: resParts[1] ? toInt(resParts[1]) : null,
      });
      pending = null;
    }
  }
  result.isMaster = result.variants.length > 0;
  result.variants.sort(function (x, y) { return (y.height || 0) - (x.height || 0); });
  return result;
}

// ==========================================================================================
// 5) Eslesme yardimcilari (TMDB -> site arama karti)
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

/** Kart basligindan yil ve sezon ifadelerini soyup temel ad dondurur. */
function baseTitle(title) {
  var t = String(title || '');
  var yilRe = new RegExp('[(]?([0-9]{4})[)]?[ ]*$', '');
  var m = yilRe.exec(t);
  if (m) t = t.substring(0, t.length - m[0].length);
  var sezonRe = new RegExp('[ ]*[-]?[ ]*[0-9]{1,2}[.][ ]*[Ss]ezon[ ]*$', '');
  var m2 = sezonRe.exec(t);
  if (m2) t = t.substring(0, t.length - m2[0].length);
  var sezonRe2 = new RegExp('[ ]*[-]?[ ]*[Ss]ezon[ ]+[0-9]{1,2}[ ]*$', '');
  var m3 = sezonRe2.exec(t);
  if (m3) t = t.substring(0, t.length - m3[0].length);
  var dashRe = new RegExp('[-]+[ ]*$', '');
  t = t.replace(dashRe, '');
  return t.trim();
}

/**
 * Arama sonucu icinden en iyi eslesmeyi secer (ad+tip+sezon > ad+yil).
 * KAYNAK KARISIKLIGI KORUMASI:
 *  - yil farki 1 yildan fazlaysa aday elenir (her iki taraf yili biliyorsa)
 *  - dizi adaylarinda sezon bildirimi varsa istenen sezonla eslesmek zorunda
 */
function pickBestMatch(items, names, year, wantType, wantSeason) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < (items || []).length; i++) {
    var it = items[i];
    if (!it || !it.title || !it.url) continue;
    var itBase = baseTitle(it.title);
    if (!itBase) continue;
    var itYear = toInt(it.year);
    var yearKnown = !!year && !!itYear;
    if (yearKnown && Math.abs(itYear - year) > 1) continue;

    var nameScore = 0;
    var itNorm = normalizeForCompare(itBase);
    for (var j = 0; j < names.length; j++) {
      if (!names[j]) continue;
      var nb = normalizeForCompare(names[j]);
      if (!nb) continue;
      var eq = itNorm === nb;
      var pfxOk = commonPrefixLen(itNorm, nb) >= 10;
      var sim = diceSimilarity(itBase, names[j]);
      var cand;
      if (eq) cand = 85;
      else if (pfxOk) cand = Math.max(75, sim * 0.85);
      // Sadece ONEK (prefix) eslesmesi kabul edilir: "The Boys" adi "To All the
      // Boys I've Loved Before" ya da "Baslangic" adi "Maymunlar Cehennemi:
      // Baslangic" icerisinde geciyor diye yanlis eslesme YASAK. Baslangictan
      // birebir baslama sarti koyulur.
      else if (itNorm.indexOf(nb) === 0 && nb.length >= 6) cand = 75;
      else if (nb.indexOf(itNorm) === 0 && itNorm.length >= 6) cand = 75;
      else cand = sim * 0.85;
      if (cand > nameScore) nameScore = cand;
    }
    var score = nameScore;
    if (yearKnown) score += (itYear === year) ? 15 : 8;
    if (wantType === 'movie' && it.season == null) score += 5;
    if (wantType !== 'movie') {
      // sezon uyumu: kart sezon bildiriyorsa istenenle ayni olmali
      if (it.season != null && toInt(wantSeason) != null) {
        if (it.season === toInt(wantSeason)) score += 12;
        else score -= 40;
      } else if (it.season == null && toInt(wantSeason) != null) {
        score += 2; // sezonsuz kart: bolum sayfasindan dogrulanir
      }
    }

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
  return httpGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB HTTP ' + r.status + ': ' + id);
    var j = JSON.parse(r.body);
    var names = [j.name || j.title];
    if (j.original_name) names.push(j.original_name);
    if (j.original_title) names.push(j.original_title);
    var date = j.first_air_date || j.release_date || '';
    return {
      names: names,
      year: parseInt(String(date).substring(0, 4), 10) || null,
      imdbId: (j.external_ids && j.external_ids.imdb_id) || null,
      type: type,
    };
  });
}

function fetchTmdbFindMeta(imdbId, mediaType) {
  var url = TMDB_BASE_URL + '/find/' + imdbId + '?api_key=' + TMDB_API_KEY + '&external_source=imdb_id&language=tr-TR';
  return httpGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB find HTTP ' + r.status + ': ' + imdbId);
    var j = JSON.parse(r.body);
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
    return {
      names: names,
      year: parseInt(String(date).substring(0, 4), 10) || null,
      imdbId: imdbId,
      type: type,
    };
  });
}

/** Site aramasi (/?s=) -> kartlar. */
function siteSearch(query) {
  var url = HOST + '/?s=' + encodeURIComponent(String(query || '').trim());
  return getPage(url, { referer: HOST + '/' }).then(function (html) {
    return parseCards(html);
  }).catch(function () {
    return [];
  });
}

/** TMDB/IMDB kimligini Filmci Abi (infilmizle) arama sonucuna cevirir. */
function resolveItem(id, mediaType, season) {
  var isImdb = typeof id === 'string' && id.indexOf('tt') === 0;
  var typeKey = mediaType === 'movie' ? 'movie' : 'tv';
  var metaKey = String(id) + '|' + typeKey;
  var matchKey = metaKey + '|' + (toInt(season) == null ? '-' : String(toInt(season)));

  var cachedMatch = cacheGet(_matchCache, matchKey);
  if (cachedMatch) return Promise.resolve(cachedMatch);

  var cachedMeta = cacheGet(_metaCache, metaKey);
  var metaTask = cachedMeta
    ? Promise.resolve(cachedMeta)
    : (isImdb ? fetchTmdbFindMeta(id, mediaType) : fetchTmdbMeta(id, mediaType)).then(function (m) {
        cacheSet(_metaCache, metaKey, m);
        return m;
      });

  return metaTask.then(function (meta) {
    var names = [];
    for (var i = 0; i < meta.names.length; i++) {
      if (meta.names[i]) names.push(meta.names[i]);
    }
    if (!names.length) throw new Error('Baslik adi bulunamadi (id: ' + id + ')');
    var wantType = meta.type === 'movie' ? 'movie' : 'tv';

    // Paralel arama: tum aday adlar ayni anda sorgulanir (sirali denemede her
    // basarisiz ad bir tur daha bekletir ve zaman asimina yaklastirir).
    return Promise.all(names.map(function (q) { return siteSearch(q); })).then(function (results) {
      var items = [];
      var seen = {};
      for (var i = 0; i < results.length; i++) {
        var arr = results[i] || [];
        for (var j = 0; j < arr.length; j++) {
          var it = arr[j];
          if (it && it.url && !seen[it.url]) {
            seen[it.url] = true;
            items.push(it);
          }
        }
      }
      var match = pickBestMatch(items, names, meta.year, wantType, season);
      if (!match) throw new Error('Filmci Abi uzerinde bulunamadi: ' + names.join(' / '));
      cacheSet(_matchCache, matchKey, match);
      return match;
    });
  });
}

// ==========================================================================================
// 6) Player cozumleme: embed iframe -> data-config -> AES coz -> HLS master
// ==========================================================================================

/** Embed sayfasindaki be-player-config data-config JSON'unu cikarir ve video dondurur. */
function resolveEmbed(embedUrl, pageReferer, logPrefix) {
  var playerOrigin = originOf(embedUrl) || PLAYER_REFERER;
  return httpGet(embedUrl, {
    referer: pageReferer,
    accept: 'text/html,application/xhtml+xml,*/*',
  }).then(function (r) {
    if (r.status !== 200) throw new Error('embed HTTP ' + r.status);
    var html = r.body;
    var cfgRe = new RegExp('data-config[=]' + Q + '(' + NQ + '+)' + Q, 'i');
    var cfgM = cfgRe.exec(html);
    if (!cfgM) throw new Error('embed data-config bulunamadi');
    var cfg;
    try {
      cfg = JSON.parse(decodeEntities(cfgM[1]));
    } catch (e) {
      throw new Error('data-config JSON parse hatasi');
    }
    if (!cfg || !cfg.videoId || !cfg.settings) throw new Error('data-config videoId/settings eksik');
    console.log(logPrefix + ' embed config { videoId: ' + cfg.videoId + ' }');
    var setparams;
    try {
      setparams = decryptPlayerSettings(cfg.settings, cfg.videoId);
    } catch (e2) {
      throw new Error('settings cozulemedi: ' + (e2 && e2.message ? e2.message : e2));
    }
    var videoLocation = setparams.video_location ? absolutize(setparams.video_location, embedUrl) : null;
    if (!videoLocation) throw new Error('settings icerisinde video_location yok');

    // altyazilar (strSubtitles: null veya dizi)
    var subs = [];
    var rawSubs = setparams.strSubtitles;
    if (rawSubs && typeof rawSubs.length === 'number') {
      for (var i = 0; i < rawSubs.length; i++) {
        var s = rawSubs[i];
        if (!s) continue;
        var sUrl = s.file || s.src || s.url || null;
        if (!sUrl) continue;
        subs.push({
          url: absolutize(sUrl, embedUrl),
          lang: s.lang || s.language || 'tr',
          label: s.label || 'Altyazi',
        });
      }
    }

    // HLS master playlist (Referer zorunlu; yoksa "Video Not Found!")
    // NOT: /list ucu belli Accept degerlerinde (orn. application/vnd.apple.mpegurl,
    // hatta text/html) 404 donuyor — yalnizca "*/*" (veya Accept yok) kabul edilir.
    return httpGet(videoLocation, {
      referer: playerOrigin + '/',
      accept: '*/*',
    }).then(function (mr) {
      if (mr.status !== 200 || mr.body.indexOf('#EXTM3U') !== 0) {
        throw new Error('master playlist yok (HTTP ' + mr.status + '): ' + String(mr.body).substring(0, 60));
      }
      var pl = parseMasterPlaylist(videoLocation, mr.body);
      return {
        master: videoLocation,
        variants: pl.variants,
        subtitles: pl.subtitles,
        subs: subs,
        playerOrigin: playerOrigin,
        playerTitle: setparams.title || null,
      };
    });
  });
}

// ==========================================================================================
// 7) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

function makeStream(nameSuffix, url, quality, subtitles, title) {
  return {
    name: '⌜ Filmci Abi ⌟ | ' + nameSuffix,
    title: title || '',
    url: url,
    quality: quality || 'auto',
    size: 'Unknown',
    headers: {
      'User-Agent': USER_AGENT,
      'Referer': PLAYER_REFERER,
    },
    subtitles: subtitles || [],
  };
}

/** Player sonucunu oynaticiya verilecek akis girdilerine cevirir. */
function resultToStreams(res, mediaTitle, logPrefix) {
  if (!res || !res.master) {
    console.log(logPrefix + ' cozulemedi');
    return [];
  }
  var subs = [];
  for (var i = 0; i < (res.subs || []).length; i++) {
    if (res.subs[i].url) subs.push({ url: res.subs[i].url, lang: res.subs[i].lang || 'tr', label: res.subs[i].label || 'Altyazi' });
  }
  for (var k = 0; k < (res.subtitles || []).length; k++) {
    var st = res.subtitles[k];
    if (st.url) subs.push({ url: st.url, lang: st.lang || 'tr', label: st.label || 'Altyazi' });
  }

  var streams = [];
  var topVariant = res.variants.length ? res.variants[0] : null;
  var quality = topVariant && topVariant.height ? topVariant.height + 'p' : 'auto';

  streams.push(makeStream('HLS | ' + quality, res.master, quality, subs, mediaTitle));

  for (var v = 0; v < res.variants.length && v < 3; v++) {
    var vr = res.variants[v];
    if (!vr.url || vr.url === res.master) continue;
    streams.push(makeStream('HLS | ' + (vr.height ? vr.height + 'p (varyant)' : 'varyant'), vr.url, vr.height ? vr.height + 'p' : 'auto', subs, mediaTitle));
  }
  return streams;
}

/** Film: icerik sayfasi -> embed iframe -> config -> HLS. */
function getMovieStreams(item, mediaTitle, logPrefix) {
  return getPage(item.url, { referer: HOST + '/' }).then(function (html) {
    var embedUrl = parseEmbedUrl(html);
    if (!embedUrl) throw new Error('icerik sayfasinda embed player yok: ' + item.url);
    console.log(logPrefix + ' embed: ' + embedUrl);
    return resolveEmbed(embedUrl, HOST + '/', logPrefix).then(function (res) {
      var streams = resultToStreams(res, mediaTitle, logPrefix);
      if (streams.length) return streams;
      throw new Error('akis cozulemedi');
    });
  });
}

/** Bolum: yazinin N. sayfasi (/filmlerss/<slug>/<N>) -> ayni zincir. */
function getEpisodeStreams(item, season, episode, mediaTitle, logPrefix) {
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;
  var base = stripTrailingSlash(item.url);

  return getPage(base, { referer: HOST + '/' }).then(function (html) {
    var epCount = parseEpisodeCount(html);
    console.log(logPrefix + ' bolum sayisi: ' + epCount + ' (istenen: ' + e + ')');
    if (e > epCount) throw new Error('bolum bulunamadi: S' + s + 'E' + e + ' (sitede ' + epCount + ' bolum var)');

    var targetUrl = (e === 1) ? base : base + '/' + e;
    return getPage(targetUrl, { referer: base }).then(function (html2) {
      var embedUrl = parseEmbedUrl(html2);
      if (!embedUrl) throw new Error('bolum sayfasinda embed player yok: ' + targetUrl);
      console.log(logPrefix + ' embed: ' + embedUrl);
      return resolveEmbed(embedUrl, HOST + '/', logPrefix).then(function (res) {
        return resultToStreams(res, mediaTitle, logPrefix);
      });
    });
  });
}

/**
 * getStreams ana girisi.
 * 1) TMDB/IMDB -> Filmci Abi eslesmesi (/?s=; ad + yil + sezon kapisi)
 * 2) film : /filmlerss/<slug> -> /embed/ iframe -> data-config -> AES coz -> HLS master
 *    dizi  : /filmlerss/<slug>/<N> (N = bolum) -> ayni zincir
 */
function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[FilmciAbi][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var sKey = toInt(season) == null ? '-' : String(toInt(season));
  var eKey = toInt(episode) == null ? '-' : String(toInt(episode));
  var streamKey = String(id) + '|' + (mediaType === 'movie' ? 'movie' : 'tv') + '|' + sKey + '|' + eKey;
  var cachedStreams = cacheGet(_streamCache, streamKey);
  if (cachedStreams) {
    console.log(logPrefix + ' onbellekten dondu: ' + cachedStreams.length + ' akis');
    return Promise.resolve(cachedStreams);
  }

  var wantMovie = mediaType === 'movie';

  return resolveItem(id, mediaType, season).then(function (item) {
    console.log(logPrefix + ' eslesme { title: ' + item.title + ', yil: ' + item.year + ', sezon: ' + item.season + ', url: ' + item.url + ' }');
    if (wantMovie) {
      var mt = item.title || '';
      return getMovieStreams(item, mt, logPrefix);
    }
    var label = (item.title || '') + ' ' + (toInt(season) || 1) + 'x' + ((toInt(episode) || 1) < 10 ? '0' + (toInt(episode) || 1) : (toInt(episode) || 1));
    return getEpisodeStreams(item, season, episode, label, logPrefix);
  }).then(function (streams) {
    console.log(logPrefix + ' tamamlandi: ' + streams.length + ' akis');
    if (streams && streams.length) cacheSet(_streamCache, streamKey, streams);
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
    _decryptPlayerSettings: decryptPlayerSettings,
    _parseCards: parseCards,
    _pickBestMatch: pickBestMatch,
  };
}

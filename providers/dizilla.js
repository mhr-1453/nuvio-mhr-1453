// ==========================================================================================
// Dizilla Scraper for Nuvio Local Scrapers — v2.1.2
// ------------------------------------------------------------------------------------------
// Site : dizilla2.org (yedek alan adi: dizilla.la) — yabanci/yerli/Asya dizileri + anime
// Tur  : Dizi, anime
//
// v2.0.0 (2026-12-05) — SITENIN YENI TEMASINA GORE TAM YENIDEN YAZIM:
//   Eski Next.js RSC flight + /api/mj akisi OLU. Guncel site yapisini referans alan
//   guncel CloudStream modulleriyle (Jung1330 StreamTest 2026-11-27, BTVault) birebir
//   saglanmistir:
//
//   ARAMA
//     1. /ara?q=<q> sayfasindaki /dizi/ kartlari (aria-label / img alt -> baslik)
//     2. /arsiv + /yabanci-dizi-izle + ana sayfa -> istemci tarafi filtre (fallback)
//
//   DIZI + BOLUM
//     /dizi/<slug> sayfasinin HTML'indeki tum "-<S>-sezon-<E>-bolum" yollari regex ile
//     cikarilir (JSON-LD/Next.js verisi dahil); yedek: a etiketi href ozeligi taramasi.
//
//   VIDEO ZINCIRI
//     1. Bolum sayfasindaki /iframe.php?v=<id> iframe'leri (Pichive/NextPlayer):
//        iframe HTML'inde window.NP_CONFIG JSON'u (brace-matching ile cikarilir):
//        sources[].master (master.m3u8), subtitles[] (altyazi), gate { n }.
//        Gate (2026-11-14 kurallari): sha256("<nonce>|<sabit>|<gate.n>") 3. 32-bit
//        kelimesinin (byte 8..11) alt 12 biti sifir olacak sekilde ondalik nonce
//        aranir; sabit iframe HTML'indeki String.fromCharCode(<sayilar>) ifadesinden
//        okunur (varsayilan "RT6Px-k_Tv"). Akis URL'si master + "&p=<nonce>".
//        Eski kural (base36 nonce + "oDesGxmweI" tuz, byte 24..27 >>> 20 == 0) yedek
//        olarak denenir.
//        Master m3u8 fetch edilerek dogrulanir (#EXTM3U); kalite etiketi varyantlardan.
//     2. ContentX ailesi (contentx.me, hotlinger.com, playru.net, pichive.online ve
//        four.* kardesleri): embed sayfasindan window.openPlayer('<id>') -> <origin>/
//        source2.php?v=<id> -> "file":"...m3u8"; dublaj kaynagi "<id>','Türkçe"
//        kalibindan; altyazilar "file","label" ciftlerinden.
//
//   ESLESME: TMDB/Cinemeta adlari (orijinal + alternatif) + dice benzerligi; arama
//   kartlarinda yil verisi bulunmadigi icin yil kapisi yalnizca veri varken uygulanir.
//
//   NOTLAR
//   - Cloudflare datacenter IP'lerine 403 verebilir; getStreams bos dizi dondurur.
//   - Tum kod ES5: async/await, template literal, Map/Set, spread, for...of, URL/Buffer
//     kullanilmaz; regex'lerde 's' bayragi kullanilmaz (Hermes uyumlulugu).
//
// v2.1.0 (2026-12-05):
//   - Alan adi yedegi: dizilla.la acilmazsa dizilla2.org denenir (ayni platform, ayni tema).
//   - JS challenge zinciri: "Loading..." + window.location.replace('...') yonlendirmeleri ve
//     "One moment, please" tarzi window.location.reload kilitlari siteGet icerisinde cerez
//     kavanozu ile otomatik takip edilir (en fazla 4 adim; token tarayiciya gerek olmadan
//     sunucu tarafindan verilen JWT URL'si izlenerek gecilir).
//
// v2.1.1 (2026-12-05):
//   - dizilla2.org resmi guncel adres oldugu icin birincil alana tasindi (dizilla.la yedek).
//   - Cloudflare parmak izi denetimi icin Sec-Fetch-Dest/Mode/Site/User ve
//     Upgrade-Insecure-Requests basliklari eklendi (eksikleri 403 sebebidir).
//   - Bayat oturum cerezi 403/401 uretiyorsa cerez bir kez sifirlanip istek tekrarlanir.
//
// v2.1.2 (2026-12-05) — HIZ LIMITI DUZELTMESI:
//   Canli testlerde dizilla2.org'un hiz limiti cok agresif oldugu dogrulandi: ard arda
//   gelen istekler 429 ("Too many requests", duz metin) ve arada 401 donduruyor. Bu,
//   Cloudflare 403'unun gercek sebebi degildi; dizilla.la hala Cloudflare duvarinda.
//   - Throttle: site isteklerinde istekler arasi bosluk 200 ms -> 3000 ms (harici
//     TMDB/Cinemeta/CDN istekleri eskisi gibi hizli akar).
//   - 429/401: 2500/5000/9000 ms uzun geri cekilmelerle 3 kez tekrar denir.
//   - resolveBase: aday 429 dondururse erisilebilir sayilir (hiz limiti gecici),
//     yalnizca 403/icerik uyumsuzlugunda elenir.
// ==========================================================================================
'use strict';

// ==========================================================================================
// 1) Sabitler
// ==========================================================================================

var BASE_CANDIDATES = ['https://dizilla2.org', 'https://dizilla.la'];
var BASE = BASE_CANDIDATES[0];
var _resolvedBase = null;
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

var LISTING_PATHS = ['/arsiv', '/yabanci-dizi-izle'];

// ContentX ailesi embed hostlari (origin-independent source2.php)
var CONTENTX_HOST_RE = /(?:^|\.)((?:four\.)?(?:contentx\.me|hotlinger\.com|playru\.net|pichive\.online))$/i;

var SERIES_HREF_RE = /^\/dizi\/([a-z0-9\-]+)\/?$/i;
var EPISODE_PATH_RE = /([a-z0-9\-]+?)-(\d+)-sezon-(\d+)-bolum/gi;
var IFRAME_RE = /https?:\/\/[^"'\s\\]+?\/iframe\.php\?v=[A-Za-z0-9_\-]+/g;
var CONTENTX_URL_RE = /https?:\/\/[^"'\s\\<>]*(?:contentx\.me|hotlinger\.com|playru\.net|pichive\.online)\/[^"'\s\\<>]*/gi;

var GATE_DEFAULT_CONSTANT = 'RT6Px-k_Tv';
var GATE_LEGACY_SALT = 'oDesGxmweI';
var GATE_MAX_NONCE = 3000000;

// ==========================================================================================
// 2) Metin yardimcilari
// ==========================================================================================

var ENTITIES = [
  ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&#39;', "'"], ['&apos;', "'"],
  ['&nbsp;', ' '], ['&ndash;', String.fromCharCode(8211)], ['&mdash;', String.fromCharCode(8212)]
];

function decodeEntities(s) {
  var out = String(s || '');
  out = out.replace(/&#x([0-9a-fA-F]{1,6});/g, function (m, h) {
    var c = parseInt(h, 16);
    return isNaN(c) ? m : String.fromCharCode(c);
  });
  out = out.replace(/&#(\d{1,7});/g, function (m, d) {
    var c = parseInt(d, 10);
    return isNaN(c) ? m : String.fromCharCode(c);
  });
  for (var i = 0; i < ENTITIES.length; i++) {
    out = out.split(ENTITIES[i][0]).join(ENTITIES[i][1]);
  }
  return out;
}

function toInt(v) {
  if (v == null) return null;
  var n = parseInt(String(v).replace(/[^0-9]/g, ''), 10);
  return isNaN(n) ? null : n;
}

function absolutize(u, base) {
  u = String(u || '').trim();
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (u.indexOf('//') === 0) return 'https:' + u;
  if (u.indexOf('/') === 0) return base + u;
  return base + '/' + u;
}

function originOf(u) {
  var m = /^https?:\/\/[^\/]+/i.exec(String(u || ''));
  return m ? m[0] : '';
}

/** HTML attribute degeri (tek/cift tirnaki). */
function attrOf(tagText, name) {
  var re = new RegExp(name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  var m = re.exec(tagText);
  if (!m) return null;
  return decodeEntities(m[2] != null ? m[2] : (m[3] != null ? m[3] : m[4] || ''));
}

/** flight/JSON icindeki \", \/ ... kalintilarini acar. */
function unescapeHtmlPayload(html) {
  var t = String(html || '');
  t = t.split('\\"').join('"');
  t = t.split('\\/').join('/');
  t = t.split('\\u002F').join('/').split('\\u002f').join('/');
  t = t.split('\\u003A').join(':').split('\\u003a').join(':');
  t = t.split('\\u0026').join('&');
  return t;
}

function normalizeForCompare(s) {
  var t = String(s || '').toLowerCase();
  try { t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* normalize yok */ }
  t = t.split('\u0131').join('i');
  return t.replace(/[^a-z0-9]+/g, '');
}

function diceSimilarity(a, b) {
  a = String(a || '').toLowerCase();
  b = String(b || '').toLowerCase();
  if (a.length < 2 || b.length < 2) return 0;
  var bigrams1 = {};
  var count1 = 0;
  for (var i = 0; i < a.length - 1; i++) {
    var g = a.substring(i, i + 2);
    bigrams1[g] = (bigrams1[g] || 0) + 1;
    count1++;
  }
  var count2 = 0;
  var hits = 0;
  for (var j = 0; j < b.length - 1; j++) {
    var g2 = b.substring(j, j + 2);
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

function slugToTitle(slug) {
  return String(slug || '').split('-').join(' ').replace(/^\s+|\s+$/g, '');
}

// ==========================================================================================
// 3) Saf ES5 SHA-256 (pichive gate cozumu icin; Node crypto referansiyle dogrulanmistir)
// ==========================================================================================

var SHA_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

function utf8Bytes(s) {
  var str = String(s || '');
  var out = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
    else if (c < 0xd800 || c >= 0xe000) { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
    else {
      // surrogat cifti
      var cp = 0x10000 + ((c - 0xd800) << 10) + (str.charCodeAt(++i) - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return out;
}

function sha256Bytes(msg) {
  var m = utf8Bytes(msg);
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var len = m.length;
  var withPad = len + 9;
  var blocks = Math.ceil(withPad / 64);
  var total = blocks * 64;
  var buf = new Array(total);
  for (var i = 0; i < len; i++) buf[i] = m[i] & 0xff;
  buf[len] = 0x80;
  for (var z = len + 1; z < total; z++) buf[z] = 0;
  // bit uzunlugu (64-bit big-endian); mesajlar kisa, ust 32 bit 0
  var bitLen = len * 8;
  buf[total - 4] = (bitLen >>> 24) & 0xff;
  buf[total - 3] = (bitLen >>> 16) & 0xff;
  buf[total - 2] = (bitLen >>> 8) & 0xff;
  buf[total - 1] = bitLen & 0xff;

  var w = new Array(64);
  function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) | 0; }

  for (var b = 0; b < blocks; b++) {
    var off = b * 64;
    for (var t = 0; t < 16; t++) {
      w[t] = ((buf[off + t * 4] << 24) | (buf[off + t * 4 + 1] << 16) | (buf[off + t * 4 + 2] << 8) | buf[off + t * 4 + 3]) | 0;
    }
    for (var t2 = 16; t2 < 64; t2++) {
      var s0 = rotr(w[t2 - 15], 7) ^ rotr(w[t2 - 15], 18) ^ (w[t2 - 15] >>> 3);
      var s1 = rotr(w[t2 - 2], 17) ^ rotr(w[t2 - 2], 19) ^ (w[t2 - 2] >>> 10);
      w[t2] = (w[t2 - 16] + s0 + w[t2 - 7] + s1) | 0;
    }
    var a = H[0], bb = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (var t3 = 0; t3 < 64; t3++) {
      var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      var ch = (e & f) ^ (~e & g);
      var temp1 = (h + S1 + ch + SHA_K[t3] + w[t3]) | 0;
      var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      var maj = (a & bb) ^ (a & c) ^ (bb & c);
      var temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = bb; bb = a; a = (temp1 + temp2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + bb) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  var out = new Array(32);
  for (var k = 0; k < 8; k++) {
    out[k * 4] = (H[k] >>> 24) & 0xff;
    out[k * 4 + 1] = (H[k] >>> 16) & 0xff;
    out[k * 4 + 2] = (H[k] >>> 8) & 0xff;
    out[k * 4 + 3] = H[k] & 0xff;
  }
  return out;
}

/** Pichive gate (2026-11-14 kurali): sha256("<nonce>|<sabit>|<gate>") byte 8..11 & 0xFFF == 0. */
function solveGateNew(gate, constant) {
  var tail = '|' + String(constant || '') + '|' + String(gate || '');
  for (var n = 0; n < GATE_MAX_NONCE; n++) {
    var d = sha256Bytes(String(n) + tail);
    var word = ((d[8] << 24) | (d[9] << 16) | (d[10] << 8) | d[11]) >>> 0;
    if ((word & 0xfff) === 0) return String(n);
  }
  return '';
}

/** Eski gate kurali (yedek): base36 nonce + tuz; byte 24..27 >>> 20 == 0. */
function solveGateLegacy(gate) {
  for (var i = 0; i < GATE_MAX_NONCE; i++) {
    var nonce = i.toString(36);
    var d = sha256Bytes(String(gate || '') + GATE_LEGACY_SALT + nonce + GATE_LEGACY_SALT);
    var w = (((d[24] << 24) | (d[25] << 16) | (d[26] << 8) | d[27]) >>> 0);
    if ((w >>> 20) === 0) return nonce;
  }
  return '';
}

/** iframe HTML'indeki String.fromCharCode(<sayilar>) sabitini okur. */
function gateConstantFromHtml(html) {
  var m = /String\.fromCharCode\(([\d,\s]+)\)/.exec(String(html || ''));
  if (!m) return GATE_DEFAULT_CONSTANT;
  var parts = m[1].split(',');
  var out = '';
  for (var i = 0; i < parts.length; i++) {
    var c = toInt(parts[i]);
    if (c != null && c > 0 && c < 0x110000) out += String.fromCharCode(c);
  }
  return out || GATE_DEFAULT_CONSTANT;
}

// ==========================================================================================
// 4) Ag katmani (throttle + cookie kavanozu + yeniden deneme)
// ==========================================================================================

var _lastRequestAt = 0;
var _siteCookie = null;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

/** Site isteklerinde 3 sn bosluk (429 firtinasini onler); harici istekler hizli akar. */
function throttle(isSite) {
  var gap = isSite ? 3000 : 200;
  var wait = _lastRequestAt + gap - Date.now();
  _lastRequestAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

function baseHeaders(referer, accept, hasBody) {
  var isJson = String(accept || '').indexOf('json') !== -1;
  var h = {
    'User-Agent': USER_AGENT,
    'Accept': accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    // Cloudflare tarayici parmak izinde Sec-Fetch basliklarini da denetler; eksikleri 403 sebebidir
    'Sec-Fetch-Dest': isJson ? 'empty' : 'document',
    'Sec-Fetch-Mode': isJson ? 'cors' : 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-User': isJson ? undefined : '?1',
    'Referer': referer || BASE + '/',
  };
  if (!isJson) h['Upgrade-Insecure-Requests'] = '1';
  if (hasBody) h['Content-Type'] = 'application/json';
  var out = {};
  for (var k in h) {
    if (Object.prototype.hasOwnProperty.call(h, k) && h[k] !== undefined) out[k] = h[k];
  }
  return out;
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

/** Genel istek. Yanit {status, body, headers, finalUrl}; 5xx/429/ag hatasinda tekrar dener. */
function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  var isSiteUrl = /dizilla2\.org|dizilla\.la/i.test(String(url));
  return throttle(isSiteUrl).then(function () {
    var reqHeaders = Object.assign(
      baseHeaders(opts.referer, opts.accept, !!opts.body),
      opts.extraHeaders || {}
    );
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
    // JS challenge zinciri: window.location.replace('...') yonlendirmesini cerezlerle takip et
    var jre = /window\.location\.replace\('([^']+)'\)/.exec(r.body || '');
    if (jre && r.status === 200 && (opts._hops || 0) < 4) {
      opts._hops = (opts._hops || 0) + 1;
      return siteGet(jre[1], opts, 0);
    }
    // "One moment, please" tarzi yeniden yukleme kilidi: kisa bekleme sonrasi cookie ile tekrar
    if (r.status === 200 && /window\.location\.reload\(\)/.test(r.body || '') && (opts._hops || 0) < 4) {
      opts._hops = (opts._hops || 0) + 1;
      return sleep(1200).then(function () { return siteGet(url, opts, 0); });
    }
    // 403/401: bayat oturum cerezi bu duruma yol acabilir; cerezi bir kez sifirla ve tekrar dene
    if ((r.status === 403 || r.status === 401) && String(url).indexOf(BASE) === 0 && _siteCookie && !opts._cookieCleared) {
      opts._cookieCleared = true;
      _siteCookie = null;
      return sleep(400).then(function () { return siteGet(url, opts, 0); });
    }
    // 429/401: dizilla2.org hiz limiti cok agresif; uzun geri cekilmelerle 3 kez tekrar
    if ((r.status === 429 || r.status === 401) && n < 3) {
      var backoff = [2500, 5000, 9000][n] || 9000;
      return sleep(backoff).then(function () { return siteGet(url, opts, n + 1); });
    }
    // 403 CF kesin engelidir; 1 kez tekrar, sonra vazgec (uzun kilitlenmeyi onler)
    if (n < (r.status === 403 ? 1 : 2) && (r.status === 403 || r.status >= 500)) {
      return sleep(800 * (n + 1)).then(function () { return siteGet(url, opts, n + 1); });
    }
    return r;
  }).catch(function (err) {
    if (n < 2) {
      return sleep(600 * (n + 1)).then(function () { return siteGet(url, opts, n + 1); });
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

/** Calisan base alan adini secer (dizilla2.org -> dizilla.la); sonucu oturum boyunca cache'ler. */
function resolveBase() {
  if (_resolvedBase) return Promise.resolve(_resolvedBase);
  var idx = 0;
  function tryNext() {
    if (idx >= BASE_CANDIDATES.length) {
      _resolvedBase = BASE_CANDIDATES[0];
      BASE = _resolvedBase;
      console.log('[Dizilla][base] hicbir alan adi icerik vermedi; varsayilan: ' + BASE);
      return Promise.resolve(_resolvedBase);
    }
    var cand = BASE_CANDIDATES[idx++];
    return siteGet(cand + '/', { referer: cand + '/', _hops: 0 }, 0).then(function (r) {
      var body = r.body || '';
      if (r.status === 200 && body.indexOf('/dizi/') !== -1) {
        _resolvedBase = cand;
        BASE = cand;
        console.log('[Dizilla][base] aktif alan adi: ' + BASE);
        return _resolvedBase;
      }
      // 429: sunucu erisilebilir, sadece hiz limiti; adayi kabul et (hiz limiti
      // sonraki isteklerde uzun geri cekilmelerle asilir; CF engeli 403'tur)
      if (r.status === 429) {
        _resolvedBase = cand;
        BASE = cand;
        console.log('[Dizilla][base] ' + cand + ' -> 429 (hiz limiti), aday kabul edildi: ' + BASE);
        return _resolvedBase;
      }
      console.log('[Dizilla][base] ' + cand + ' -> ' + r.status + ' (elendi), siradaki deneniyor');
      return tryNext();
    }).catch(function () {
      console.log('[Dizilla][base] ' + cand + ' ag hatasi, siradaki deneniyor');
      return tryNext();
    });
  }
  return tryNext();
}

// ==========================================================================================
// 5) Arama: /ara?q= kartlari -> listing sayfalarindan istemci tarafi filtre
// ==========================================================================================

/** HTML'deki /dizi/<slug> kartlarini cikarir (aria-label, img alt, slug). */
function parseDiziCards(html) {
  var out = [];
  var seen = {};
  var aRe = /<a\b[^>]*href\s*=\s*(?:"(\/dizi\/[^"#?]+)"|'(\/dizi\/[^"#?]+)')[^>]*>/gi;
  var m;
  while ((m = aRe.exec(html))) {
    var href = (m[1] || m[2] || '').replace(/\/+$/, '');
    var sm = SERIES_HREF_RE.exec(href);
    if (!sm) continue;
    var slug = sm[1];
    if (slug === 'dizi' || seen[slug]) continue;
    seen[slug] = true;
    var tagEnd = html.indexOf('>', m.index);
    var tail = html.substring(m.index, tagEnd < 0 ? m.index + 600 : tagEnd + 500);
    var label = attrOf(tail, 'aria-label');
    var alt = /<img\b[^>]*>/i.exec(tail);
    var altTitle = alt ? attrOf(alt[0], 'alt') : null;
    var title = label ? label.split(',')[0] : null;
    if (!title && altTitle) title = altTitle.replace(/\s*izle\s*$/i, '');
    if (!title) title = slugToTitle(slug);
    title = decodeEntities(String(title).trim());
    var poster = alt ? attrOf(alt[0], 'src') : null;
    if (poster && poster.indexOf('//') === 0) poster = 'https:' + poster;
    out.push({ slug: slug, title: title, url: '/dizi/' + slug, poster: poster || null, year: null, type: 'tv' });
    if (out.length >= 200) break;
  }
  return out;
}

function searchViaAra(query) {
  var enc = encodeURIComponent(query);
  return getPage(BASE + '/ara?q=' + enc, { referer: BASE + '/' })
    .then(parseDiziCards)
    .catch(function () { return []; });
}

function searchViaListing(query) {
  var nq = normalizeForCompare(query);
  if (!nq) return Promise.resolve([]);
  var tasks = [BASE + '/'].concat(LISTING_PATHS.map(function (p) { return BASE + p; })).map(function (u) {
    return getPage(u, { referer: BASE + '/' }).then(parseDiziCards).catch(function () { return []; });
  });
  return Promise.all(tasks).then(function (groups) {
    var seen = {};
    var out = [];
    for (var g = 0; g < groups.length; g++) {
      var items = groups[g];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (seen[it.slug]) continue;
        var nt = normalizeForCompare(it.title);
        var ns = normalizeForCompare(it.slug);
        if (nt.indexOf(nq) !== -1 || ns.indexOf(nq) !== -1 || nq.indexOf(ns) !== -1) {
          seen[it.slug] = true;
          out.push(it);
        }
      }
    }
    return out;
  });
}

function siteSearch(query) {
  return searchViaAra(query).then(function (items) {
    if (items.length) return { source: 'ara', items: items };
    return searchViaListing(query).then(function (items2) {
      return { source: 'listing', items: items2 };
    });
  });
}

// ==========================================================================================
// 6) Dizi + bolum verisi
// ==========================================================================================

function parseJsonLdBlocks(html) {
  var out = [];
  var re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  var m;
  while ((m = re.exec(html))) {
    var raw = m[1].trim().replace(/^\/\*[\s\S]*?\*\//, '');
    try {
      var j = JSON.parse(raw);
      if (j && typeof j === 'object') {
        if (j['@graph']) { for (var i = 0; i < j['@graph'].length; i++) out.push(j['@graph'][i]); }
        else out.push(j);
      }
    } catch (e) { /* bozuk ld+json */ }
  }
  return out;
}

/** Dizi sayfasindan {title, poster, year, episodes:[{s,e,path}]} cikarir. */
function parseSeriesPage(html, slug) {
  var payload = unescapeHtmlPayload(html);

  var title = null;
  var mOg = /<meta[^>]+property\s*=\s*["']og:title["'][^>]*>/i.exec(html);
  if (mOg) title = attrOf(mOg[0], 'content');
  if (!title) {
    var mH1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
    if (mH1) title = decodeEntities(mH1[1].replace(/<[^>]+>/g, '')).trim();
  }
  if (title) title = title.replace(/\s*izle\s*$/i, '').split('|')[0].trim();

  var poster = null;
  var mImg = /<meta[^>]+property\s*=\s*["']og:image["'][^>]*>/i.exec(html);
  if (mImg) poster = attrOf(mImg[0], 'content');

  var year = null;
  var ldBlocks = parseJsonLdBlocks(html);
  for (var i = 0; i < ldBlocks.length; i++) {
    var x = ldBlocks[i];
    var dp = x && (x.datePublished || (x.createdAt && x.datePublished));
    if (dp) { year = toInt(String(dp).substring(0, 4)); break; }
  }

  var episodes = [];
  var seen = {};
  EPISODE_PATH_RE.lastIndex = 0;
  var em;
  while ((em = EPISODE_PATH_RE.exec(payload))) {
    var s = toInt(em[2]);
    var e = toInt(em[3]);
    var path = em[0].replace(/\/+$/, '');
    var key = s + 'x' + e;
    if (!s || !e || seen[key]) continue;
    seen[key] = true;
    episodes.push({ season: s, number: e, path: '/' + path });
  }
  // yedek: ham HTML'deki bolum linkleri (a etiketi href ozeligi) taranir
  if (!episodes.length) {
    var aRe = /<a\b[^>]*href\s*=\s*(?:"([^"]*-sezon-\d+-bolum[^"]*)"|'([^']*-sezon-\d+-bolum[^']*)')/gi;
    while ((em = aRe.exec(payload))) {
      var href = (em[1] || em[2] || '').split('?')[0].replace(/\/+$/, '');
      var hm = /([a-z0-9\-]+?)-(\d+)-sezon-(\d+)-bolum/i.exec(href);
      if (!hm) continue;
      var s2 = toInt(hm[2]), e2 = toInt(hm[3]);
      var key2 = s2 + 'x' + e2;
      if (!s2 || !e2 || seen[key2]) continue;
      seen[key2] = true;
      episodes.push({ season: s2, number: e2, path: href.indexOf('/') === 0 ? href : '/' + href });
    }
  }
  episodes.sort(function (a, b) { return a.season - b.season || a.number - b.number; });

  return { title: title || slugToTitle(slug), poster: poster, year: year, slug: slug, episodes: episodes };
}

function getSeriesData(seriesUrlOrSlug) {
  var slug = String(seriesUrlOrSlug).replace(/^.*\/dizi\//, '').replace(/\/+$/, '');
  return getPage(BASE + '/dizi/' + slug, { referer: BASE + '/' })
    .then(function (html) { return parseSeriesPage(html, slug); });
}

/** S/E icin bolum yolunu bulur; listede yoksa kalip yolu uretir. */
function findEpisodePath(series, s, e) {
  var eps = (series && series.episodes) || [];
  for (var i = 0; i < eps.length; i++) {
    if (eps[i].season === s && eps[i].number === e) return eps[i].path;
  }
  return '/' + series.slug + '-' + s + '-sezon-' + e + '-bolum';
}

// ==========================================================================================
// 7) Pichive/NextPlayer (iframe.php) cozumleyicisi
// ==========================================================================================

/** window.NP_CONFIG JSON'unu cikarir; hem JS string atamasi hem object literal desteklenir. */
function extractConfigJson(html, marker) {
  html = String(html || '');
  var idx = html.indexOf(marker);
  if (idx < 0) return null;
  // 1) window.NP_CONFIG = "....json...." (JS string atamasi)
  var strM = /=\s*"((?:[^"\\]|\\.)*)"/.exec(html.substring(idx, idx + 200000));
  if (strM) {
    var unescaped = strM[1].split('\\"').join('"').split('\\\\').join('\\');
    try {
      var js = JSON.parse(unescaped);
      if (js && typeof js === 'object') return js;
    } catch (e1) { /* object literal deneriz */ }
  }
  // 2) window.NP_CONFIG = {...} (object literal, brace-matching)
  var start = html.indexOf('{', idx);
  if (start < 0) return null;
  var depth = 0;
  var inStr = false;
  var esc = false;
  var end = -1;
  for (var i = start; i < html.length; i++) {
    var ch = html.charAt(i);
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return null;
  try {
    return JSON.parse(html.substring(start, end + 1));
  } catch (e) {
    return null;
  }
}

/** Master m3u8'i dogrular, varyantlardan kalite etiketi uretir. */
function fetchMasterInfo(masterUrl, referer, origin) {
  var h = { 'User-Agent': USER_AGENT, 'Referer': referer, 'Origin': origin, 'Accept': '*/*' };
  return siteGet(masterUrl, { referer: referer, accept: '*/*', extraHeaders: h }).then(function (res) {
    if (res.status !== 200 || !res.body || (res.body.indexOf('#EXTM3U') === -1 && res.body.indexOf('#EXTINF') === -1)) {
      return { ok: false, quality: null, variants: [] };
    }
    var lines = res.body.split(/\r?\n/);
    var variants = [];
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
      var resM = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]);
      var next = (lines[i + 1] || '').replace(/^\s+|\s+$/g, '');
      if (resM && next && next.indexOf('#') !== 0) {
        variants.push({ url: absolutize(next, masterUrl), height: parseInt(resM[2], 10), quality: resM[2] + 'p' });
      }
    }
    var maxH = null;
    for (var v = 0; v < variants.length; v++) {
      if (variants[v].height && (maxH === null || variants[v].height > maxH)) maxH = variants[v].height;
    }
    return { ok: true, quality: maxH ? maxH + 'p' : 'HLS', variants: variants };
  }).catch(function () {
    return { ok: false, quality: null, variants: [] };
  });
}

/** iframe.php?v= URL'sini NP_CONFIG uzerinden cozer. */
function resolvePichive(iframeUrl, refererPage) {
  var origin = originOf(iframeUrl);
  var result = { ok: false, provider: 'Pichive', streams: [], subtitles: [], error: null, triedSuffixes: [] };

  return siteGet(iframeUrl, {
    referer: refererPage || BASE + '/',
    accept: 'text/html,application/xhtml+xml,*/*',
    extraHeaders: { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' }
  }).then(function (res) {
    if (res.status !== 200 || !res.body) throw new Error('iframe ' + res.status);
    var html = res.body;
    var config = extractConfigJson(html, 'NP_CONFIG') || extractConfigJson(html, 'sources');
    if (!config) throw new Error('NP_CONFIG bulunamadi');

    var gateN = config.gate && config.gate.n ? String(config.gate.n) : '';
    var constant = gateConstantFromHtml(html);
    var suffix = '';
    if (gateN) {
      var nonce = solveGateNew(gateN, constant);
      if (!nonce) nonce = solveGateLegacy(gateN);
      if (nonce) { suffix = '&p=' + nonce; result.triedSuffixes.push(nonce); }
    }

    var masterList = [];
    var srcs = config.sources || [];
    for (var i = 0; i < srcs.length; i++) {
      var sc = srcs[i] || {};
      if (sc.trailer) continue;
      var master = String(sc.master || '').trim();
      if (!master) continue;
      masterList.push({ master: master + suffix, label: String(sc.title || 'Dizilla').trim() || 'Dizilla' });
    }

    var subs = [];
    var sArr = config.subtitles || [];
    for (var j = 0; j < sArr.length; j++) {
      var sb = sArr[j] || {};
      var sUrl = String(sb.url || '').trim();
      if (!sUrl) continue;
      if (sUrl.indexOf('http') !== 0) sUrl = absolutize(sUrl, origin + '/');
      subs.push({ url: sUrl + suffix, lang: String(sb.lang || 'tr'), label: String(sb.label || sb.lang || 'Turkce') });
    }
    result.subtitles = subs;

    var idx = 0;
    function nextMaster() {
      if (idx >= masterList.length) return Promise.resolve(null);
      var cand = masterList[idx++];
      return fetchMasterInfo(cand.master, iframeUrl, origin).then(function (info) {
        if (info.ok) {
          cand.quality = info.quality;
          cand.variants = info.variants;
          return cand;
        }
        return nextMaster();
      });
    }
    return nextMaster().then(function (good) {
      if (!good) {
        // dogrulama basarisizsa yine de ilk master'i sun (app tarafinda bir kez daha denenir)
        if (masterList.length) {
          result.ok = true;
          result.streams = masterList.map(function (mm) { return { url: mm.master, label: mm.label, quality: 'HLS' }; });
          result.error = 'Master dogrulanamadi (ag engli olabilir); dogrulanmamis master sunuldu';
        } else {
          result.error = 'NP_CONFIG icinde master kaynak yok';
        }
        return result;
      }
      result.ok = true;
      result.streams = masterList.map(function (mm) {
        return { url: mm.master, label: mm.label, quality: mm.master === good.master ? good.quality : 'HLS' };
      });
      return result;
    });
  }).catch(function (e) {
    result.error = e && e.message ? e.message : String(e);
    return result;
  });
}

// ==========================================================================================
// 8) ContentX ailesi (contentx.me/hotlinger/playru/pichive.online) cozumleyicisi
// ==========================================================================================

function resolveContentX(embedUrl, refererPage) {
  var origin = originOf(embedUrl);
  var famM = CONTENTX_HOST_RE.exec(originOf(embedUrl).replace(/^https?:\/\//, ''));
  var provider = famM && famM[1] ? String(famM[1]).split('.')[0] : 'ContentX';
  var result = { ok: false, provider: provider.charAt(0).toUpperCase() + provider.slice(1), streams: [], subtitles: [], error: null };
  if (provider.indexOf('hotlinger') === 0) result.provider = 'Hotlinger';
  if (provider.indexOf('playru') === 0) result.provider = 'PlayRu';
  if (provider.indexOf('contentx') === 0) result.provider = 'ContentX';
  if (provider.indexOf('pichive') === 0) result.provider = 'Pichive';

  return siteGet(embedUrl, {
    referer: refererPage || BASE + '/',
    accept: 'text/html,application/xhtml+xml,*/*',
    extraHeaders: { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' }
  }).then(function (res) {
    if (res.status !== 200 || !res.body) throw new Error('embed ' + res.status);
    var html = res.body;
    var idM = /window\.openPlayer\('([^']+)'/i.exec(html) || /openPlayer\("([^"]+)"/i.exec(html);
    if (!idM) throw new Error('openPlayer id bulunamadi');
    var vidId = idM[1];

    // altyazilar (embed sayfasindan)
    var subs = [];
    var subRe = /"file":"([^"]+)","label":"([^"]+)"/g;
    var sm;
    var seenSub = {};
    while ((sm = subRe.exec(html))) {
      var f = sm[1].replace(/\\/g, '');
      if (seenSub[f]) continue;
      seenSub[f] = true;
      subs.push({ url: absolutize(f, embedUrl), lang: 'tr', label: decodeEntities(sm[2]) });
    }
    result.subtitles = subs;

    function fetchSource(id) {
      return siteGet(origin + '/source2.php?v=' + encodeURIComponent(id), {
        referer: refererPage || BASE + '/',
        accept: 'application/json, text/plain, */*',
        extraHeaders: { 'x-requested-with': 'XMLHttpRequest', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'cross-site' }
      }).then(function (r2) {
        if (r2.status !== 200 || !r2.body) return null;
        var fm = /"file":"([^"]+)"/.exec(r2.body);
        return fm ? fm[1].replace(/\\/g, '') : null;
      });
    }

    return fetchSource(vidId).then(function (hls) {
      if (hls) result.streams.push({ url: hls, label: result.provider, quality: 'HLS' });
      // Turkce dublaj kaynagi
      var dubM = /,\s*'([^']+)'\s*,\s*['"]T[uü]rk[cç]e['"]/.exec(html);
      if (dubM && dubM[1] !== vidId) {
        return fetchSource(dubM[1]).then(function (hls2) {
          if (hls2) result.streams.push({ url: hls2, label: result.provider + ' Türkçe Dublaj', quality: 'HLS' });
          return result;
        });
      }
      return result;
    }).then(function () {
      if (!result.streams.length) result.error = 'source2.php akis uretmedi';
      else result.ok = true;
      return result;
    });
  }).catch(function (e) {
    result.error = e && e.message ? e.message : String(e);
    return result;
  });
}

// ==========================================================================================
// 9) TMDB/Cinemeta metadata + sik eslesme
// ==========================================================================================

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&append_to_response=external_ids';
  return getJson(url, { referer: 'https://www.themoviedb.org/' }).then(function (j) {
    var names = [j.name || j.title];
    if (j.original_name) names.push(j.original_name);
    if (j.original_title) names.push(j.original_title);
    var date = j.first_air_date || j.release_date || '';
    return { names: names, year: parseInt(String(date).substring(0, 4), 10) || null, type: type };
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

/**
 * Arama sonucu icinden en iyi eslesmeyi secer. Yil yalnizca her iki tarafta da
 * biliniyorsa kapı olarak uygulanir (arama kartlarinda yil verisi yoktur).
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
      var pfxOk = commonPrefixLen(itNorm, nb) >= 10;
      var sim = (yearKnown && itYear !== year) ? 0 : diceSimilarity(it.title, names[j]);
      var cand;
      if (eq) cand = 85;
      else if (pfxOk) cand = Math.max(75, sim * 0.85);
      else if (nb.length >= 6 && itNorm.indexOf(nb) !== -1) cand = 75;
      else if (itNorm.length >= 6 && nb.indexOf(itNorm) !== -1) cand = 75;
      else cand = sim * 0.85;
      if (cand > nameScore) nameScore = cand;
    }
    var score = nameScore;
    if (yearKnown) score += (itYear === year) ? 15 : 8;
    if (wantType !== 'movie' && it.type !== 'movie') score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 60 ? best : null;
}

/** TMDB/IMDB id -> site kart eslesmesi (ad sirasiyla arama). */
function resolveItem(id, mediaType) {
  var isImdb = typeof id === 'string' && id.indexOf('tt') === 0;
  var metaTask = isImdb
    ? fetchTmdbFindMeta(id, mediaType).catch(function () {
        return fetchCinemetaMeta(id, mediaType);
      })
    : fetchTmdbMeta(id, mediaType).catch(function () {
        return fetchCinemetaMeta(id, mediaType);
      });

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
        throw new Error('Dizilla uzerinde bulunamadi: ' + names.join(' / '));
      }
      var query = names[tryIndex++];
      return siteSearch(query).then(function (res) {
        var match = pickBestMatch(res.items, names, meta.year, wantType);
        if (match) return match;
        return tryNext();
      });
    }
    return tryNext();
  });
}

// ==========================================================================================
// 10) Nuvio cikisi: getStreams
// ==========================================================================================

/** Bolum sayfasindan iframe/embed adaylarini cikarir. */
function parseEpisodeEmbeds(html) {
  var payload = unescapeHtmlPayload(html);
  var np = [];
  var seen = {};
  IFRAME_RE.lastIndex = 0;
  var m;
  while ((m = IFRAME_RE.exec(payload))) {
    var u = m[0];
    if (!seen[u]) { seen[u] = true; np.push(u); }
  }
  var cx = [];
  CONTENTX_URL_RE.lastIndex = 0;
  while ((m = CONTENTX_URL_RE.exec(payload))) {
    var u2 = m[0].replace(/\\u002F/gi, '/');
    if (!seen[u2]) { seen[u2] = true; cx.push(u2); }
  }
  return { np: np, contentx: cx };
}

function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[Dizilla][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;

  return resolveBase().then(function () {
    return resolveItem(id, mediaType).then(function (item) {
    console.log(logPrefix + ' eslesme { title: ' + item.title + ', url: ' + item.url + ' }');
    return getSeriesData(item.url).then(function (series) {
      var seriesTitle = series.title || item.title || '';
      var epPath = findEpisodePath(series, s, e);
      console.log(logPrefix + ' bolum { S' + s + 'E' + e + ', url: ' + epPath + ' }');
      return getPage(BASE + epPath, { referer: BASE + '/' }).then(function (html) {
        var embeds = parseEpisodeEmbeds(html);
        console.log(logPrefix + ' embedler { np: ' + embeds.np.length + ', contentx: ' + embeds.contentx.length + ' }');
        if (!embeds.np.length && !embeds.contentx.length) {
          throw new Error('Bolum sayfasinda oynatici bulunamadi: ' + epPath);
        }

        var results = [];
        var cache = {};
        var queue = embeds.np.map(function (u) { return { kind: 'np', url: u }; })
          .concat(embeds.contentx.map(function (u) { return { kind: 'cx', url: u }; }));
        var qi = 0;
        function nextEmbed() {
          if (qi >= queue.length) return Promise.resolve(results);
          var q = queue[qi++];
          if (cache[q.url]) { results.push(cache[q.url]); return nextEmbed(); }
          var task = q.kind === 'np'
            ? resolvePichive(q.url, BASE + epPath)
            : resolveContentX(q.url, BASE + epPath);
          return task.then(function (res) {
            res._embedUrl = q.url;
            res._origin = originOf(q.url);
            console.log(logPrefix + ' embed { ' + q.url + ' -> ok:' + res.ok + (res.streams.length ? ', ' + res.streams.length + ' akis' : '') + (res.error ? ', ' + res.error : '') + ' }');
            cache[q.url] = res;
            results.push(res);
            return nextEmbed();
          }).catch(function () {
            return nextEmbed();
          });
        }

        return nextEmbed().then(function (all) {
          var streams = [];
          var seenUrl = {};
          for (var r = 0; r < all.length; r++) {
            var res = all[r];
            for (var st = 0; st < res.streams.length; st++) {
              var stItem = res.streams[st];
              if (!stItem || !stItem.url || seenUrl[stItem.url]) continue;
              seenUrl[stItem.url] = true;
              var quality = stItem.quality || 'HLS';
              var streamHeaders = {
                'User-Agent': USER_AGENT,
                'Referer': res._embedUrl || BASE + '/',
              };
              if (res._origin) streamHeaders['Origin'] = res._origin;
              streams.push({
                name: '⌜ Dizilla ⌟ | ' + res.provider + (stItem.label ? ' | ' + stItem.label : '') + ' | ' + quality,
                title: seriesTitle + ' ' + s + 'x' + (e < 10 ? '0' + e : e),
                url: stItem.url,
                quality: quality,
                size: 'Unknown',
                headers: streamHeaders,
                subtitles: (res.subtitles || []).map(function (sb) {
                  return { url: sb.url, lang: sb.lang || 'tr', label: sb.label || 'Turkce' };
                }),
              });
            }
          }
          if (!streams.length) {
            var errMsg = 'Cozulebilir akis yok';
            for (var c = 0; c < all.length; c++) {
              if (all[c].error) { errMsg = all[c].error; break; }
            }
            throw new Error(errMsg);
          }
          return streams;
        });
      });
    });
  });
  }).then(function (streams) {
    console.log(logPrefix + ' tamamlandi: ' + streams.length + ' akis');
    return streams;
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

// Nuvio yerel scraper sozlesmesi (test icin dahili yardimcilar da acilir)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getStreams: getStreams,
    _internals: {
      parseDiziCards: parseDiziCards,
      parseSeriesPage: parseSeriesPage,
      parseEpisodeEmbeds: parseEpisodeEmbeds,
      extractConfigJson: extractConfigJson,
      solveGateNew: solveGateNew,
      solveGateLegacy: solveGateLegacy,
      gateConstantFromHtml: gateConstantFromHtml,
      sha256Bytes: sha256Bytes,
      utf8Bytes: utf8Bytes,
      resolvePichive: resolvePichive,
      resolveContentX: resolveContentX,
      pickBestMatch: pickBestMatch,
      fetchMasterInfo: fetchMasterInfo,
      normalizeForCompare: normalizeForCompare,
      resolveBase: resolveBase,
    }
  };
}

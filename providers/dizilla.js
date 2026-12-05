// ==========================================================================================
// Dizilla Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: dizilla-scraper.js (tek dosya Node CLI scraper, dizilla.la) Nuvio saglayici
// bicimine cevirilmistir (ES5 + Promise zinciri, Hermes uyumlu).
//
// Site  : dizilla.la (yabanci/yerli/Asya dizileri + anime; Turkce altyazi/dublaj)
// Tur   : Dizi, anime
//
// URL YAPISI
//   Dizi detay : /dizi/<slug>
//   Bolum      : /<slug>-<S>-sezon-<E>-bolum
//   Arama      : /ara?q=<q>   + public RPC: POST /api/mj {action:'getSearchSuggest',params:[q,20]}
//   Katalog    : /yabanci-dizi-izle, /turkce-dublaj-dizi-izle, /yerli-dizi-izle,
//                /anime-izle, /asya-dizileri-izle, /kdrama-izle, /imdb-top-100
//
// VERI
//   Site Next.js (App Router); liste/dizi/bolum verisi "self.__next_f.push([1,\"...\"])"
//   RSC flight yiginindan + <script type="application/ld+json"> JSON-LD'den cikarilir.
//
// VIDEO ZINCIRI (pichive/hotlinger/playru/filese/okvip/medokvip embed'leri)
//   1. bolum sayfasindaki flight payload'inda "sources" dizisi: {key, lang, langLabel,
//      src (embed URL), trailer}
//   2. embed sayfasindan (aday host'lar ile ayni ?v= kimligi) aday akis URL'leri toplanir:
//      regex (.m3u8/.mpd/.mp4) + JSON anahtarlari (file/src/hls/dash/playlist/url) +
//      base64 blob'lar + ["a","b"].join('') + string birlestirme zincirleri
//   3. embed sayfasindaki get.php/api kaynaklari da denenir (x-requested-with)
//   4. master.m3u8 bulundugunda kalite varyantlari (RESOLUTION) okunur, en yuksek
//      kalite etiketi olarak yazilir; akis URL'si MASTER olarak gecer (ses ayrigi olan
//      master'larin sessiz video sorununu onler)
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv" | "anime"
//
// NOTLAR
//   - Eslesme korumasi: TMDB/Cinemeta adlari + yil kapisi (fark > 1 elenir), birebir ad
//     eslesmesi ve dice benzerligi; yanlis dizi oynatma onlenir.
//   - Cloudflare datacenter IP'lerine 403 verebilir; bu durumda getStreams bos dizi
//     dondurur (kullanici IP'si veya proxy gerekebilir).
//   - Tum kod ES5: async/await, template literal, Map/Set, spread, for...of, URL/Buffer
//     kullanilmaz; regex'lerde 's' bayragi kullanilmaz (Hermes uyumlulugu).
// ==========================================================================================
'use strict';

// ==========================================================================================
// 1) Sabitler
// ==========================================================================================

var BASE = 'https://dizilla.la';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

var CATEGORY_PATHS = [
  '/yabanci-dizi-izle',
  '/turkce-dublaj-dizi-izle',
  '/yerli-dizi-izle',
  '/anime-izle',
  '/asya-dizileri-izle',
  '/kdrama-izle',
  '/imdb-top-100'
];

// ==========================================================================================
// 2) Metin yardimcilari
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

function toInt(v) {
  var n = parseInt(String(v == null ? '' : v).replace(/[^0-9-]/g, ''), 10);
  return isNaN(n) ? null : n;
}

/** URL'nin origin kismini verir (URL sinifi kullanmadan). */
function originOf(u) {
  var idx = String(u || '').indexOf('://');
  if (idx === -1) return null;
  var rest = String(u).substring(idx + 3);
  var slash = rest.indexOf('/');
  return String(u).substring(0, idx + 3) + (slash === -1 ? rest : rest.substring(0, slash));
}

/** URL'nin host (yetki) kismini verir. */
function hostOf(u) {
  var origin = originOf(u);
  if (!origin) return String(u || '');
  return origin.replace(/^https?:\/\//, '');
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

/** Mutlak URL'yi path + query'ye indirger (dizilla yollari icin). */
function toSitePath(u) {
  var s = String(u || '');
  var m = /^https?:\/\/[^\/]+(\/[\s\S]*)$/.exec(s);
  if (m) s = m[1];
  return s;
}

/** Embed host'undan saglayici adini turer. */
function providerOf(host) {
  var h = String(host || '').toLowerCase();
  var table = [
    [/pichive\.online/, 'pichive'],
    [/hotlinger\.com/, 'hotlinger'],
    [/playru\.net/, 'playru'],
    [/filese\.me/, 'filese'],
    [/okvip\.cab/, 'okvip'],
    [/betper\d*\.com|betflix\d*\.com/, 'betper'],
    [/medokvip\.com/, 'medokvip'],
    [/vod\.pe|ok\.ru|dailymotion\.com|youtube\.com|youtu\.be/, 'external'],
    [/macellan\.online|ampproject\.org/, 'macellan']
  ];
  for (var i = 0; i < table.length; i++) {
    if (table[i][0].test(h)) return table[i][1];
  }
  return h.replace(/^www\./, '');
}

/** URL uzantisindan akis tipini tahmin eder. */
function detectType(url) {
  var u = String(url).toLowerCase().split('?')[0];
  if (u.indexOf('.m3u8') === u.length - 5 && u.indexOf('.m3u8') !== -1) return 'hls';
  if (u.indexOf('.mpd') === u.length - 4 && u.indexOf('.mpd') !== -1) return 'dash';
  if (u.indexOf('.mp4') === u.length - 4 && u.indexOf('.mp4') !== -1) return 'mp4';
  if (u.indexOf('.m4v') === u.length - 4 && u.indexOf('.m4v') !== -1) return 'mp4';
  if (u.indexOf('.webm') === u.length - 5 && u.indexOf('.webm') !== -1) return 'mp4';
  if (/master|playlist|index\.m3u8/.test(u)) return 'hls';
  return 'unknown';
}

// ==========================================================================================
// 3) Saf ES5 base64 (embed blob'larindaki gizli URL'ler icin)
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

// ==========================================================================================
// 4) Ag katmani (throttle + cookie kavanozu + yeniden deneme)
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

function baseHeaders(referer, accept, hasBody) {
  var h = {
    'User-Agent': USER_AGENT,
    'Accept': accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'sec-ch-ua': '"Chromium";v="126", "Not-A.Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'Referer': referer || BASE + '/',
  };
  if (hasBody) h['Content-Type'] = 'application/json';
  return h;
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

/** Genel istek. Yanit {status, body, headers, finalUrl} dondurur; 403/429/5xx'te tekrar dener. */
function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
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
// 5) RSC flight + JSON-LD parser
// ==========================================================================================

/** Next.js "self.__next_f.push([1,\"...\"])" yiginini decode eder (ES5, 's' bayragi yok). */
function parseFlight(html) {
  var re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  var out = '';
  var m;
  while ((m = re.exec(html))) {
    try { out += JSON.parse('"' + m[1] + '"'); } catch (e) { /* atlanir */ }
  }
  return out;
}

/** <script type="application/ld+json"> bloklarini toplar. */
function parseJsonLd(html) {
  var out = [];
  var re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  var m;
  while ((m = re.exec(html))) {
    var raw = decodeEntities(m[1]).replace(/^\s+|\s+$/g, '');
    try {
      out.push(JSON.parse(raw));
    } catch (e) {
      try {
        var fixed = raw.replace(/\\u00([0-9a-fA-F]{2})/g, function (x, h) {
          return String.fromCharCode(parseInt(h, 16));
        });
        out.push(JSON.parse(fixed));
      } catch (e2) { /* bozuk JSON-LD */ }
    }
  }
  return out;
}

/**
 * Metindeki dengeli JSON nesnelerini toplar; tum needle'leri iceren en kucuk
 * nesneyi once dondurur. (Map yok: start->end nesnesi + artan siralama)
 */
function findJsonObjects(text, needles) {
  if (!text) return [];
  var matched = {};
  var stack = [];
  var inStr = false;
  var esc = false;
  var i, c;
  for (i = 0; i < text.length; i++) {
    c = text.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') stack.push(i);
    else if (c === '}') {
      var start = stack.pop();
      if (start !== undefined) matched[start] = i;
    }
  }
  var results = [];
  for (var s in matched) {
    if (!Object.prototype.hasOwnProperty.call(matched, s)) continue;
    var slice = text.substring(Number(s), matched[s] + 1);
    var ok = true;
    for (var j = 0; j < needles.length; j++) {
      if (slice.indexOf(needles[j]) === -1) { ok = false; break; }
    }
    if (!ok) continue;
    try {
      results.push({ size: slice.length, value: JSON.parse(slice) });
    } catch (e) { /* bozuk JSON */ }
  }
  results.sort(function (a, b) { return a.size - b.size; });
  return results;
}

/** En kucuk uygun JSON nesnesini dondurur (yoksa null). */
function pickJsonObject(text, needleSets) {
  for (var i = 0; i < needleSets.length; i++) {
    var found = findJsonObjects(text, needleSets[i]);
    if (found.length) return found[0].value;
  }
  return null;
}

function pickAllJsonObjects(text, needles) {
  var found = findJsonObjects(text, needles);
  var out = [];
  for (var i = 0; i < found.length; i++) out.push(found[i].value);
  return out;
}

/** Flight payload'indaki dizi kartlarini ({href,title,year,...}) cikarir. */
function extractListingItems(flight) {
  var items = [];
  var seen = [];
  var objs = pickAllJsonObjects(flight, ['"href"', '"title"']);
  for (var i = 0; i < objs.length; i++) {
    var obj = objs[i];
    if (!obj || typeof obj.href !== 'string' || typeof obj.title !== 'string') continue;
    if (obj.href.indexOf('/dizi/') !== 0) continue;
    if (seen.indexOf(obj.href) !== -1) continue;
    seen.push(obj.href);
    items.push({
      id: obj.id != null ? obj.id : null,
      href: obj.href,
      url: obj.href,
      slug: obj.href.replace(/^\/dizi\//, ''),
      title: obj.title,
      poster: obj.poster || null,
      year: toInt(obj.year),
      type: 'tv',
      imdbRating: obj.imdb != null ? obj.imdb : null
    });
  }
  return items;
}

// ==========================================================================================
// 6) Arama: public RPC -> SSR arama sayfasi -> kategori taramasi
// ==========================================================================================

/** 1) public RPC: POST /api/mj {action:'getSearchSuggest'} */
function apiSearch(query) {
  return siteGet(BASE + '/api/mj', {
    method: 'POST',
    body: JSON.stringify({ action: 'getSearchSuggest', params: [query, 20] }),
    accept: 'application/json',
    referer: BASE + '/',
  }).then(function (r) {
    if (r.status !== 200) return [];
    var j;
    try { j = JSON.parse(r.body); } catch (e) { return []; }
    var rows = j && j.result;
    if (rows && typeof rows === 'object' && typeof rows.length !== 'number' && rows.items) rows = rows.items;
    if (!rows || typeof rows.length !== 'number') return [];
    var items = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i] || {};
      var url = row.url ? String(row.url) : null;
      if (!url || url.indexOf('/dizi/') !== 0) continue;
      items.push({
        id: row.title_id != null ? row.title_id : (row.id != null ? row.id : null),
        title: row.title || row.original_title || null,
        originalTitle: row.original_title || null,
        url: url,
        slug: url.replace(/^\/dizi\//, ''),
        poster: row.poster_url || row.poster || null,
        year: toInt(row.year),
        type: 'tv',
        genres: Object.prototype.toString.call(row.genres) === '[object Array]' ? row.genres : [],
        imdbRating: row.imdb != null ? row.imdb : null
      });
    }
    return items;
  }).catch(function () { return []; });
}

/** 2) SSR arama sayfasi: /ara?q= */
function ssrSearch(query) {
  return getPage(BASE + '/ara?q=' + encodeURIComponent(query), { referer: BASE + '/' })
    .then(function (html) {
      return extractListingItems(parseFlight(html));
    })
    .catch(function () { return []; });
}

/** 3) Kategori listelerinde yerel arama (tum kategoriler paralel). */
function listingScan(query) {
  var needle = String(query).toLowerCase();
  var tasks = [];
  for (var i = 0; i < CATEGORY_PATHS.length; i++) {
    (function (cat) {
      tasks.push(
        getPage(BASE + cat, { referer: BASE + '/' })
          .then(function (html) {
            var items = extractListingItems(parseFlight(html));
            var out = [];
            for (var k = 0; k < items.length; k++) {
              var title = String(items[k].title || '').toLowerCase();
              if (title.indexOf(needle) !== -1) out.push(items[k]);
            }
            return out;
          })
          .catch(function () { return []; })
      );
    })(CATEGORY_PATHS[i]);
  }
  return Promise.all(tasks).then(function (groups) {
    var found = [];
    var seen = [];
    for (var g = 0; g < groups.length; g++) {
      for (var k = 0; k < groups[g].length; k++) {
        var it = groups[g][k];
        if (seen.indexOf(it.href) !== -1) continue;
        seen.push(it.href);
        found.push(it);
      }
    }
    return found;
  });
}

/** Uclu strateji: API -> SSR -> kategori taramasi. */
function siteSearch(query) {
  return apiSearch(query).then(function (items) {
    if (items.length) return { source: 'api', items: items };
    return ssrSearch(query).then(function (items2) {
      if (items2.length) return { source: 'ssr', items: items2 };
      return listingScan(query).then(function (items3) {
        return { source: 'listing-scan', items: items3 };
      });
    });
  });
}

// ==========================================================================================
// 7) TMDB/Cinemeta metadata + sik eslesme
// ==========================================================================================

function normalizeForCompare(s) {
  var t = String(s || '').toLowerCase();
  try { t = t.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* normalize yok */ }
  // Turkce'ye ozel: noktasiz i harfi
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

/**
 * Arama sonucu icinden en iyi eslesmeyi secer (ad+tip > ad+yil).
 * Yil farki 1 yildan fazlaysa aday elenir; birebir ad eslesmesi ve dice benzerligi.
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

/** TMDB/IMDB id -> site kart eslesmesi (ad sirasiyla arama + yil kapisi). */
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
// 8) Dizi + bolum verisi (flight + JSON-LD)
// ==========================================================================================

/** Dizi detay sayfasindan metadata + bolum listesi (S/E -> url). */
function getSeriesData(seriesPath) {
  var path = toSitePath(seriesPath);
  return getPage(BASE + path, { referer: BASE + '/' }).then(function (html) {
    var flight = parseFlight(html);
    var raw = pickJsonObject(flight, [
      ['"genreLinks"', '"seasonCount"'],
      ['"seasonCount"', '"episodes"'],
      ['"episodes"', '"slug"'],
      ['"genreLinks"']
    ]) || {};

    var jsonLd = parseJsonLd(html);
    var ldMain = {};
    for (var i = 0; i < jsonLd.length; i++) {
      var x = jsonLd[i];
      if (x && (x['@type'] === 'TVSeries' || x['@type'] === 'TVEpisode')) {
        ldMain = x;
        if (x.containsSeason) break;
      }
    }

    var eps = [];
    var seen = {};
    function addEpisode(season, number, url, title) {
      var sNum = toInt(season) || 1;
      var eNum = toInt(number);
      if (!eNum || !url) return;
      var key = sNum + 'x' + eNum;
      if (seen[key]) return;
      seen[key] = true;
      eps.push({ season: sNum, number: eNum, url: toSitePath(url), title: title || null });
    }

    var rawEps = raw.episodes || [];
    for (var k = 0; k < rawEps.length; k++) {
      var e = rawEps[k] || {};
      addEpisode(e.s || e.season || 1, e.n || e.number || e.episode, e.url, e.title);
    }

    var containsSeason = ldMain.containsSeason || [];
    for (var sn = 0; sn < containsSeason.length; sn++) {
      var season = containsSeason[sn] || {};
      var sNum2 = season.seasonNumber != null ? season.seasonNumber : null;
      var seasonEps = season.episode || [];
      for (var en = 0; en < seasonEps.length; en++) {
        var ep = seasonEps[en] || {};
        addEpisode(sNum2, ep.episodeNumber, ep.url, ep.name);
      }
    }

    var slug = raw.slug || String(path).replace(/^\/dizi\//, '').replace(/\/+$/, '');
    var year = raw.year != null ? toInt(raw.year)
      : (ldMain.datePublished ? toInt(String(ldMain.datePublished).substring(0, 4)) : null);

    return {
      title: raw.title || ldMain.name || null,
      originalTitle: raw.originalTitle || null,
      year: year,
      slug: slug,
      path: raw.path ? toSitePath(raw.path) : path,
      episodes: eps,
      seasonCount: raw.seasonCount != null ? toInt(raw.seasonCount) : (ldMain.numberOfSeasons != null ? toInt(ldMain.numberOfSeasons) : null)
    };
  });
}

/** S/E icin bolum yolunu bulur; flight'da yoksa dizilla URL kalibindan uretir. */
function findEpisodePath(series, s, e) {
  var eps = (series && series.episodes) || [];
  for (var i = 0; i < eps.length; i++) {
    if (eps[i].season === s && eps[i].number === e) return eps[i].url;
  }
  return '/' + series.slug + '-' + s + '-sezon-' + e + '-bolum';
}

/** Bolum sayfasindan oynatici kaynaklarini (sources) cikarir. */
function getEpisodeData(epPath) {
  var path = toSitePath(epPath);
  return getPage(BASE + path, { referer: BASE + '/' }).then(function (html) {
    var flight = parseFlight(html);
    var player = pickJsonObject(flight, [
      ['"sources"', '"hosts"'],
      ['"sources"', '"gate"'],
      ['"sources"']
    ]) || {};

    var sources = [];
    var srcList = player.sources || [];
    for (var i = 0; i < srcList.length; i++) {
      var s = srcList[i] || {};
      if (!s.src) continue;
      sources.push({
        key: s.key || null,
        lang: s.lang || null,
        langLabel: s.langLabel || null,
        quality: s.quality || null,
        name: s.name || null,
        trailer: !!s.trailer,
        embed: absolutize(s.src, BASE + '/')
      });
    }

    var gate = player.gate || {};
    var blocked = gate && gate.kind && gate.kind !== 'play'
      ? { kind: gate.kind, text: player.gateText || null }
      : null;

    return {
      path: path,
      url: BASE + path,
      title: player.ep ? (player.ep.heading || null) : null,
      season: player.ep ? (player.ep.season != null ? player.ep.season : null) : null,
      episode: player.ep ? (player.ep.episode != null ? player.ep.episode : null) : null,
      hosts: player.hosts || [],
      sources: sources,
      blocked: blocked
    };
  });
}

// ==========================================================================================
// 9) Video cozumleyici: embed sayfasi -> HLS/MP4
// ==========================================================================================

/** Metindeki escape'leri (\/, \u002f, ...) duz metne cevirir. */
function normalizeEscape(text) {
  var t = String(text || '');
  t = t.split('\\/').join('/');
  t = t.split('\\u002F').join('/').split('\\u002f').join('/');
  t = t.split('\\u003A').join(':').split('\\u003a').join(':');
  t = t.split('\\x2F').join('/').split('\\x2f').join('/');
  t = t.split('\\u0026').join('&');
  t = t.split('\\u0022').join('"');
  return t;
}

var STREAM_PATTERNS = [
  { type: 'hls', re: /https?:\/\/[^"'\s<>]+?\.m3u8(?:[^"'\s<>]*)?/g },
  { type: 'dash', re: /https?:\/\/[^"'\s<>]+?\.mpd(?:[^"'\s<>]*)?/g },
  { type: 'mp4', re: /https?:\/\/[^"'\s<>]+?\.(?:mp4|m4v|webm)(?:[^"'\s<>]*)?/g }
];

var JSON_STREAM_KEYS = [
  /["']file["']\s*:\s*["']([^"']{6,}?)["']/g,
  /["']src["']\s*:\s*["'](https?:[^"']{6,}?)["']/g,
  /["']hls["']\s*:\s*["'](https?:[^"']{6,}?)["']/g,
  /["']dash["']\s*:\s*["'](https?:[^"']{6,}?)["']/g,
  /["']playlist["']\s*:\s*["'](https?:[^"']{6,}?)["']/g,
  /["']url["']\s*:\s*["'](https?:[^"']{6,}?)["']/g,
  /file\s*:\s*["'](https?:[^"']{6,}?)["']/g,
  /sources\s*:\s*\[([^\]]{4,})\]/g
];

function collectStreams(text, out) {
  var p, m, k;
  for (var i = 0; i < STREAM_PATTERNS.length; i++) {
    p = STREAM_PATTERNS[i];
    p.re.lastIndex = 0;
    while ((m = p.re.exec(text))) out.push({ url: m[0], type: p.type, via: 'regex' });
  }
  for (var j = 0; j < JSON_STREAM_KEYS.length; j++) {
    var re = JSON_STREAM_KEYS[j];
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      var raw = m[1] || m[0];
      var urls = String(raw).match(/https?:\/\/[^"'\s<>\]}]+/g) || [];
      for (k = 0; k < urls.length; k++) {
        out.push({ url: urls[k], type: detectType(urls[k]), via: 'json-key' });
      }
    }
  }
}

/** Bir HTML/JS govdesinden tum aday video URL'lerini cikarir (ES5). */
function extractStreams(text) {
  var out = [];
  if (!text) return out;
  var normalized = normalizeEscape(text);
  collectStreams(normalized, out);

  // base64 blob'lar (ilk 60 aday)
  var b64Re = /["']([A-Za-z0-9+\/]{24,}={0,2})["']/g;
  var blob;
  var blobCount = 0;
  while ((blob = b64Re.exec(normalized)) && blobCount < 60) {
    blobCount++;
    try {
      var plain = bytesToUtf8(b64ToBytes(blob[1]));
      if (/https?:|m3u8|\.mp4/.test(plain)) collectStreams(normalizeEscape(plain), out);
    } catch (e) { /* gecersiz base64 */ }
  }

  // ["a","b","c"].join('') kalibi (ilk 120 aday)
  var arrRe = /\[["'\s]{0,60}?(?:https?:\/\/|[A-Za-z0-9_-]{2,8})[^\]]{0,400}?\]/g;
  var arr;
  var arrCount = 0;
  while ((arr = arrRe.exec(normalized)) && arrCount < 120) {
    arrCount++;
    var parts = String(arr[0]).match(/["']([^"']{1,200})["']/g) || [];
    if (parts.length > 1) {
      var values = [];
      for (var v = 0; v < parts.length; v++) values.push(parts[v].substring(1, parts[v].length - 1));
      var seps = ['', '/'];
      for (var si = 0; si < seps.length; si++) {
        var joined = values.join(seps[si]);
        if (/https?:|m3u8|\.mp4/.test(joined)) collectStreams(joined, out);
      }
      for (var vi = 0; vi < values.length; vi++) {
        if (/^https?:/i.test(values[vi])) collectStreams(values[vi], out);
      }
    }
  }

  // string birlestirme zinciri: "https://" + "cdn" + ".com/x.m3u8"
  var concat = normalized;
  var concatRe = /(["'][^"'\n]{1,200}["'])\s*\+\s*(["'][^"'\n]{1,200}["'])/g;
  for (var pass = 0; pass < 6; pass++) {
    var next = concat.replace(concatRe, function (mm, a, b) {
      var av = a.substring(1, a.length - 1);
      var bv = b.substring(1, b.length - 1);
      var merged = av + bv;
      return (/https?:|m3u8|\.mp4/.test(merged)) ? '"' + merged + '"' : mm;
    });
    if (next === concat) break;
    concat = next;
  }
  if (concat !== normalized) collectStreams(concat, out);

  // tekillestir
  var seen = {};
  var result = [];
  for (var r = 0; r < out.length; r++) {
    var item = out[r];
    var url = String(item.url).split('&amp;').join('&').replace(/^\s+|\s+$/g, '');
    if (!/^https?:\/\//i.test(url)) continue;
    url = url.replace(/["'<>,\s]+$/, '');
    if (seen[url]) continue;
    seen[url] = true;
    result.push({
      url: url,
      type: (item.type && item.type !== 'unknown') ? item.type : detectType(url),
      via: item.via
    });
  }
  return result;
}

/** Embed sayfasindaki API cagilarini (get.php vb.) yakalayip dener. */
function tryApiCalls(html, baseUrl) {
  var candidates = [];
  var re = /(?:fetch|\.get|\.post|open|src)\s*\(?\s*["']([^"']*(?:get|api|player|source|stream)[^"']*)["']/gi;
  var m;
  while ((m = re.exec(html))) {
    var u = m[1];
    if (u.charAt(0) === '/' || u.indexOf('http') === 0) {
      if (candidates.indexOf(u) === -1 && candidates.length < 12) candidates.push(u);
    }
  }
  var found = [];
  var idx = 0;
  function next() {
    if (idx >= candidates.length) return Promise.resolve(found);
    var abs = absolutize(candidates[idx++], baseUrl);
    if (!/^https?:/i.test(abs)) return next();
    return siteGet(abs, {
      referer: baseUrl,
      accept: '*/*',
      extraHeaders: { 'x-requested-with': 'XMLHttpRequest', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' }
    }).then(function (res) {
      if (res.status >= 200 && res.status < 300 && res.body) {
        var streams = extractStreams(res.body);
        for (var i = 0; i < streams.length; i++) {
          streams[i].via = 'api:' + candidates[idx - 1];
          found.push(streams[i]);
        }
      }
      return next();
    }).catch(function () { return next(); });
  }
  return Promise.resolve().then(next);
}

/** Master m3u8 icin kalite varyantlarini listeler. */
function hlsVariants(m3u8Url, referer) {
  return siteGet(m3u8Url, {
    referer: referer || BASE + '/',
    accept: 'application/vnd.apple.mpegurl,application/x-mpegurl,*/*'
  }).then(function (res) {
    if (res.status !== 200 || !res.body) return [];
    var lines = res.body.split(/\r?\n/);
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('#EXT-X-STREAM-INF') !== 0) continue;
      var attrs = lines[i];
      var resM = /RESOLUTION=(\d+)x(\d+)/.exec(attrs);
      var bwM = /BANDWIDTH=(\d+)/.exec(attrs);
      var url = (lines[i + 1] || '').replace(/^\s+|\s+$/g, '');
      if (!url) continue;
      out.push({
        url: absolutize(url, m3u8Url),
        quality: resM ? resM[2] + 'p' : 'unknown',
        height: resM ? parseInt(resM[2], 10) : null,
        bandwidth: bwM ? parseInt(bwM[1], 10) : null,
        type: 'hls'
      });
    }
    return out;
  }).catch(function () { return []; });
}

/**
 * Embed URL'sini gercek video kaynagina cevirir.
 * Adaylar: embed'in kendisi + ayni ?v= kimligiyle alternatif host'lar (site allowlist).
 * Donus: {ok, provider, embed, bestUrl, quality, streams, variants, resolvedFrom, error}
 */
function resolveEmbed(embedUrl, refererPage, hosts, maxCandidates) {
  var result = {
    ok: false,
    provider: providerOf(hostOf(embedUrl)),
    embed: embedUrl,
    bestUrl: null,
    quality: null,
    streams: [],
    variants: [],
    resolvedFrom: null,
    candidates: [],
    error: null
  };

  var candidates = [embedUrl];
  var idM = /[?&]v=([^&]+)/.exec(embedUrl);
  var pathM = /^https?:\/\/[^\/]+(\/[^?]*)/.exec(embedUrl);
  if (idM && pathM && hosts && hosts.length) {
    var vid;
    try { vid = decodeURIComponent(idM[1]); } catch (e) { vid = idM[1]; }
    for (var h = 0; h < hosts.length && candidates.length < (maxCandidates || 3); h++) {
      var host = String(hosts[h] || '');
      if (!host || host.indexOf('*.') === 0) continue;
      var alt = 'https://' + host + pathM[1] + '?v=' + encodeURIComponent(vid);
      if (candidates.indexOf(alt) === -1) candidates.push(alt);
    }
  }

  var blocked = null;
  var idx = 0;
  function tryCand() {
    if (idx >= candidates.length) {
      result.error = blocked
        ? 'Embed erisimi engellendi (HTTP ' + blocked + ' / Cloudflare WAF); TR IP veya proxy gerekebilir.'
        : 'Embed sayfasinda MP4/M3U8/MPD bulunamadi (ya da erisilemedi).';
      return Promise.resolve(result);
    }
    var cand = candidates[idx++];
    return siteGet(cand, {
      referer: refererPage || BASE + '/',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      extraHeaders: { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' }
    }).then(function (res) {
      result.candidates.push({ url: cand, status: res.status });
      if (res.status === 403 || res.status === 451) { blocked = res.status; return tryCand(); }
      if (res.status < 200 || res.status >= 300) return tryCand();
      var streams = extractStreams(res.body);
      if (streams.length) return streams;
      return tryApiCalls(res.body, cand);
    }).then(function (streams) {
      if (streams && streams.length) {
        result.ok = true;
        result.streams = streams;
        result.resolvedFrom = cand;
        // en iyi aday: master/playlist adi gecen HLS > ilk HLS > MP4
        var best = null;
        for (var k = 0; k < streams.length; k++) {
          var st = streams[k];
          if (st.type === 'hls' && /master|playlist/i.test(st.url)) { best = st; break; }
        }
        if (!best) {
          for (var k2 = 0; k2 < streams.length; k2++) {
            if (streams[k2].type === 'hls') { best = streams[k2]; break; }
          }
        }
        if (!best) {
          for (var k3 = 0; k3 < streams.length; k3++) {
            if (streams[k3].type === 'mp4') { best = streams[k3]; break; }
          }
        }
        if (!best) best = streams[0];
        result.bestUrl = best.url;
        if (best.type !== 'hls') {
          result.quality = best.type === 'mp4' ? 'MP4' : null;
          return result;
        }
        return hlsVariants(best.url, refererPage || BASE + '/').then(function (variants) {
          result.variants = variants;
          if (variants.length) {
            // en yuksek cozunurluklu varyantin etiketi (akis URL'si MASTER kalir)
            var maxHeight = null;
            for (var v = 0; v < variants.length; v++) {
              if (variants[v].height && (maxHeight === null || variants[v].height > maxHeight)) {
                maxHeight = variants[v].height;
              }
            }
            if (maxHeight) result.quality = maxHeight + 'p';
          }
          return result;
        });
      }
      return tryCand();
    }).catch(function (e) {
      result.candidates.push({ url: cand, error: e && e.message ? e.message : String(e) });
      return tryCand();
    });
  }
  return Promise.resolve().then(tryCand);
}

// ==========================================================================================
// 10) Nuvio cikisi: getStreams
// ==========================================================================================

function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[Dizilla][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;

  return resolveItem(id, mediaType).then(function (item) {
    console.log(logPrefix + ' eslesme { title: ' + item.title + ', url: ' + item.url + ' }');
    return getSeriesData(item.url).then(function (series) {
      var seriesTitle = item.title || series.title || '';
      var epPath = findEpisodePath(series, s, e);
      console.log(logPrefix + ' bolum { S' + s + 'E' + e + ', url: ' + epPath + ' }');
      return getEpisodeData(epPath).then(function (epData) {
        if (epData.blocked) {
          throw new Error('Icerik kapali (' + epData.blocked.kind + '): ' + (epData.blocked.text || ''));
        }
        var sources = [];
        for (var i = 0; i < epData.sources.length; i++) {
          if (!epData.sources[i].trailer) sources.push(epData.sources[i]);
        }
        if (!sources.length) throw new Error('Bolum sayfasinda embed kaynagi yok: ' + epPath);

        // ayni embed URL'sini bir kez coz, sirali ilerle (throttle ile uyumlu)
        var resolved = [];
        var cache = {};
        var idx = 0;
        function nextSource() {
          if (idx >= sources.length) return Promise.resolve(resolved);
          var src = sources[idx++];
          if (cache[src.embed]) {
            resolved.push({ src: src, res: cache[src.embed] });
            return nextSource();
          }
          return resolveEmbed(src.embed, epData.url, epData.hosts).then(function (res) {
            cache[src.embed] = res;
            console.log(logPrefix + ' embed { ' + src.embed + ' -> ok:' + res.ok + (res.bestUrl ? ', ' + res.bestUrl : '') + (res.error ? ', hata: ' + res.error : '') + ' }');
            resolved.push({ src: src, res: res });
            return nextSource();
          }).catch(function () {
            return nextSource();
          });
        }
        return nextSource().then(function (results) {
          var streams = [];
          var seenUrl = {};
          for (var r = 0; r < results.length; r++) {
            var src2 = results[r].src;
            var res2 = results[r].res;
            if (!res2.ok || !res2.bestUrl) continue;
            if (seenUrl[res2.bestUrl]) continue;
            seenUrl[res2.bestUrl] = true;
            var langLabel = src2.langLabel || src2.lang || '';
            var quality = res2.quality || 'HLS';
            var epTitle = seriesTitle + ' ' + s + 'x' + (e < 10 ? '0' + e : e) + (langLabel ? ' (' + langLabel + ')' : '');
            streams.push({
              name: '⌜ Dizilla ⌟ | ' + (langLabel ? langLabel + ' | ' : '') + res2.provider + ' | ' + quality,
              title: epTitle,
              url: res2.bestUrl,
              quality: quality,
              size: 'Unknown',
              headers: {
                'User-Agent': USER_AGENT,
                'Referer': BASE + '/',
              },
              subtitles: [],
            });
          }
          if (!streams.length) {
            var errMsg = 'Cozulebilir akis yok';
            for (var c = 0; c < results.length; c++) {
              if (results[c].res.error) { errMsg = results[c].res.error; break; }
            }
            throw new Error(errMsg);
          }
          return streams;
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

// Nuvio yerel scraper sozlesmesi
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getStreams: getStreams };
}

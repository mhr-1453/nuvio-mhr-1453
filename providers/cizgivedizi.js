// ==========================================================================================
// CizgiVeDizi Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: cizgivedizi-scraper.js (tek dosya Node scraper, cizgivedizi.net) Nuvio saglayici
// bicimine cevirilmistir (ES5 + Promise zinciri, Hermes uyumlu).
//
// Site  : cizgivedizi.net (Cizgi ve Dizi — cizgi film, anime, dizi; Turkce)
// Tur   : Dizi, anime, film
//
// URL YAPISI
//   Dizi    : /dizi/{id}/{slug}          bolum : /dizi/{id}/{slug}/{b}/
//   Film    : /film/{id}/{slug}
//   Arama   : /?ajax=search&q=<q>        (JSON dizi; WAF icinde ise /arsiv yedegi)
//   Katalog : /arsiv                     (A-Z dizi/film listesi)
//
// VIDEO ZINCIRI (cvd-player, merkezi oynatici)
//   1. GET /diziyeni/video_sources.php?s=<siteid>&b=<bolumNo> [&refresh=1]
//      Referer: /dizi/<siteid>/  (X-Requested-With: XMLHttpRequest)
//      -> { ok, sources:[{ad, kanal, group, v, part, take, embed}] }
//      embed = /diziyeni/player.php?k=<bridgeKey>&sw=<ts>&cvdsrc=<v>&cvdsrcidx=<i>
//   2. GET https://video.cizgivedizi.net/yetki.php?k=<bridgeKey> [&renew=1]
//      Referer: https://cizgivedizi.net/  Origin: https://cizgivedizi.net
//      -> 204 + X-CVD-Video-URL: /<43 karakterlik opak yol> headeri
//         + Set-Cookie: cvd_video_sid / _dev / _auth (video isteginde geri gonderilir)
//   3. GET https://video.cizgivedizi.net/<opak yol>  (Range destekli)
//      -> 206 video/mp4 dogrudan akis. Cookie + Referer zorunlu.
//
// WAF: Imunify360 "Bir dakika lutfen" arasayfasi (yuklenince yeniden dener).
//      Cevap icinde bu metin gorulurse bekleyip tekrar denenir.
//
// BOLUM NO (b): dizi sayfasindaki satir linkindeki sayi (global sayac degil,
// sezonkutu "sN" icindeki sira + "N. Sezon M. Bolum" idx etiketi ile eslenir).
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv" | "anime"
//
// NOTLAR
//   - Eslesme korumasi: TMDB/Cinemeta adlari + yil kapisi (fark > 1 elenir),
//     birebir ad eslesmesi ve dice benzerligi; yanlis dizi/film oynatma onlenir.
//   - Film akislari: video_sources.php?s=<filmid>&b=1 ile denenir (best-effort).
//   - Tum regex desenleri new RegExp('...') string biciminde; async/await YOK.
// ==========================================================================================
'use strict';

// Site ve video originleri
var BASE = 'https://cizgivedizi.net';
var VIDEO_ORIGIN = 'https://video.cizgivedizi.net';

var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

// Yardimci karakter sabitleri (kacis kullanimini onlemek icin)
var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var NL = String.fromCharCode(10);   // satir sonu
var CR = String.fromCharCode(13);   // satir basi
var TAB = String.fromCharCode(9);   // tab
var BS = String.fromCharCode(92);   // ters bolu
var WS = ' ' + NL + CR + TAB;
var WSCLASS = '[' + WS + ']';       // regex bosluk sinifi
var Q = '[' + DQ + APOS + ']';      // tirnak sinifi
var NQ = '[^' + DQ + APOS + ']';    // tirnak disi sinifi

// Imunify360 arasayfa isaretleri
var CHALLENGE_MARKERS = ['Bir dakika', 'id="outer-container"', 'Imunify360'];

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

/** Metin icerisindeki (19|20)xx biciminde yili dondurur. */
function findYearIn(text) {
  var m = clean(text).match(new RegExp('(?:19|20)[0-9]{2}'));
  return m ? parseInt(m[0], 10) : null;
}

/** Arasayfa (WAF challenge) mi? */
function isChallenge(text) {
  var t = String(text || '');
  for (var i = 0; i < CHALLENGE_MARKERS.length; i++) {
    if (t.indexOf(CHALLENGE_MARKERS[i]) !== -1) return true;
  }
  return false;
}

/** Kaynaktan site kimligi (dizi/film kodu) cikarir: /dizi/fg/... -> fg */
function siteIdOf(url) {
  var m = new RegExp('/(?:dizi|film)/([^/]+)', 'i').exec(String(url || ''));
  return m ? decodeURIComponent(m[1]) : null;
}

// ==========================================================================================
// 1) Ag katmani (throttle + challenge/ucretli yeniden deneme)
// ==========================================================================================

var _lastRequestAt = 0;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  var wait = _lastRequestAt + 300 - Date.now();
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

/**
 * Ana site cookie kavanozu: Imunify360/oturum Set-Cookie'leri saklanir ve
 * sonraki cizgivedizi.net isteklerinde geri gonderilir (yetki.php sonrasi
 * video istegindeki cvd_video_sid gibi).
 */
var _siteCookie = null;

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

/**
 * Set-Cookie basliklarini toplayip cookie satirina cevirir.
 * RN/whatwg farkliliklarina karsi savunmalidir (get/map yedegi).
 */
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

/**
 * Genel istek. Yanit {status, body, headers, finalUrl} dondurur.
 * Arasayfa/Imunify360 görulurse daha uzun bekleme ile tekrar dener (3 deneme).
 */
function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    var reqHeaders = Object.assign(baseHeaders(opts.referer, opts.accept), opts.extraHeaders || {});
    // Ana site isteklerinde saklanan cookie'leri geri gonder
    if (String(url).indexOf(BASE) === 0 && _siteCookie) reqHeaders['Cookie'] = _siteCookie;
    return fetch(url, {
      method: opts.method || 'GET',
      headers: reqHeaders,
      body: opts.body,
    }).then(function (res) {
      // Ana site Set-Cookie'lerini kavanoza al
      if (String(url).indexOf(BASE) === 0) {
        var got = cookieFromHeaders(res.headers);
        if (got) _siteCookie = mergeCookies(_siteCookie, got);
      }
      return res.text().then(function (body) {
        return {
          status: res.status,
          body: body,
          headers: res.headers,
          finalUrl: res.url || url,
        };
      });
    });
  }).then(function (r) {
    // WAF arasayfasi (200) VEYA Imunify360 403 engeli: bekle ve yeniden dene
    if (n < 3 && (isChallenge(r.body) || (r.status === 403 && String(url).indexOf(BASE) === 0))) {
      console.log('[CizgiVeDizi] WAF/403 (HTTP ' + r.status + '), tekrar deneme ' + (n + 1) + ': ' + url);
      return sleep(4000 + n * 4000).then(function () { return siteGet(url, opts, n + 1); });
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

/** JSON istek (ajax uçları: ?ajax=search, video_sources.php). */
function getJson(url, options) {
  var opts = Object.assign({
    accept: 'application/json, text/plain, */*',
    extraHeaders: {
      'X-Requested-With': 'XMLHttpRequest',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
    },
  }, options || {});
  return siteGet(url, opts).then(function (r) {
    if (r.status !== 200) throw new Error('JSON ' + r.status + ': ' + url);
    try {
      return JSON.parse(r.body);
    } catch (e) {
      throw new Error('JSON cozumleme hatasi: ' + url + ' (' + String(r.body).substring(0, 120) + ')');
    }
  });
}

// ==========================================================================================
// 2) Arama + katalog + dizi sayfasi cozumleme
// ==========================================================================================

/** ?ajax=search JSON dizisini kart bicimine cevirir. */
function normalizeSearchItems(data) {
  var out = [];
  if (!data || typeof data.length !== 'number') return out;
  for (var i = 0; i < data.length; i++) {
    var it = data[i];
    if (!it) continue;
    var url = it.url || it.href || '';
    if (!url) continue;
    url = absolutize(url, BASE + '/');
    var isFilm = String(it.type) === 'film' || url.indexOf('/film/') !== -1;
    var title = it.title || it.ad || it.name || '';
    if (!title) continue;
    out.push({
      type: isFilm ? 'movie' : 'tv',
      url: url,
      title: clean(title),
      year: null, // arama JSON'unda yil yok
      id: siteIdOf(url),
    });
  }
  return out;
}

/** /arsiv A-Z katalog sayfasindan dizi/film linklerini toplar. */
function parseCatalog(html) {
  var out = [];
  var seen = {};
  var re = new RegExp('<a[^>]+href[=]' + Q + '(/(?:dizi|film)/' + NQ + '+)' + Q + '[^>]*>([^]*?)</a>', 'gi');
  var m;
  while ((m = re.exec(html)) !== null) {
    var href = m[1];
    if (seen[href]) continue;
    var title = clean(m[2]);
    if (!title || title.length > 120) continue;
    seen[href] = true;
    out.push({
      type: href.indexOf('/film/') === 0 ? 'movie' : 'tv',
      url: BASE + href,
      title: title,
      year: null,
      id: siteIdOf(href),
    });
  }
  return out;
}

/**
 * Site aramasi: once ?ajax=search JSON; bos/engelli ise /arsiv katalogu
 * uzerinden yerel filtre.
 */
function siteSearch(query) {
  var q = encodeURIComponent(String(query || '').trim());
  return getJson(BASE + '/?ajax=search&q=' + q, { referer: BASE + '/' }).then(function (data) {
    var items = normalizeSearchItems(data);
    if (items.length) return items;
    return catalogFallback(query);
  }).catch(function () {
    return catalogFallback(query);
  });
}

/** Katalog yedegi: /arsiv sayfasindan ad icerenleri filtreler. */
function catalogFallback(query) {
  var needle = normalizeForCompare(query);
  if (!needle) return Promise.resolve([]);
  return getPage(BASE + '/arsiv', { referer: BASE + '/' }).then(function (html) {
    var cat = parseCatalog(html);
    var out = [];
    for (var i = 0; i < cat.length && out.length < 50; i++) {
      if (normalizeForCompare(cat[i].title).indexOf(needle) !== -1) out.push(cat[i]);
    }
    return out;
  }).catch(function () {
    return [];
  });
}

/** Dizi satiri: url, b degeri, sezon, "M. Bolum" etiketi. */
function parseRow(bodyHtml) {
  var rowRe = new RegExp('<a[^>]+href[=]' + Q + '(/dizi/' + NQ + '+/' + NQ + '+/[0-9]+/' + NQ + '*)' + Q + '[^>]*class[=]' + Q + 'row' + NQ + '*' + Q + '[^>]*>([^]*?)</a>', 'gi');
  var out = [];
  var m;
  while ((m = rowRe.exec(bodyHtml)) !== null) {
    var href = m[1];
    var row = m[2];
    // URL sonu: /{b}/ -> sondaki sayiyi al
    var bM = (new RegExp('/([0-9]+)/' + NQ + '*$')).exec(href);
    var b = bM ? parseInt(bM[1], 10) : null;
    var idxHtml = (new RegExp('class[=]' + Q + 'idx' + NQ + '*' + Q + '[^>]*>([^]*?)</span>', 'i')).exec(row);
    var idx = clean(idxHtml ? idxHtml[1] : '');
    var seasonM = toInt((new RegExp('([0-9]+)' + WSCLASS + '*[.]' + WSCLASS + '*Sezon', 'i')).exec(idx) ? (new RegExp('([0-9]+)' + WSCLASS + '*[.]' + WSCLASS + '*Sezon', 'i')).exec(idx)[1] : null);
    var labelEp = toInt((new RegExp('([0-9]+)' + WSCLASS + '*[.]' + WSCLASS + '*B[oö]l[uü]m', 'i')).exec(idx) ? (new RegExp('([0-9]+)' + WSCLASS + '*[.]' + WSCLASS + '*B[oö]l[uü]m', 'i')).exec(idx)[1] : null);
    var nameM = (new RegExp('<span[^>]*class[=]' + Q + 'name' + NQ + '*' + Q + '[^>]*>([^]*?)</span>', 'i')).exec(row);
    out.push({
      url: BASE + href,
      b: b,
      season: seasonM,
      labelEp: labelEp,
      label: idx,
      title: nameM ? clean(nameM[1]) : '',
    });
  }
  return out;
}

/**
 * Dizi sayfasindaki butun bolum satirlarini toplar.
  * Sezon kutulari (<div id="sN" class="list-box">) sezon bilgisini verir;
 * kutu bulunamazsa idx etiketindeki "N. Sezon" kullanilir.
 */
function parseSeriesEpisodes(html) {
  var rows = [];
  var boxRe = new RegExp('<div[^>]+id[=]' + Q + '(' + NQ + '+)' + Q + '[^>]*class[=]' + Q + 'list-box', 'gi');
  var boxes = [];
  var bm;
  while ((bm = boxRe.exec(html)) !== null) {
    boxes.push({ id: bm[1], start: bm.index + bm[0].length });
  }
  var i;
  if (boxes.length) {
    for (i = 0; i < boxes.length; i++) {
      var end = i + 1 < boxes.length ? boxes[i + 1].start : Math.min(boxes[i].start + 250000, html.length);
      var body = html.substring(boxes[i].start, end);
      var boxRows = parseRow(body);
      var season = toInt(new RegExp('^s([0-9]+)$', 'i').test(boxes[i].id) ? boxes[i].id.replace(/^s/i, '') : null);
      for (var r = 0; r < boxRows.length; r++) {
        if (season !== null && boxRows[r].season === null) boxRows[r].season = season;
        rows.push(boxRows[r]);
      }
    }
  }
  // kutular bulunamiyor ya da bos: tum sayfada satirlari tara
  if (!rows.length) rows = parseRow(html);
  return rows;
}

/**
 * (sezon, bolum) -> site b degeri.
 * 1) sezon + "M. Bolum" etiketi eslesmesi
 * 2) sezon grubunda siralama (1-tabanli)
 * 3) sezon bilgisi yoksa sira/etiket
 * 4) b degeri dogrudan eslesmesi
 */
function pickEpisode(rows, season, episode) {
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;
  var i;
  var hasSeasonInfo = false;
  for (i = 0; i < rows.length; i++) {
    if (rows[i].season !== null && rows[i].season !== undefined) { hasSeasonInfo = true; break; }
  }
  // 1) sezon + etiket
  for (i = 0; i < rows.length; i++) {
    if (rows[i].season === s && rows[i].labelEp === e) return rows[i];
  }
  // 2) sezon grubunda sira
  var inSeason = [];
  for (i = 0; i < rows.length; i++) {
    if (rows[i].season === s) inSeason.push(rows[i]);
  }
  if (inSeason.length && e <= inSeason.length) return inSeason[e - 1];
  // 3) sezon bilgisi yoksa
  if (!hasSeasonInfo) {
    for (i = 0; i < rows.length; i++) {
      if (rows[i].labelEp === e) return rows[i];
    }
    if (e <= rows.length) return rows[e - 1];
  }
  // 4) b dogrudan
  for (i = 0; i < rows.length; i++) {
    if (rows[i].b === e && (rows[i].season === null || rows[i].season === undefined || rows[i].season === s)) return rows[i];
  }
  return null;
}

// ==========================================================================================
// 3) Eslesme yardimcilari (TMDB/Cinemeta -> site arama kaydi)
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
  return siteGet(url, { accept: 'application/json', referer: 'https://www.themoviedb.org/' }).then(function (r) {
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
  return siteGet(url, { accept: 'application/json', referer: 'https://www.themoviedb.org/' }).then(function (r) {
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
      return {
        names: names,
        year: meta.releaseInfo ? parseInt(String(meta.releaseInfo).substring(0, 4), 10) || null : null,
        imdbId: id,
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

/** TMDB/IMDB kimligini CizgiVeDizi arama kaydina cevirir. */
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
        throw new Error('CizgiVeDizi uzerinde bulunamadi: ' + names.join(' / '));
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
// 4) Video zinciri: video_sources.php -> player.php k= -> yetki.php -> dogrudan MP4
// ==========================================================================================

/** video_sources.php cevabindan kaynak listesi. */
function fetchSources(siteId, b, logPrefix) {
  var url = BASE + '/diziyeni/video_sources.php?s=' + encodeURIComponent(String(siteId).toLowerCase()) + '&b=' + encodeURIComponent(String(b));
  return getJson(url, { referer: BASE + '/dizi/' + encodeURIComponent(String(siteId)) + '/' }).then(function (raw) {
    var arr = raw && raw.sources && typeof raw.sources.length === 'number' ? raw.sources : [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var s = arr[i];
      if (!s || !s.embed) continue;
      // yalnizca merkezi oynatici (cvd-player) cozulebilir; sibnet/voe vb. embed'ler atlanir
      if (String(s.embed).indexOf('/diziyeni/player.php') === -1) continue;
      out.push({
        index: i,
        name: s.ad || null,
        channel: s.kanal || null,
        group: s.group || null,
        embedPath: s.embed,
      });
    }
    console.log(logPrefix + ' kaynaklar: ' + out.length + ' cvd-player (toplam ' + arr.length + ')');
    return out;
  });
}

/** player.php embed yolundan bridge anahtari (k=). */
function bridgeKeyOf(embedPath) {
  var m = new RegExp('[?&]k=([^&]+)').exec(String(embedPath || ''));
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * yetki.php: 204 + X-CVD-Video-URL headeri + Set-Cookie.
 * 410/403 -> anahtar suresi dolmus: renew=1 ile yeniden denenir.
 */
function authorize(key, attemptNo) {
  var n = attemptNo || 0;
  var url = VIDEO_ORIGIN + '/yetki.php?k=' + encodeURIComponent(key) + (n > 0 ? '&renew=1' : '');
  return siteGet(url, {
    referer: BASE + '/',
    accept: '*/*',
    extraHeaders: {
      'Origin': BASE,
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-site',
    },
  }).then(function (r) {
    if (r.status === 204 || r.status === 200) {
      var path = null;
      try {
        path = r.headers && typeof r.headers.get === 'function' ? r.headers.get('x-cvd-video-url') : null;
      } catch (e) { path = null; }
      if (!path && r.headers && r.headers.map) {
        path = r.headers.map['x-cvd-video-url'] || null;
      }
      var cookie = cookieFromHeaders(r.headers);
      if (path) return { path: path, cookie: cookie };
      throw new Error('yetki.php video yolu headeri yok (X-CVD-Video-URL)');
    }
    if ((r.status === 410 || r.status === 403) && n < 2) {
      return sleep(1500 + n * 2000).then(function () { return authorize(key, n + 1); });
    }
    throw new Error('yetki.php HTTP ' + r.status + ' (k: ' + key.substring(0, 8) + '...)');
  });
}

/** Tek kaynagi oynatilabilir MP4 URL'ine cevirir. */
function resolveSource(siteId, b, source, logPrefix) {
  var key = bridgeKeyOf(source.embedPath);
  if (!key) {
    return Promise.reject(new Error('bridge anahtari yok (embedPath: ' + String(source.embedPath).substring(0, 80) + ')'));
  }
  return authorize(key).then(function (auth) {
    return {
      url: VIDEO_ORIGIN + auth.path,
      cookie: auth.cookie,
      channel: source.channel || source.name || source.group || null,
    };
  });
}

/** Kaynaklari akis girdilerine cevirir (ilk kaynak ana girdi, sonrakiler yedek). */
function sourcesToStreams(siteId, b, sources, mediaTitle, logPrefix) {
  var streams = [];
  var idx = 0;
  function next() {
    if (idx >= sources.length || streams.length >= 3) return Promise.resolve(streams);
    var s = sources[idx++];
    return resolveSource(siteId, b, s, logPrefix).then(function (res) {
      // Video istegi basliklari — scraper'in browserHeaders + sec-fetch(video)
      // setinin birebir kopyasi; eksik basliklarda Cloudflare 403 donuyor.
      var headers = {
        'User-Agent': USER_AGENT,
        'Accept': '*/*',
        'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
        'Accept-Encoding': 'identity',
        'Referer': BASE + '/',
        'sec-fetch-dest': 'video',
        'sec-fetch-mode': 'no-cors',
        'sec-fetch-site': 'same-site',
        'sec-ch-ua': '"Chromium";v="126", "Not-A.Brand";v="24"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
      };
      if (res.cookie) headers['Cookie'] = res.cookie;
      var srcLabel = res.channel ? res.channel : ('Kaynak ' + s.index);
      var isMain = streams.length === 0;
      streams.push({
        name: '⌜ CizgiVeDizi ⌟ | MP4' + (isMain ? '' : ' | ' + srcLabel),
        title: mediaTitle + ' · ' + srcLabel,
        url: res.url,
        quality: 'MP4',
        size: 'Unknown',
        headers: headers,
        subtitles: [],
      });
      console.log(logPrefix + ' akis cozuldu [' + srcLabel + ']: ' + res.url.substring(0, 72) + '...');
      return next();
    }).catch(function (err) {
      console.log(logPrefix + ' kaynak ' + s.index + ' cozulemedi: ' + (err && err.message ? err.message : err));
      return next();
    });
  }
  return next();
}

// ==========================================================================================
// 5) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

/** Film: video_sources.php?s=<filmid>&b=1 (best-effort) -> dogrudan MP4. */
function getMovieStreams(item, mediaTitle, logPrefix) {
  var siteId = item.id || siteIdOf(item.url);
  if (!siteId) return Promise.reject(new Error('film site kimligi bulunamadi: ' + item.url));
  console.log(logPrefix + ' film kaynagi deneniyor { siteId: ' + siteId + ', b: 1 }');
  return fetchSources(siteId, 1, logPrefix)
    .then(function (sources) {
      if (!sources.length) throw new Error('bu film icin cvd-player kaynagi yok');
      return sourcesToStreams(siteId, 1, sources, mediaTitle, logPrefix);
    });
}

/**
 * Dizi/anime: dizi sayfasindan bolum tablosu -> (S,E) eslestir -> b degeri ->
 * video_sources.php -> yetki.php -> dogrudan MP4.
 */
function getEpisodeStreams(item, season, episode, mediaTitle, logPrefix) {
  var siteId = item.id || siteIdOf(item.url);
  if (!siteId) return Promise.reject(new Error('dizi site kimligi bulunamadi: ' + item.url));
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;

  return getPage(item.url, { referer: BASE + '/' }).then(function (html) {
    var rows = parseSeriesEpisodes(html);
    console.log(logPrefix + ' bolum tablosu: ' + rows.length + ' satir');
    var target = pickEpisode(rows, s, e);
    if (!target) {
      throw new Error('bolum bulunamadi: S' + s + 'E' + e + ' (' + rows.length + ' satir tarandi)');
    }
    console.log(logPrefix + ' bolum eslesti { S' + target.season + 'E' + target.labelEp + ', b: ' + target.b + ', url: ' + target.url + ' }');
    var b = target.b !== null ? target.b : e;
    return fetchSources(siteId, b, logPrefix).then(function (sources) {
      if (!sources.length) throw new Error('bu bolum icin cvd-player kaynagi yok (b: ' + b + ')');
      return sourcesToStreams(siteId, b, sources, mediaTitle, logPrefix);
    });
  });
}

/**
 * getStreams ana girisi.
 * 1) TMDB/IMDB -> CizgiVeDizi eslesmesi (?ajax=search; ad + yil kapisi;
 *    JSON ucu WAF'ta ise /arsiv katalog yedegi)
 * 2) dizi  : /dizi/{id}/{slug} bolum tablosu -> (S,E) -> video_sources -> yetki -> MP4
 *    film  : video_sources.php?s=<filmid>&b=1 -> ayni zincir (best-effort)
 */
function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[CizgiVeDizi][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var wantMovie = mediaType === 'movie';

  return resolveItem(id, mediaType).then(function (item) {
    console.log(logPrefix + ' eslesme { title: ' + item.title + ', tip: ' + item.type + ', url: ' + item.url + ' }');
    var isMovie = wantMovie || item.type === 'movie';
    var epNum = toInt(episode);
    var mediaTitle;
    if (isMovie) {
      mediaTitle = item.title || '';
      return getMovieStreams(item, mediaTitle, logPrefix);
    }
    mediaTitle = item.title + ' ' + toInt(season) + 'x' + (epNum !== null && epNum < 10 ? '0' + epNum : epNum);
    return getEpisodeStreams(item, season, episode, mediaTitle, logPrefix);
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

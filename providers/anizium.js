// ==========================================================================================
// Anizium Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: anizium.co — kullanici tarafindan saglanan "anizium-scraper.js" analiz
// aracindaki yapi bilgisi esas alindi (JSON-LD, __NEXT_DATA__, /anime/<slug> adres
// yapisini, bolum linkleri, iframe oynatici tespiti). ES5 + Promise zinciri, Hermes
// uyumlu Nuvio saglayicisi.
//
// SITE  : https://anizium.co (4K anime platformu, Cloudflare korumali)
// Tur   : Anime (sezon/bolum yapisi) ve film
//
// URL YAPISI
//   Icerik  : /anime/<slug>
//   Arama   : birden fazla desen PARALEL denenir (/?s=, /arama?q=, /search?q=,
//             /anime?search=) — en cok kart donen desen kullanilir.
//   Bolum   : once sayfa verisindeki seasons/episodes yapisindan (__NEXT_DATA__ /
//             JSON-LD / window.__DATA__), olmazsa 'bolum' iceren linklerden
//             eslenir; en son olarak /anime/<slug>-bolum-<N> adres tahmini yapilir.
//
// AKIS ZINCIRI
//   1. Sayfa ve oynatici script'lerindeki dogrudan .m3u8 / .mp4 adresleri
//      (JSON icinde "ters bolu ile escape" edilmis adresler de normalize edilir)
//   2. <video> / <source> etiketleri
//   3. iframe embed sayfalari (embed kaynagindaki m3u8/mp4 ve .vtt/.srt altyazilar)
//
// NOTLAR
//   - Site Cloudflare korumali: sunucu/sunucu-benzeri IP'lerden 403 alinabilir;
//     403 durumunda anlasilir hata loglanir, cihaz uzerinde Nuvio icerisinde
//     deneme onerilir.
//   - Eslesme korumasi: TMDB adlari + yil kapisi (fark > 1 elenir) + dice/prefix
//     eslesmesi (esik 60); yanlis dizi/film/anime oynatma onlenir.
//   - Hiz: aday ad aramalari paralel, throttle 120 ms, tek hizli yeniden deneme;
//     TMDB/eslesme/akis oturum onbellekleri (10 dk) ile ilk deneme zaman asimina
//     ugrasa bile ikinci deneme aninda doner (Nuvio "X saniye" hatasi icin).
//   - Dosya kasitli olarak hicbir literal backslash icermez (depodaki kurallara
//     uygun); regex'ler new RegExp string biciminde kurulur.
// ==========================================================================================
'use strict';

// Hostler
var HOST = 'https://anizium.co';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';

// Yardimci karakter sabitleri (kacis kullanimini onlemek icin)
var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var NL = String.fromCharCode(10);   // satir sonu
var CR = String.fromCharCode(13);   // satir basi
var TAB = String.fromCharCode(9);   // tab
var BS = String.fromCharCode(92);   // ters bolu (sadece teshis/temizlik icin)
var WS = ' ' + NL + CR + TAB;
var WSCLASS = '[' + WS + ']';       // regex bosluk sinifi
var Q = '[' + DQ + APOS + ']';      // tirnak sinifi
var NQ = '[^' + DQ + APOS + ']';    // tirnak disi sinifi
var URLSTOP = '[^' + DQ + APOS + '<>() ]'; // URL icinde bulunmayan karakter sinifi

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

function stripTrailingSlash(u) {
  return String(u || '').replace(/[/]+$/, '');
}

/** JSON/script icindeki escape edilmis (ters bolu) adresleri normalize eder. */
function unescapeSlashes(text) {
  return String(text || '').split(BS).join('');
}

/** Metin icinde 4 haneli yil arar. */
function pickYear() {
  for (var i = 0; i < arguments.length; i++) {
    var c = arguments[i];
    if (!c) continue;
    var m = new RegExp('(19|20)[0-9][0-9]', '').exec(String(c));
    if (m) return parseInt(m[0], 10);
  }
  return null;
}

// ==========================================================================================
// 1) Eslesme yardimcilari (TMDB -> site arama karti)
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

/** Basliktaki "4.Sezon" / "Sezon 4" ifadesinden sezon numarasi. */
function extractSeason(title) {
  var m = new RegExp('([0-9]{1,2})[.][ ]*[Ss]ezon', '').exec(String(title || ''));
  if (m) return parseInt(m[1], 10);
  var m2 = new RegExp('[Ss]ezon[ ]+([0-9]{1,2})', '').exec(String(title || ''));
  return m2 ? parseInt(m2[1], 10) : null;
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
      else if (itNorm.indexOf(nb) === 0 && nb.length >= 6) cand = 75;
      else if (nb.indexOf(itNorm) === 0 && itNorm.length >= 6) cand = 75;
      else cand = sim * 0.85;
      if (cand > nameScore) nameScore = cand;
    }
    var score = nameScore;
    if (yearKnown) score += (itYear === year) ? 15 : 8;
    if (wantType === 'movie' && it.season == null) score += 5;
    if (wantType !== 'movie') {
      if (it.season != null && toInt(wantSeason) != null) {
        if (it.season === toInt(wantSeason)) score += 12;
        else score -= 40;
      } else if (it.season == null && toInt(wantSeason) != null) {
        score += 2;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 60 ? best : null;
}

// ==========================================================================================
// 2) Ag katmani (throttle + yeniden deneme + Cloudflare teshisi)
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

/** Analiz aracinin 403 cozumunden: gercek tarayici header seti. */
function baseHeaders(referer, accept, isDocument) {
  var h = {
    'User-Agent': USER_AGENT,
    'Accept': accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache',
    'Sec-Fetch-Dest': isDocument ? 'document' : 'empty',
    'Sec-Fetch-Mode': isDocument ? 'navigate' : 'cors',
    'Sec-Fetch-Site': isDocument ? 'same-origin' : 'none',
    'Referer': referer || HOST + '/',
  };
  return h;
}

function httpGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    return fetch(url, {
      method: 'GET',
      headers: Object.assign(baseHeaders(opts.referer, opts.accept, opts.isDocument !== false), opts.extraHeaders || {}),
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

/** HTML sayfa ceker; engel/403 durumunda teshisli hata firlatir. */
function getPage(url, options) {
  return httpGet(url, options).then(function (r) {
    if (r.status === 403 || r.status === 429 || r.status === 503) {
      var lower = String(r.body || '').toLowerCase();
      var cf = (lower.indexOf('cloudflare') !== -1 || lower.indexOf('attention required') !== -1 || lower.indexOf('cf-challenge') !== -1);
      throw new Error('Sayfa ' + r.status + (cf ? ' (Cloudflare engeli — bu IP/cihazdan erisim reddedildi)' : ' (erisim engeli)') + ': ' + url);
    }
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
// 3) TMDB kimlik cozumleme
// ==========================================================================================

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&append_to_response=external_ids';
  return httpGet(url, { accept: 'application/json', isDocument: false }).then(function (r) {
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
  return httpGet(url, { accept: 'application/json', isDocument: false }).then(function (r) {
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

// ==========================================================================================
// 4) Arama: paralel desen denemesi + genel kart cozumleme
// ==========================================================================================

/** Arama desenleri — analiz aracindaki /anime/<slug> yapisina gore sirali oncelik. */
var SEARCH_PATHS = [
  function (q) { return HOST + '/?s=' + q; },
  function (q) { return HOST + '/arama?q=' + q; },
  function (q) { return HOST + '/search?q=' + q; },
  function (q) { return HOST + '/anime?search=' + q; },
];

/**
 * Liste/arama sayfasindaki genel kartlar: icerik sayfasi gorunumlu <a> etiketleri.
 * (analiz aracindaki extractCards mantiginin ES5 portu)
 */
function parseGenericCards(html) {
  var out = [];
  var seen = {};
  var re = new RegExp('<a[^>]+href[=]' + Q + '(' + NQ + '+)' + Q + '[^>]*>([^]*?)</a>', 'gi');
  var contentRe = new RegExp('/(anime|dizi|film|movie|series|watch|izle)', 'i');
  var m;
  while ((m = re.exec(String(html || ''))) !== null) {
    var href = decodeEntities(m[1]);
    var inner = m[2];
    if (!contentRe.test(href)) continue;
    if (href.indexOf('/anime/') === -1 && href.indexOf(HOST) === -1) continue;
    var url = absolutize(href, HOST);
    url = stripTrailingSlash(url);
    if (url.indexOf(HOST) !== 0) continue;
    if (seen[url]) continue;

    var title = null;
    var headRe = new RegExp('<(h[2-4]|span|div)[^>]*>([^]*?)</', 'i');
    var headM = headRe.exec(inner);
    if (headM) title = clean(headM[2]);
    if (!title || title.length < 3) {
      var imgTag = new RegExp('<img[^>]*>', 'i').exec(inner);
      if (imgTag) title = clean(attr(imgTag[0], 'alt') || attr(imgTag[0], 'title'));
    }
    if (!title || title.length < 3) title = clean(inner);
    if (!title || title.length < 3) continue;

    var year = pickYear(stripTags(inner));
    var poster = null;
    var imgM = new RegExp('<img[^>]*>', 'i').exec(inner);
    if (imgM) poster = absolutize(attr(imgM[0], 'data-src') || attr(imgM[0], 'src'), HOST);

    seen[url] = true;
    out.push({
      url: url,
      slug: url.substring(url.lastIndexOf('/') + 1),
      title: title,
      year: year,
      season: extractSeason(title),
      poster: poster,
    });
    if (out.length >= 60) break;
  }
  return out;
}

/** Site aramasi: tum desenler paralel; en cok kart donen desen kazanir. */
function siteSearch(query) {
  var q = encodeURIComponent(String(query || '').trim());
  var tasks = SEARCH_PATHS.map(function (fn) {
    return getPage(fn(q), { referer: HOST + '/' }).then(function (html) {
      return parseGenericCards(html);
    }).catch(function () {
      return [];
    });
  });
  return Promise.all(tasks).then(function (results) {
    var best = [];
    for (var i = 0; i < results.length; i++) {
      if ((results[i] || []).length > best.length) best = results[i];
    }
    return best;
  });
}

/** TMDB/IMDB kimligini Anizium arama sonucuna cevirir. */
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

    // Paralel arama: tum aday adlar ayni anda sorgulanir.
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
      if (!match) throw new Error('Anizium uzerinde bulunamadi: ' + names.join(' / '));
      cacheSet(_matchCache, matchKey, match);
      return match;
    });
  });
}

// ==========================================================================================
// 5) Bolum yapisini cozumleme (__NEXT_DATA__ / JSON-LD / linkler)
// ==========================================================================================

/** script icerisindeki JSON blogunu cikarir. */
function extractScriptJson(html, idName) {
  var re = new RegExp('<script[^>]+id[=]' + Q + idName + Q + '[^>]*>([^]*?)</script>', 'i');
  var m = re.exec(String(html || ''));
  if (!m) return null;
  try { return JSON.parse(m[1].trim()); } catch (e) { return null; }
}

/** window.__DATA__ / window.__STATE__ benzeri satir ici JSON'u kabuk gezerek cikarir. */
function extractInlineJson(html, varName) {
  var idx = html.indexOf(varName);
  if (idx === -1) return null;
  var brace = html.indexOf('{', idx);
  if (brace === -1) return null;
  var depth = 0, inStr = false, esc = false, strChar = '';
  for (var i = brace; i < html.length; i++) {
    var ch = html.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (ch === BS) esc = true;
      else if (ch === strChar) inStr = false;
    } else {
      if (ch === DQ || ch === APOS) { inStr = true; strChar = ch; }
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(html.substring(brace, i + 1)); } catch (e) { return null; }
        }
      }
    }
  }
  return null;
}

function isArrayLike(v) {
  return Object.prototype.toString.call(v) === '[object Array]';
}

function pushEpisode(out, season, episode, url, title) {
  var e = toInt(episode);
  if (e == null && !url) return;
  var s = toInt(season);
  var u = url ? absolutize(url, HOST) : null;
  if (u && u.indexOf('://') === -1) u = HOST + '/' + String(url).replace(/^[/]+/, '');
  out.push({ season: s, episode: e, url: stripTrailingSlash(u), title: title ? clean(title) : null });
}

/** JSON agacinda seasons/episodes yapilarini gezerek bolum listesi cikarir. */
function walkEpisodes(node, depth, out) {
  if (!node || depth > 8) return;
  var t = typeof node;
  if (t === 'string' || t === 'number' || t === 'boolean') return;
  if (isArrayLike(node)) {
    for (var i = 0; i < node.length; i++) walkEpisodes(node[i], depth + 1, out);
    return;
  }
  if (t !== 'object') return;

  var seasonNo = node.seasonNumber != null ? node.seasonNumber : (node.season != null ? node.season : node.sezon);

  if (isArrayLike(node.seasons)) {
    for (var s = 0; s < node.seasons.length; s++) {
      var sn = node.seasons[s];
      if (!sn || typeof sn !== 'object') continue;
      var sNo = sn.seasonNumber != null ? sn.seasonNumber : (sn.season != null ? sn.season : sn.sezon);
      if (isArrayLike(sn.episodes)) {
        for (var e = 0; e < sn.episodes.length; e++) {
          var ep = sn.episodes[e];
          if (!ep || typeof ep !== 'object') continue;
          pushEpisode(out, sNo, ep.episodeNumber != null ? ep.episodeNumber : ep.episode, ep.url || ep.slug, ep.name || ep.title);
        }
      }
    }
  }
  if (isArrayLike(node.episodes) && node.seasons == null) {
    for (var k = 0; k < node.episodes.length; k++) {
      var ep2 = node.episodes[k];
      if (!ep2 || typeof ep2 !== 'object') continue;
      pushEpisode(out, seasonNo, ep2.episodeNumber != null ? ep2.episodeNumber : ep2.episode, ep2.url || ep2.slug, ep2.name || ep2.title);
    }
  }
  if (node.episodeNumber != null && (node.name || node.title)) {
    pushEpisode(out, seasonNo, node.episodeNumber, node.url || node.slug, node.name || node.title);
  }

  for (var key in node) {
    if (key === 'seasons' || key === 'episodes') continue;
    if (!node.hasOwnProperty || node.hasOwnProperty(key)) walkEpisodes(node[key], depth + 1, out);
  }
}

/** HTML icerisindeki 'bolum' iceren linklerden bolum listesi cikarir. */
function episodesFromHtmlLinks(html) {
  var out = [];
  var seen = {};
  var re = new RegExp('<a[^>]+href[=]' + Q + '(' + NQ + '*bolum' + NQ + '*)' + Q + '[^>]*>([^]*?)</a>', 'gi');
  var m;
  while ((m = re.exec(String(html || ''))) !== null) {
    var href = decodeEntities(m[1]);
    var text = stripTags(m[2]);
    if (href.indexOf(HOST) === -1 && href.charAt(0) !== '/') continue;
    var num = null;
    var n1 = new RegExp('bolum[-]([0-9]{1,3})', 'i').exec(href);
    var n2 = new RegExp('[-]bolum[-]([0-9]{1,3})', 'i').exec(href);
    var n3 = new RegExp('([0-9]{1,3})[.][ ]*[Bb]olum', '').exec(text);
    var n4 = new RegExp('[Bb]olum[ ]+([0-9]{1,3})', '').exec(text);
    num = n2 ? n2[1] : (n1 ? n1[1] : (n3 ? n3[1] : (n4 ? n4[1] : null)));
    var u = absolutize(href, HOST);
    if (seen[u]) continue;
    seen[u] = true;
    pushEpisode(out, null, num, u, text);
    if (out.length >= 200) break;
  }
  return out;
}

/** Icerik sayfasindan tum bolum kaynaklarini toplar. */
function collectEpisodes(html) {
  var out = [];
  var nextData = extractScriptJson(html, '__NEXT_DATA__');
  if (nextData) walkEpisodes(nextData, 0, out);
  var inlineData = extractInlineJson(html, 'window.__DATA__') || extractInlineJson(html, 'window.__STATE__');
  if (inlineData) walkEpisodes(inlineData, 0, out);
  if (!out.length) {
    out = out.concat(episodesFromHtmlLinks(html));
  }
  // ayni url'leri tekillestir
  var seen = {};
  var uniq = [];
  for (var i = 0; i < out.length; i++) {
    var it = out[i];
    if (!it.url || seen[it.url]) continue;
    seen[it.url] = true;
    uniq.push(it);
  }
  return uniq;
}

/** Istenen sezon/bolum icin adres bulur; bulamazsa adres tahmini dener. */
function pickEpisodeUrl(episodes, season, episode, slug) {
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;
  var exact = null, epOnly = null;
  for (var i = 0; i < episodes.length; i++) {
    var it = episodes[i];
    if (it.episode === e && it.season == null && epOnly == null) epOnly = it.url;
    if (it.episode === e && it.season === s && exact == null) exact = it.url;
  }
  if (exact) return exact;
  if (epOnly) return epOnly;
  if (slug) {
    return HOST + '/anime/' + slug + '-bolum-' + e;
  }
  return null;
}

// ==========================================================================================
// 6) Akis cikarma: dogrudan medya + video/source + iframe embed
// ==========================================================================================

/** Metin icindeki .m3u8 / .mp4 adreslerini tarar (JSON escape normalize edilir). */
function scanMediaUrls(text) {
  var norm = unescapeSlashes(text);
  var out = [];
  var seen = {};
  var kinds = ['m3u8', 'mp4'];
  for (var k = 0; k < kinds.length; k++) {
    var re = new RegExp('https?[:]' + URLSTOP + '+[.]' + kinds[k] + URLSTOP + '*', 'gi');
    var m;
    while ((m = re.exec(norm)) !== null) {
      var u = m[0];
      if (seen[u]) continue;
      seen[u] = true;
      out.push({ url: u, kind: kinds[k] });
    }
  }
  return out;
}

/** Metin icindeki .vtt / .srt altyazi adreslerini tarar. */
function scanSubtitleUrls(text, baseUrl) {
  var norm = unescapeSlashes(text);
  var out = [];
  var seen = {};
  var re = new RegExp('https?[:]' + URLSTOP + '+[.](vtt|srt)', 'gi');
  var m;
  while ((m = re.exec(norm)) !== null) {
    var u = m[0];
    if (seen[u]) continue;
    seen[u] = true;
    var lang = u.indexOf('en') !== -1 ? 'en' : 'tr';
    var label = (u.indexOf('turk') !== -1 || u.indexOf('-tr') !== -1) ? 'Turkce' : 'Altyazi';
    out.push({ url: u, lang: lang, label: label });
  }
  return out;
}

/** <video> / <source> etiketlerindeki src adresleri. */
function parseVideoSources(html, baseUrl) {
  var out = [];
  var seen = {};
  var re = new RegExp('<(?:video|source)[^>]+src[=]' + Q + '(' + NQ + '+)' + Q, 'gi');
  var m;
  while ((m = re.exec(String(html || ''))) !== null) {
    var u = absolutize(decodeEntities(m[1]), baseUrl || HOST);
    if (!u || seen[u]) continue;
    if (u.indexOf('.m3u8') === -1 && u.indexOf('.mp4') === -1) continue;
    seen[u] = true;
    out.push({ url: u, kind: u.indexOf('.mp4') !== -1 ? 'mp4' : 'm3u8' });
  }
  return out;
}

var SOCIAL_EMBEDS = ['facebook.', 'instagram.', 'twitter.', 'x.com', 'disqus.', 'youtube.com', 'youtu.be', 'telegram.', 't.me'];

/** Sayfadaki iframe embed adreslerini toplar (sosyal paylasimlari eler). */
function parseIframeEmbeds(html, baseUrl) {
  var out = [];
  var seen = {};
  var re = new RegExp('<iframe[^>]+src[=]' + Q + '(' + NQ + '+)' + Q, 'gi');
  var m;
  while ((m = re.exec(String(html || ''))) !== null) {
    var u = absolutize(decodeEntities(m[1]), baseUrl || HOST);
    if (!u || seen[u]) continue;
    seen[u] = true;
    var lower = u.toLowerCase();
    var social = false;
    for (var i = 0; i < SOCIAL_EMBEDS.length; i++) {
      if (lower.indexOf(SOCIAL_EMBEDS[i]) !== -1) { social = true; break; }
    }
    if (social) continue;
    out.push(u);
    if (out.length >= 2) break;
  }
  return out;
}

/** Embed sayfasini ceker ve icindeki medya/altyazi adreslerini tarar. */
function resolveEmbedStreams(embedUrl, pageReferer, logPrefix) {
  return httpGet(embedUrl, {
    referer: pageReferer || HOST + '/',
    accept: 'text/html,application/xhtml+xml,*/*',
  }).then(function (r) {
    if (r.status !== 200) {
      console.log(logPrefix + ' embed ' + r.status + ': ' + embedUrl);
      return { media: [], subs: [] };
    }
    var media = scanMediaUrls(r.body);
    var subs = scanSubtitleUrls(r.body, embedUrl);
    if (media.length) console.log(logPrefix + ' embed medya: ' + media.length + ' adres');
    return { media: media, subs: subs };
  }).catch(function () {
    return { media: [], subs: [] };
  });
}

/** URL'den kalite tahmini (yukseklik ipuclari). */
function guessQuality(url, kind) {
  var u = String(url || '').toLowerCase();
  if (u.indexOf('2160') !== -1 || u.indexOf('4k') !== -1) return '2160p';
  if (u.indexOf('1080') !== -1) return '1080p';
  if (u.indexOf('720') !== -1) return '720p';
  if (u.indexOf('480') !== -1) return '480p';
  return kind === 'mp4' ? 'MP4' : 'auto';
}

function makeStream(nameSuffix, url, quality, subtitles, title) {
  return {
    name: '⌜ Anizium ⌟ | ' + nameSuffix,
    title: title || '',
    url: url,
    quality: quality || 'auto',
    size: 'Unknown',
    headers: {
      'User-Agent': USER_AGENT,
      'Referer': originOf(url) ? originOf(url) + '/' : HOST + '/',
    },
    subtitles: subtitles || [],
  };
}

/** Sayfa + embed katmanlarindan akis listesi kurar. */
function extractStreamsFromPage(pageUrl, html, mediaTitle, logPrefix) {
  var direct = scanMediaUrls(html);
  var vids = parseVideoSources(html, pageUrl);
  var subs = scanSubtitleUrls(html, pageUrl);
  var embeds = parseIframeEmbeds(html, pageUrl);

  var embedTask = embeds.length
    ? Promise.all(embeds.map(function (u) { return resolveEmbedStreams(u, HOST + '/', logPrefix); }))
    : Promise.resolve([]);

  return embedTask.then(function (embedResults) {
    var media = [];
    var seen = {};
    function addAll(list) {
      for (var i = 0; i < (list || []).length; i++) {
        var it = list[i];
        if (!it || !it.url || seen[it.url]) continue;
        seen[it.url] = true;
        media.push(it);
      }
    }
    addAll(direct);
    addAll(vids);
    for (var r = 0; r < embedResults.length; r++) {
      addAll(embedResults[r].media);
      for (var s = 0; s < (embedResults[r].subs || []).length; s++) {
        var st = embedResults[r].subs[s];
        var dup = false;
        for (var q = 0; q < subs.length; q++) { if (subs[q].url === st.url) { dup = true; break; } }
        if (!dup) subs.push(st);
      }
    }
    if (!media.length) return [];

    console.log(logPrefix + ' medya adresleri: ' + media.length + ' (embed: ' + embeds.length + ')');
    var streams = [];
    // m3u8 once, sonra mp4
    for (var a = 0; a < media.length && streams.length < 6; a++) {
      var m1 = media[a];
      if (m1.kind !== 'm3u8') continue;
      streams.push(makeStream('HLS | ' + guessQuality(m1.url, 'm3u8'), m1.url, guessQuality(m1.url, 'm3u8'), subs, mediaTitle));
    }
    for (var b = 0; b < media.length && streams.length < 8; b++) {
      var m2 = media[b];
      if (m2.kind !== 'mp4') continue;
      streams.push(makeStream('MP4 | ' + guessQuality(m2.url, 'mp4'), m2.url, guessQuality(m2.url, 'mp4'), subs, mediaTitle));
    }
    return streams;
  });
}

// ==========================================================================================
// 7) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

/** Film: icerik sayfasindan dogrudan akis cikarma. */
function getMovieStreams(item, mediaTitle, logPrefix) {
  return getPage(item.url, { referer: HOST + '/' }).then(function (html) {
    return extractStreamsFromPage(item.url, html, mediaTitle, logPrefix).then(function (streams) {
      if (!streams.length) throw new Error('icerik sayfasinda akis bulunamadi: ' + item.url);
      return streams;
    });
  });
}

/** Bolum: bolum sayfasini bul -> ayni cikarma zinciri. */
function getEpisodeStreams(item, season, episode, mediaTitle, logPrefix) {
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;
  return getPage(item.url, { referer: HOST + '/' }).then(function (html) {
    var episodes = collectEpisodes(html);
    console.log(logPrefix + ' bolum listesi: ' + episodes.length + ' kayit (istenen S' + s + 'E' + e + ')');
    var targetUrl = pickEpisodeUrl(episodes, s, e, item.slug);
    if (!targetUrl) throw new Error('bolum adresi bulunamadi: S' + s + 'E' + e + ' (' + item.url + ')');
    console.log(logPrefix + ' bolum adresi: ' + targetUrl);
    return getPage(targetUrl, { referer: item.url }).then(function (html2) {
      return extractStreamsFromPage(targetUrl, html2, mediaTitle, logPrefix).then(function (streams) {
        if (!streams.length) throw new Error('bolum sayfasinda akis bulunamadi: ' + targetUrl);
        return streams;
      });
    });
  });
}

/**
 * getStreams ana girisi.
 * 1) TMDB/IMDB -> Anizium eslesmesi (paralel arama; ad + yil + sezon kapisi)
 * 2) film : /anime/<slug> sayfasindan dogrudan akis
 *    dizi  : bolum sayfasini bul (veri yapisindan / linklerden / adres tahmini)
 */
function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[Anizium][rid:' + rid + ']';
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
      return getMovieStreams(item, item.title || '', logPrefix);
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
    _parseGenericCards: parseGenericCards,
    _collectEpisodes: collectEpisodes,
    _scanMediaUrls: scanMediaUrls,
    _pickBestMatch: pickBestMatch,
  };
}

// ==========================================================================================
// Filmmodu Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: filmmodu-scraper.js (tek dosya Node scraper) Nuvio saglayici bicimine
// cevirilmistir (ES5 + Promise zinciri, Hermes uyumlu).
//
// Site  : filmmodu.cafe (Laravel Blade + Alpine.js + Tailwind)
// Tur   : Film, dizi, anime (Turkce)
//
// URL YAPISI
//   Film    : /film/<slug>            izleme: /film/<slug>/izle
//   Dizi    : /dizi/<slug>            bolum : /dizi/<slug>/sezon-N/bolum-M
//   Anime   : /anime/<slug>           bolum : /anime/<slug>/sezon-N/bolum-M
//   Arama   : /ara?q=<terim>          oneri : /ara/oneri?q=<terim> (JSON)
//
// VIDEO ZINCIRI
//   1. Izleme sayfasinda player kabugu: data-pv="<slug>" ve provider script'i
//      (<provider>/assets/js/core.js) — provider origin buradan turetilir.
//      Film sayfalari play2.pilavyerplay.top, dizi/anime sayfalari
//      pilavyerplay.top kullanir; bulunamazsa ture gore secilir.
//   2. GET <provider>/assets/js/s.php?s=<slug>  (Referer = sayfa origini —
//      origin kilidi; baska referer ile window.__PLAYER__ donmez)
//      -> window.__PLAYER__ = { title, stream, subs:[{sid,lang,label,src}] }
//   3. cfg.stream = HLS master m3u8 (provider/api/stream.php?v=..&token=..)
//      Token IP'ye baglidir; manifest ve segment istekleri ayni sayfa origini
//      referer'i ile gonderilir. Master'daki varyantlar (RESOLUTION) ayri
//      yedek akis girdileri olarak sunulur.
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv" | "anime"
//
// NOTLAR
//   - Eslesme korumasi: TMDB/Cinemeta adlari + yil kapisi (fark > 1 elenir),
//     birebir ad eslesmesi ve dice benzerligi; yanlis dizi/film oynatma onlenir.
//   - Tum regex desenleri new RegExp('...') string biciminde; nokta [.], rakam
//     [0-9], bosluk WSCLASS ile yazilir (kaynakta gereksiz backslash yoktur).
//   - async/await YOK, Set/spread/matchAll YOK — tamami ES5 Promise zinciri.
// ==========================================================================================
'use strict';

// Hostler: ilk 200 donen origin aktif host secilir (getStreams basinda bir kez)
var HOSTS = [
  'https://filmmodu.cafe',
];

// Provider (Pilavyer) hostleri: film -> play2, dizi/anime -> kok domain.
// Sayfadan core.js turetilemezse ture gore secilir; s.php calismazsa digeri denenir.
var MOVIE_PROVIDER = 'https://play2.pilavyerplay.top';
var SERIES_PROVIDER = 'https://pilavyerplay.top';

var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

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

var _hostPromise = null;   // aktif host cozum promise'i (cache)
var _pageOrigin = null;    // son sayfanin origin'i (provider referer kilidi)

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

/** Metin icerisindeki (19|20)xx biciminde yili dondurur. */
function findYearIn(text) {
  var m = clean(text).match(new RegExp('(?:19|20)[0-9]{2}'));
  return m ? parseInt(m[0], 10) : null;
}

// ==========================================================================================
// 1) Ag katmani (throttle + yeniden deneme)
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
    'Accept': accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    'Referer': referer || 'https://filmmodu.cafe/',
  };
}

function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    return fetch(url, {
      method: opts.method || 'GET',
      headers: Object.assign(baseHeaders(opts.referer, opts.accept), opts.extraHeaders || {}),
      body: opts.body,
    }).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body, finalUrl: res.url || url };
      });
    });
  }).catch(function (err) {
    if (n < 2) {
      return sleep(600 * (n + 1)).then(function () { return siteGet(url, opts, n + 1); });
    }
    throw err;
  });
}

/** HTML sayfa ceker; 200 degilse hata firlatir. Sayfa originini hatirlar. */
function getPage(url, options) {
  return siteGet(url, options).then(function (r) {
    if (r.status !== 200) throw new Error('Sayfa ' + r.status + ': ' + url);
    _pageOrigin = originOf(r.finalUrl) || _pageOrigin;
    return r.body;
  });
}

/** Aktif site origin'ini sec (ilk 200 donen host; oturumda bir kez). */
function resolveHost() {
  if (_hostPromise) return _hostPromise;
  _hostPromise = tryHost(0).catch(function (e) {
    _hostPromise = null; // sonraki cagrida tekrar denensin
    throw e;
  });
  return _hostPromise;
}

function tryHost(i) {
  if (i >= HOSTS.length) {
    return Promise.reject(new Error('Hicbir filmmodu hostu erisilebilir degil: ' + HOSTS.join(', ')));
  }
  return siteGet(HOSTS[i] + '/', { referer: HOSTS[i] + '/' }).then(function (r) {
    if (r.status !== 200) return tryHost(i + 1);
    _pageOrigin = HOSTS[i];
    console.log('[Filmmodu] aktif host: ' + HOSTS[i]);
    return HOSTS[i];
  });
}

// ==========================================================================================
// 2) HTML cozumleme: arama kartlari + player kabugu + bolum linkleri
// ==========================================================================================

/** Liste/arama sayfasindaki kartlar (film/dizi/anime). */
function parseCards(html) {
  var out = [];
  var seen = {};
  var re = new RegExp('<a[ ]+href[=]' + Q + '(https?[:][/][/]' + NQ + '+[/](?:film|dizi|anime)/[a-z0-9-]+)' + Q + '[^>]*>([^]*?)</a>', 'gi');
  var m;
  while ((m = re.exec(html)) !== null) {
    var url = m[1];
    if (seen[url]) continue;
    seen[url] = true;
    var inner = m[2];
    if (inner.indexOf('<img') === -1 && inner.indexOf('<h3') === -1) continue;
    var type = url.indexOf('/film/') !== -1 ? 'movie'
      : url.indexOf('/dizi/') !== -1 ? 'tv' : 'anime';
    var slug = url.substring(url.lastIndexOf('/') + 1);
    var imgTag = (new RegExp('<img[^>]*>', 'i')).exec(inner);
    var img = imgTag ? imgTag[0] : null;
    var h3 = (new RegExp('<h3[^>]*>([^]*?)</h3>', 'i')).exec(inner);
    var ratingRaw = (new RegExp('badge-rating[^>]*>([^]*?)</span>', 'i')).exec(inner);
    var yearM = (new RegExp('<p[^>]*text-content-muted[^>]*>([^]*?)</p>', 'i')).exec(inner);
    out.push({
      type: type,
      slug: slug,
      url: url,
      title: h3 ? clean(h3[1]) : (img ? attr(img, 'alt') || '' : ''),
      year: yearM ? findYearIn(yearM[1]) : null,
      rating: ratingRaw ? parseFloat(clean(ratingRaw[1]).replace(',', '.')) || null : null,
      poster: img ? absolutize(attr(img, 'src') || attr(img, 'data-src'), url) : null,
    });
  }
  return out;
}

/** Oneri JSON (/ara/oneri?q=) girdilerini kart bicimine cevirir. */
function normalizeSuggestItems(data) {
  var out = [];
  if (!data || typeof data !== 'object') return out;
  var groups = [data.movies, data.series];
  for (var g = 0; g < groups.length; g++) {
    var arr = groups[g];
    if (!arr || typeof arr.length !== 'number') continue;
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i];
      if (!it || !it.url || !it.title) continue;
      var url = String(it.url);
      if (url.indexOf('/film/') === -1 && url.indexOf('/dizi/') === -1 && url.indexOf('/anime/') === -1) continue;
      if (url.indexOf('/izle') !== -1) continue;
      var type = url.indexOf('/film/') !== -1 ? 'movie'
        : url.indexOf('/dizi/') !== -1 ? 'tv' : 'anime';
      out.push({
        type: type,
        slug: url.substring(url.lastIndexOf('/') + 1),
        url: url,
        title: clean(it.title),
        year: it.meta ? findYearIn(it.meta) : null,
        rating: null,
        poster: it.poster ? absolutize(it.poster, url) : null,
      });
    }
  }
  return out;
}

/** Dizi/anime sayfasindaki bolum linkleri (sezon-N/bolum-M). */
function parseEpisodeLinks(html) {
  var out = [];
  var seen = {};
  var re = new RegExp('href[=]' + Q + '(https?[:][/][/](' + NQ + '+)/(?:dizi|anime)/[a-z0-9-]+/sezon-([0-9]+)/bolum-([0-9]+))' + Q, 'gi');
  var m;
  while ((m = re.exec(html)) !== null) {
    if (seen[m[1]]) continue;
    seen[m[1]] = true;
    out.push({ url: m[1], season: parseInt(m[3], 10), episode: parseInt(m[4], 10) });
  }
  return out;
}

/** Izleme sayfasindaki player kabugunu cozer. */
function parsePlayerShell(html) {
  var pv = (new RegExp('data-pv[=]' + Q + '(' + NQ + '+)' + Q, 'i')).exec(html);
  var duration = (new RegExp('data-duration[=]' + Q + '([0-9]+)' + Q, 'i')).exec(html);

  var provider = null;
  var scriptRe = new RegExp('<script[^>]*src[=]' + Q + '(' + NQ + '+)' + Q, 'gi');
  var sm;
  while ((sm = scriptRe.exec(html)) !== null) {
    if (sm[1].indexOf('/assets/js/core.js') !== -1 || sm[1].indexOf('/e/c.js') !== -1) {
      provider = originOf(sm[1]);
      break;
    }
  }

  return {
    slug: pv ? pv[1] : null,
    duration: duration ? parseInt(duration[1], 10) : null,
    provider: provider, // bulunamazsa cagri tarafindan ture gore secilir
  };
}

/** window.__PLAYER__ = {...}; satirindan dengeli parantez taramasiyla JSON cikarir. */
function extractPlayerConfig(text) {
  var idx = text.indexOf('window.__PLAYER__');
  if (idx === -1) return null;
  var start = text.indexOf('{', idx);
  if (start === -1) return null;
  var depth = 0, inStr = false, esc = false;
  for (var i = start; i < text.length; i++) {
    var c = text.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === BS) esc = true;
      else if (c === DQ) inStr = false;
    } else {
      if (c === DQ) inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(text.substring(start, i + 1)); } catch (e) { return null; }
        }
      }
    }
  }
  return null;
}

// ==========================================================================================
// 3) HLS master playlist cozumleme
// ==========================================================================================

/** #EXT-X-STREAM-INF / #EXT-X-MEDIA satirlarini KEY=VALUE ciftlerine boler. */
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
  var result = { isMaster: false, variants: [], subtitles: [], audio: [] };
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
      var track = {
        type: a.TYPE,
        groupId: a['GROUP-ID'],
        name: a.NAME || null,
        lang: a.LANGUAGE || 'tr',
        label: a.NAME || a.LANGUAGE || 'Altyazi',
        url: a.URI ? absolutize(a.URI, url) : null,
      };
      if (track.type === 'SUBTITLES' || track.type === 'CLOSED-CAPTIONS') result.subtitles.push(track);
      else if (track.type === 'AUDIO') result.audio.push(track);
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
  // en yuksek cozunurluge gore sirala
  result.variants.sort(function (x, y) { return (y.height || 0) - (x.height || 0); });
  return result;
}

// ==========================================================================================
// 4) Eslesme yardimcilari (TMDB/Cinemeta -> site arama karti)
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
      else if (nb.length >= 6 && itNorm.indexOf(nb) !== -1) cand = 75; // ad, site adinin icinde geciyor (yil kapisi zaten uygulandi)
      else cand = sim * 0.85;
      if (cand > nameScore) nameScore = cand;
    }
    var score = nameScore;
    if (yearKnown) score += (itYear === year) ? 15 : 8;
    // tip uyumu (movie/tv; anime tv sayilir)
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
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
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
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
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
        year: meta.releaseInfo ? parseInt(String(meta.releaseInfo).substring(0, 4), 10) || null : null,
        imdbId: id,
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

/** Site aramasi: once /ara?q= sayfasi; kart yoksa /ara/oneri JSON yedegi. */
function siteSearch(query) {
  var host = null;
  return resolveHost().then(function (h) {
    host = h;
    return getPage(host + '/ara?q=' + encodeURIComponent(String(query || '').trim()), { referer: host + '/' });
  }).then(function (html) {
    var cards = parseCards(html);
    if (cards.length) return cards;
    // yedek: oneri JSON ucu noktasi
    return siteGet(host + '/ara/oneri?q=' + encodeURIComponent(String(query || '').trim()), {
      referer: host + '/',
      accept: 'application/json',
    }).then(function (r) {
      if (r.status !== 200) return [];
      try { return normalizeSuggestItems(JSON.parse(r.body)); } catch (e) { return []; }
    }).catch(function () { return []; });
  }).catch(function () {
    return [];
  });
}

/** TMDB/IMDB kimligini Filmmodu arama sonucuna cevirir. */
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
        throw new Error('Filmmodu uzerinde bulunamadi: ' + names.join(' / '));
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
// 5) Player cozumleme: data-pv slug -> s.php -> __PLAYER__ -> HLS master
// ==========================================================================================

/**
 * data-pv slug'ini gercek HLS kaynagina cevirir.
 * Provider istekleri origin kilitlidir: Referer IZLEME SAYFASININ origini
 * olmalidir (host alias'iyla degil); token ayrica IP'ye baglidir.
 */
function resolvePlayer(slug, provider, referer, logPrefix) {
  var sUrl = provider + '/assets/js/s.php?s=' + encodeURIComponent(slug);
  return siteGet(sUrl, {
    referer: referer,
    accept: 'text/html,application/xhtml+xml,*/*',
    timeoutHint: 25000,
  }).then(function (r) {
    if (r.status !== 200) throw new Error('provider s.php HTTP ' + r.status);
    var cfg = extractPlayerConfig(r.body);
    if (!cfg) {
      var title = clean((new RegExp('<title[^>]*>([^]*?)</title>', 'i')).exec(r.body || ''));
      throw new Error('provider player JSON yok (muhtemelen origin kilidi): ' + title);
    }
    var out = {
      provider: provider,
      slug: slug,
      referer: referer,
      title: cfg.title || null,
      streamUrl: cfg.stream ? absolutize(cfg.stream, sUrl) : null,
      subs: [],
      master: null,
      variants: [],
      subtitles: [],
    };
    // sayfa ici altyazilar (sub.php?sid=..&token=..)
    if (cfg.subs && typeof cfg.subs.length === 'number') {
      for (var i = 0; i < cfg.subs.length; i++) {
        var s = cfg.subs[i];
        if (!s || !s.src) continue;
        out.subs.push({
          url: absolutize(s.src, provider + '/'),
          lang: s.lang || 'tr',
          label: s.label || 'Altyazi',
          isDefault: !!s.isDefault,
        });
      }
    }
    if (!out.streamUrl) {
      out.error = '__PLAYER__ icerisinde stream yok';
      return out;
    }
    // HLS master playlist (Referer = izleme sayfasi origini)
    return siteGet(out.streamUrl, {
      referer: referer,
      accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
    }).then(function (mr) {
      if (mr.status === 200 && mr.body.indexOf('#EXTM3U') === 0) {
        var pl = parseMasterPlaylist(out.streamUrl, mr.body);
        out.master = out.streamUrl;
        out.variants = pl.variants;
        out.subtitles = pl.subtitles;
        out.isMaster = pl.isMaster;
      } else {
        out.error = 'Master HTTP ' + mr.status + (mr.body && mr.body.indexOf('#EXTM3U') !== 0 ? ' (m3u8 degil)' : '');
      }
      return out;
    });
  }).catch(function (err) {
    console.log(logPrefix + ' player cozumleme hatasi (' + slug + '): ' + (err && err.message ? err.message : err));
    return { provider: provider, slug: slug, referer: referer, streamUrl: null, subs: [], variants: [], subtitles: [], error: err && err.message ? err.message : String(err) };
  });
}

/**
 * Provider host adaylarini sirayla dener (s.php bazi hostlerde 404 verir):
 * 1) sayfadan turetilen host, 2) film hostu (play2), 3) dizi/anime hostu (kok).
 * Master cozulen ilk aday dondurulur.
 */
function resolvePlayerWithHosts(slug, primaryProvider, referer, logPrefix) {
  var hosts = [];
  function pushHost(h) {
    if (h && hosts.indexOf(h) === -1) hosts.push(h);
  }
  pushHost(primaryProvider);
  pushHost(MOVIE_PROVIDER);
  pushHost(SERIES_PROVIDER);

  var idx = 0;
  function tryNext() {
    if (idx >= hosts.length) {
      return Promise.reject(new Error('hicbir provider hostu HLS cozmedi: ' + hosts.join(', ')));
    }
    var h = hosts[idx++];
    console.log(logPrefix + ' provider deneniyor: ' + h);
    return resolvePlayer(slug, h, referer, logPrefix).then(function (res) {
      if (res && res.master) return res;
      if (idx < hosts.length) return tryNext();
      return res; // tum adaylar basarisiz: son sonucu (error ile) dondur
    });
  }
  return tryNext();
}

// ==========================================================================================
// 6) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

function makeStream(nameSuffix, url, quality, referer, subtitles, title) {
  return {
    name: '⌜ Filmmodu ⌟ | ' + nameSuffix,
    title: title || '',
    url: url,
    quality: quality || 'auto',
    size: 'Unknown',
    headers: {
      'User-Agent': USER_AGENT,
      'Referer': referer,
    },
    subtitles: subtitles || [],
  };
}

/** Player sonucunu oynaticiya verilecek akis girdilerine cevirir. */
function playerToStreams(res, mediaTitle, logPrefix) {
  if (!res || !res.master) {
    console.log(logPrefix + ' cozulemedi: ' + (res && res.error ? res.error : 'bilinmeyen'));
    return [];
  }
  var referer = res.referer;
  // altyazilar: sayfa ici subs + master EXT-X-MEDIA
  var subs = [];
  for (var i = 0; i < (res.subs || []).length; i++) {
    if (res.subs[i].url) subs.push({ url: res.subs[i].url, lang: res.subs[i].lang || 'tr', label: res.subs[i].label || 'Altyazi' });
  }
  for (var k = 0; k < (res.subtitles || []).length; k++) {
    var st = res.subtitles[k];
    if (st.url) subs.push({ url: st.url, lang: st.lang || 'tr', label: st.label || 'Altyazi' });
  }
  // ayni URL'li altyazilari tekillestir
  var uniq = [];
  var seenSub = {};
  for (var u = 0; u < subs.length; u++) {
    var key = subs[u].url + '|' + subs[u].lang;
    if (seenSub[key]) continue;
    seenSub[key] = true;
    uniq.push(subs[u]);
  }

  var streams = [];
  var topVariant = res.variants.length ? res.variants[0] : null;
  var quality = topVariant && topVariant.height ? topVariant.height + 'p' : 'auto';

  // ana girdi: master playlist (oynatici adaptif secim yapar)
  streams.push(makeStream('HLS | ' + quality, res.master, quality, referer, uniq, mediaTitle));

  // yedek girdiler: her varyant kendi URL'iyle (token ayni, IP bagli)
  for (var v = 0; v < res.variants.length && v < 3; v++) {
    var vr = res.variants[v];
    if (!vr.url || vr.url === res.master) continue;
    streams.push(makeStream('HLS | ' + (vr.height ? vr.height + 'p (varyant)' : 'varyant'), vr.url, vr.height ? vr.height + 'p' : 'auto', referer, uniq, mediaTitle));
  }
  return streams;
}

/** Film: /film/<slug>/izle (yedek: /film/<slug>) -> player -> akislar. */
function getMovieStreams(item, mediaTitle, logPrefix) {
  var watchUrl = String(item.url).replace(/[/]+$/, '') + '/izle';
  var host = null;
  return resolveHost().then(function (h) {
    host = h;
    return getPage(watchUrl, { referer: h + '/' });
  }).then(function (html) {
    var shell = parsePlayerShell(html);
    if (!shell.slug) throw new Error('izle sayfasinda player yok: ' + watchUrl);
    var provider = shell.provider || MOVIE_PROVIDER;
    var referer = _pageOrigin || originOf(watchUrl);
    console.log(logPrefix + ' player { slug: ' + shell.slug + ', provider: ' + provider + ' }');
    return resolvePlayerWithHosts(shell.slug, provider, referer, logPrefix).then(function (res) {
      var streams = playerToStreams(res, mediaTitle, logPrefix);
      if (streams.length) return streams;
      throw new Error(res && res.error ? res.error : 'akis cozulemedi');
    });
  }).catch(function (err) {
    // yedek: detay sayfasinda player olabilir
    console.log(logPrefix + ' izle sayfasi basarisiz (' + (err && err.message ? err.message : err) + '), detay sayfasi deneniyor');
    return getPage(item.url, { referer: host + '/' }).then(function (html2) {
      var shell2 = parsePlayerShell(html2);
      if (!shell2.slug) return [];
      var provider2 = shell2.provider || MOVIE_PROVIDER;
      var referer2 = _pageOrigin || originOf(item.url);
      return resolvePlayerWithHosts(shell2.slug, provider2, referer2, logPrefix).then(function (res2) {
        return playerToStreams(res2, mediaTitle, logPrefix);
      });
    }).catch(function () {
      return [];
    });
  });
}

/** Bolum: /<dizi|anime>/<slug>/sezon-N/bolum-M (yedek: dizi sayfasi bolum linkleri). */
function getEpisodeStreams(item, season, episode, mediaTitle, logPrefix) {
  var isAnime = String(item.url).indexOf('/anime/') !== -1;
  var kind = isAnime ? 'anime' : 'dizi';
  var s = toInt(season) || 1;
  var e = toInt(episode) || 1;
  var base = String(item.url).replace(/[/]+$/, '');
  var epUrl = base + '/sezon-' + s + '/bolum-' + e;

  function resolveEpPage(url) {
    return getPage(url).then(function (html) {
      var shell = parsePlayerShell(html);
      if (!shell.slug) throw new Error('bolum sayfasinda player yok: ' + url);
      var provider = shell.provider || SERIES_PROVIDER;
      var referer = _pageOrigin || originOf(url);
      console.log(logPrefix + ' player { slug: ' + shell.slug + ', provider: ' + provider + ' }');
      return resolvePlayerWithHosts(shell.slug, provider, referer, logPrefix);
    });
  }

  return resolveHost().then(function (host) {
    return resolveEpPage(epUrl).then(function (res) {
      var streams = playerToStreams(res, mediaTitle, logPrefix);
      if (streams.length) return streams;
      throw new Error(res && res.error ? res.error : 'akis cozulemedi');
    }).catch(function (err) {
      // yedek: dizi sayfasindan dogru bolum linkini bul
      console.log(logPrefix + ' bolum URL basarisiz (' + (err && err.message ? err.message : err) + '), dizi sayfasi bolum linkleri deneniyor');
      return getPage(base + '?sezon=' + s + '#bolumler').then(function (html) {
        var links = parseEpisodeLinks(html);
        var target = null;
        for (var i = 0; i < links.length; i++) {
          if (links[i].season === s && links[i].episode === e) { target = links[i].url; break; }
        }
        if (!target) return [];
        console.log(logPrefix + ' yedek bolum URL kullaniliyor: ' + target);
        return resolveEpPage(target).then(function (res2) {
          return playerToStreams(res2, mediaTitle, logPrefix);
        });
      }).catch(function () {
        return [];
      });
    });
  });
}

/**
 * getStreams ana girisi.
 * 1) TMDB/IMDB -> Filmmodu eslesmesi (/ara?q=; ad + yil kapisi)
 * 2) film : /film/<slug>/izle -> data-pv -> s.php -> __PLAYER__ -> HLS master
 *    dizi  : /dizi/<slug>/sezon-N/bolum-M (anime: /anime/...) -> ayni zincir
 */
function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[Filmmodu][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var wantMovie = mediaType === 'movie';

  return resolveItem(id, mediaType).then(function (item) {
    console.log(logPrefix + ' eslesme { title: ' + item.title + ', yil: ' + item.year + ', tip: ' + item.type + ', url: ' + item.url + ' }');
    var mediaTitle = item.title || '';
    var isMovie = wantMovie || item.type === 'movie';

    if (isMovie) {
      return getMovieStreams(item, mediaTitle, logPrefix);
    }
    var label = mediaTitle + ' ' + toInt(season) + 'x' + (toInt(episode) < 10 ? '0' + toInt(episode) : toInt(episode));
    return getEpisodeStreams(item, season, episode, label, logPrefix);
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

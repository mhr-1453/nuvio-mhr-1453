// ==========================================================================================
// DiziBox Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: dizibox.js (tek dosya Node scraper, WP REST API tabanli) Nuvio saglayici
// bicimine cevirilmistir (ES5 + Promise zinciri, Hermes uyumlu).
//
// Site  : dizibox.live (yabanci dizi izleme; WordPress REST API acik)
// Tur   : Dizi (yabanci dizi; movie desteklenmez)
//
// YAPI (WP REST API)
//   Dizi   : /wp-json/wp/v2/categories?search=<ad>   (parent=0 ve link /dizi/ icerir)
//   Sezon  : /wp-json/wp/v2/categories?parent=<diziId>   (ad: "1. Sezon")
//   Bolum  : /wp-json/wp/v2/posts?categories=<sezonId>&orderby=date&order=asc
//            (ad: "<Dizi> N. Sezon M. Bolum", slug: "<dizi>-N-sezon-M-bolum")
//
// VIDEO ZINCIRI
//   1. Bolum post'unun content.rendered'i <!--nextpage--> bloklarina ayrilir;
//      her blokta <!--baslik:<etiket>--> + <iframe> / <video|source> src vardir.
//   2. Dogrudan kaynaklar: post icindeki .m3u8 / .mp4 / .mpd URL'leri.
//   3. haydi.php embed'leri: v parametresi base64 -> dogrudan akis URL'i.
//   4. king.php (DBX Pro) / moly.php / genel iframe embed sayfalari Referer =
//      bolum URL'i ile cekilir; sayfa icindeki m3u8/mp4 kaynaklari cikarilir.
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "tv" (movie -> bos)
//
// NOTLAR
//   - Eslesme korumasi: TMDB tr + orijinal ad, normalize edilmis birebir eslesme,
//     on-ek (prefix, min 6 karakter) ve dice benzerligi (0.85 carpanli, esik 60);
//     yanlis dizi oynatma onlenir.
//   - Tum regex desenleri new RegExp('...') string biciminde; dosya kasitli olarak
//     hicbir literal backslash icermez (BS = String.fromCharCode(92)).
//   - async/await YOK, Set/Map/spread/matchAll YOK — tamami ES5 Promise zinciri
//     (Promise.all kullanilir).
//   - Hiz: Nuvio'nun ~10 sn zaman asimina karsi host+TMDB paralel, iki ad aramasi
//     paralel, embed sorgulari paralel; throttle 100 ms; oturum icin dizi/bolum/akis
//     onbellekleri (10 dk TTL) — zaman asimindan sonraki ikinci deneme aninda doner.
// ==========================================================================================
'use strict';

var HOSTS = [
  'https://www.dizibox.live',
  'https://dizibox.live',
];

var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';

var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var BS = String.fromCharCode(92);   // backslash (yalnizca RegExp string icin)

var _hostPromise = null;
var _lastRequestAt = 0;

// Oturum icin onbellek: Nuvio'nun 10 saniyelik scraper zaman asimina karsi zincir
// kisaltilir; uygulama istegi zaman asimina ugratsa bile ikinci deneme aninda doner.
var _seriesCache = {};  // tmdbId/imdbId -> { at, series }
var _epCache = {};      // sezon kategori id -> { at, eps }
var _streamCache = {};  // 'id|S|E' -> { at, streams }
var CACHE_TTL = 10 * 60 * 1000;

function cacheGet(store, key) {
  var e = store[key];
  if (e && Date.now() - e.at < CACHE_TTL) return e;
  if (e) delete store[key];
  return null;
}

// ==========================================================================================
// 1) HTTP yardimcilari
// ==========================================================================================

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  var wait = _lastRequestAt + 100 - Date.now();
  _lastRequestAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    return fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Referer': opts.referer || 'https://www.dizibox.live/',
      },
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

function jsonGet(url, options) {
  return siteGet(url, options).then(function (r) {
    if (r.status !== 200) throw new Error('HTTP ' + r.status + ': ' + url);
    var data;
    try { data = JSON.parse(r.body); } catch (e) { throw new Error('JSON cozulemedi: ' + url); }
    return data;
  });
}

/** WP REST cagrisi; sayfa tasmasinda (400/401) null doner (dizi sonu). */
function wpGet(path) {
  return siteGet('https://www.dizibox.live' + path, { accept: 'application/json' }).then(function (r) {
    if (r.status === 400 || r.status === 401) return null;
    if (r.status !== 200) throw new Error('WP REST ' + r.status + ': ' + path);
    var data;
    try { data = JSON.parse(r.body); } catch (e) { throw new Error('JSON cozulemedi: ' + path); }
    return data;
  });
}

/** Aktif site origin'ini sec (ilk 200 donen host; oturumda bir kez). */
function resolveHost() {
  if (_hostPromise) return _hostPromise;
  _hostPromise = tryHost(0).catch(function (e) {
    _hostPromise = null;
    throw e;
  });
  return _hostPromise;
}

function tryHost(i) {
  if (i >= HOSTS.length) {
    return Promise.reject(new Error('Hicbir dizibox hostu erisilebilir degil: ' + HOSTS.join(', ')));
  }
  return siteGet(HOSTS[i] + '/', { referer: HOSTS[i] + '/' }).then(function (r) {
    if (r.status !== 200) return tryHost(i + 1);
    console.log('[DiziBox] aktif host: ' + HOSTS[i]);
    return HOSTS[i];
  });
}

// ==========================================================================================
// 2) Metin yardimcilari (sifir literal backslash)
// ==========================================================================================

function stripTags(s) {
  return String(s || '').replace(new RegExp('<[^>]*>', 'g'), '');
}

function decodeEntities(s) {
  var t = String(s || '');
  if (t.indexOf('&') === -1) return t;
  t = t.split('&#x039;').join(APOS).split('&#x27;').join(APOS).split('&#039;').join(APOS).split('&#39;').join(APOS).split('&apos;').join(APOS);
  t = t.split('&#x22;').join(DQ).split('&#034;').join(DQ).split('&#34;').join(DQ).split('&quot;').join(DQ);
  t = t.split('&lt;').join('<').split('&gt;').join('>').split('&nbsp;').join(' ');
  t = t.replace(new RegExp('&#x([0-9a-fA-F]+);', 'g'), function (m, h) { return String.fromCharCode(parseInt(h, 16)); });
  t = t.replace(new RegExp('&#([0-9]+);', 'g'), function (m, d) { return String.fromCharCode(parseInt(d, 10)); });
  t = t.split('&amp;').join('&');
  return t;
}

/** WP REST URL guvenli sarmalayici */
function enc(s) { return encodeURIComponent(String(s || '')); }

/** Ad normalizasyonu: kucuk harf, Turkce karakter esleme, yalnizca a-z0-9 bosluk. */
function normalizeName(s) {
  var t = String(s || '').split('İ').join('i').toLowerCase();
  t = t.split('ı').join('i').split('ş').join('s').split('ğ').join('g').split('ü').join('u').split('ö').join('o').split('ç').join('c').split('â').join('a').split('î').join('i').split('û').join('u').split('é').join('e').split('è').join('e').split('á').join('a').split('&').join(' ve ');
  var out = '';
  for (var i = 0; i < t.length; i++) {
    var c = t.charAt(i);
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === ' ') out += c;
    else out += ' ';
  }
  while (out.indexOf('  ') !== -1) out = out.split('  ').join(' ');
  return out.trim();
}

/** Sorensen-Dice ikigram benzerligi (0..1). */
function dice(a, b) {
  if (a === b) return 1;
  if (!a || !b || a.length < 2 || b.length < 2) return 0;
  var map = {};
  var total = 0;
  for (var i = 0; i < a.length - 1; i++) {
    var g = a.slice(i, i + 2);
    if (!map[g]) map[g] = { c: 0, s: 0 };
    map[g].c++;
    total++;
  }
  var hit = 0;
  for (var j = 0; j < b.length - 1; j++) {
    var g2 = b.slice(j, j + 2);
    if (map[g2] && map[g2].s < map[g2].c) { map[g2].s++; hit++; }
  }
  return total ? (2 * hit) / total : 0;
}

/** Iki ad arasindaki en guclu eslesme puanini uretir (0..100; 0 = eslesmez). */
function nameScore(candidateName, queryName) {
  var cn = normalizeName(candidateName);
  var qn = normalizeName(queryName);
  if (!qn || !cn) return 0;
  if (cn === qn) return 100;
  if (qn.length >= 6 && cn.indexOf(qn) === 0) return 90;
  if (cn.length >= 6 && qn.indexOf(cn) === 0) return 90;
  var cp = 0;
  while (cp < cn.length && cp < qn.length && cn.charAt(cp) === qn.charAt(cp)) cp++;
  if (cp >= 10) return 85;
  var d = dice(cn, qn) * 100 * 0.85;
  return d >= 60 ? d : 0;
}

function toInt(v, fallback) {
  var n = parseInt(v, 10);
  return isNaN(n) ? (fallback || 0) : n;
}

// ==========================================================================================
// 3) Bolum / player ayristirma
// ==========================================================================================

function decodeBase64(input) {
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var s = String(input || '').split('-').join('+').split('_').join('/').split(' ').join('').split(BS).join('');
  var pad = s.length % 4;
  if (pad === 1) return null;
  if (pad === 2) s += '==';
  else if (pad === 3) s += '=';
  var out = [];
  var acc = 0, bits = 0;
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === '=') break;
    var idx = B64.indexOf(c);
    if (idx < 0) return null;
    acc = (acc * 64) + idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push(String.fromCharCode(Math.floor(acc / Math.pow(2, bits)) % 256));
      acc = acc % Math.pow(2, bits);
    }
    if (out.length > 4000) return null;
  }
  return out.join('');
}

/** Post icerigindeki dogrudan m3u8/mp4/mpd URL'leri. */
function extractDirectSources(text) {
  var found = [];
  var seen = {};
  var NON = '[^' + BS + 's' + DQ + APOS + '<>]+'; // bosluk ve tirnak disi her sey
  var re = new RegExp('https?:[/][/]' + NON + '[.](?:m3u8|mp4|mpd)(?:[?]' + NON + ')?', 'gi');
  var m;
  while ((m = re.exec(String(text || ''))) !== null) {
    var u = m[0];
    if (u.length > 500) continue;
    if (!seen[u]) { seen[u] = 1; found.push(u); }
    if (found.length >= 8) break;
  }
  return found;
}

/** Bolum adindan (sezon, bolum) cikarir: "<Dizi> N. Sezon M. Bolum". */
function parseSeasonEpisode(title) {
  var t = decodeEntities(String(title || '')).trim();
  var re = new RegExp('^(.*?)[ ]*([0-9]+)[.][ ]*Sezon[ ]*([0-9]+)[.][ ]*B[oö]l[uü]m', 'i');
  var m = t.match(re);
  if (!m) return { seriesTitle: t, season: null, episode: null };
  return { seriesTitle: m[1].trim(), season: parseInt(m[2], 10), episode: parseInt(m[3], 10) };
}

/** Slug'dan (sezon, bolum): "<dizi>-N-sezon-M-bolum". */
function parseSeasonEpisodeSlug(slug) {
  var s = String(slug || '');
  if (s.slice(-5) === '-izle') s = s.slice(0, -5);
  var i = s.indexOf('-sezon-');
  if (i <= 0) return { season: null, episode: null };
  var head = s.slice(0, i);
  var dash = head.lastIndexOf('-');
  var season = dash > -1 ? toInt(head.slice(dash + 1), null) : null;
  var tail = s.slice(i + 7); // '-sezon-' uzunlugu 7
  var end = tail.indexOf('-bolum');
  var episode = end > -1 ? toInt(tail.slice(0, end), null) : null;
  return { season: season, episode: episode };
}

function makePlayer(label, src, chunk) {
  var u = String(src || '').toLowerCase();
  var p = { label: label || null, embedUrl: src, provider: label || 'embed', embedType: 'generic' };
  if (u.indexOf('king.php') !== -1) {
    p.provider = 'DBX Pro';
    p.embedType = 'king';
  } else if (u.indexOf('moly.php') !== -1) {
    p.provider = 'Moly';
    p.embedType = 'moly';
  } else if (u.indexOf('haydi.php') !== -1) {
    p.provider = 'Odnok';
    p.embedType = 'haydi';
    var li = u.indexOf('v=');
    var token = null;
    if (li !== -1) {
      var rest = String(src).slice(li + 2);
      var amp = rest.indexOf('&');
      token = amp === -1 ? rest : rest.slice(0, amp);
    }
    var decoded = token ? decodeBase64(token) : null;
    p.decodedUrl = decoded && decoded.indexOf('http') === 0 ? decoded : null;
  } else if (u.indexOf('.m3u8') !== -1) {
    p.provider = label || 'HLS';
    p.embedType = 'hls';
  } else if (u.indexOf('.mp4') !== -1) {
    p.provider = label || 'MP4';
    p.embedType = 'mp4';
  }
  p.directSources = extractDirectSources(chunk);
  return p;
}

/** content.rendered -> player listesi (nextpage bloklari). */
function parsePlayers(html) {
  var players = [];
  if (!html) return players;
  var chunks = String(html).split(new RegExp('<!--nextpage-->', 'gi'));
  var reLabel = new RegExp('<!--baslik:([^>]*)-->', 'i');
  var reSrc = new RegExp('(?:<iframe[^>]+|<(?:source|video)[^>]+)src=[' + DQ + APOS + ']([^' + DQ + APOS + ']+)[' + DQ + APOS + ']', 'gi');
  for (var i = 0; i < chunks.length; i++) {
    var chunk = chunks[i];
    var lm = chunk.match(reLabel);
    var label = lm ? decodeEntities(stripTags(lm[1])).trim() : null;
    var m;
    var reLocal = new RegExp(reSrc.source, 'gi');
    while ((m = reLocal.exec(chunk)) !== null) {
      var src = decodeEntities(m[1]).trim();
      if (!src) continue;
      var abs = src.indexOf('http') === 0 ? src : 'https://www.dizibox.live' + src;
      players.push(makePlayer(label, abs, chunk));
      if (players.length >= 8) return players;
    }
  }
  return players;
}

function firstNumber(s) {
  var m = String(s || '').match(new RegExp('[0-9]+'));
  return m ? parseInt(m[0], 10) : null;
}

function qualityFromUrl(u) {
  var m = String(u || '').match(new RegExp('([0-9]{3,4})p', 'i'));
  return m ? m[1] + 'p' : 'auto';
}

// ==========================================================================================
// 4) WP REST veri katmani
// ==========================================================================================

var WP_FIELDS = '_fields=id,slug,link,title,date,content';

function searchSeries(q) {
  return wpGet('/wp-json/wp/v2/categories?search=' + enc(q) + '&per_page=20&hide_empty=true&_fields=id,slug,name,link,description,count,parent').then(function (cats) {
    var out = [];
    if (!Array.isArray(cats)) return out;
    for (var i = 0; i < cats.length; i++) {
      var c = cats[i];
      if (c.parent !== 0) continue;
      if (String(c.link || '').indexOf('/dizi/') === -1) continue;
      out.push({ id: c.id, slug: c.slug, name: decodeEntities(c.name), url: c.link, count: c.count });
    }
    return out;
  });
}

function getSeasons(seriesId) {
  return wpGet('/wp-json/wp/v2/categories?parent=' + seriesId + '&per_page=100&orderby=slug&order=asc&_fields=id,slug,name,link,count').then(function (cats) {
    var out = [];
    if (!Array.isArray(cats)) return out;
    for (var i = 0; i < cats.length; i++) {
      var c = cats[i];
      out.push({
        id: c.id,
        slug: c.slug,
        name: decodeEntities(c.name),
        url: c.link,
        count: c.count,
        season: firstNumber(c.name) !== null ? firstNumber(c.name) : firstNumber(c.slug),
      });
    }
    return out;
  });
}

function episodeFromPost(p) {
  var raw = decodeEntities(stripTags(p.title && p.title.rendered ? p.title.rendered : '')).trim();
  var se = parseSeasonEpisode(raw);
  var season = se.season;
  var episode = se.episode;
  if (season === null || episode === null) {
    var se2 = parseSeasonEpisodeSlug(p.slug);
    if (season === null) season = se2.season;
    if (episode === null) episode = se2.episode;
  }
  var content = p.content && p.content.rendered ? p.content.rendered : '';
  return {
    id: p.id,
    slug: p.slug || '',
    url: p.link,
    title: raw,
    season: season,
    episode: episode,
    players: parsePlayers(content),
    direct: extractDirectSources(content),
  };
}

function getEpisodes(catId, wantS, wantE) {
  var cached = cacheGet(_epCache, String(catId));
  if (cached) return Promise.resolve(cached.eps);
  var out = [];
  var partial = false; // hedef bolum erken bulunduysa tam liste degildir, onbelleklenmez
  function pageLoop(page) {
    if (page > 12) return Promise.resolve(out);
    return wpGet('/wp-json/wp/v2/posts?categories=' + catId + '&per_page=100&page=' + page + '&orderby=date&order=asc&' + WP_FIELDS).then(function (posts) {
      if (!Array.isArray(posts) || !posts.length) return out;
      for (var i = 0; i < posts.length; i++) out.push(episodeFromPost(posts[i]));
      if (wantS != null && wantE != null) {
        for (var j = 0; j < out.length; j++) {
          if (out[j].season === wantS && out[j].episode === wantE) { partial = true; return out; }
        }
      }
      if (posts.length < 100) return out;
      return pageLoop(page + 1);
    });
  }
  return pageLoop(1).then(function (eps) {
    if (!partial) _epCache[String(catId)] = { at: Date.now(), eps: eps };
    return eps;
  });
}

/** Adaylar icinde en guclu eslesen dizi kategorisini secer. */
function pickBestSeries(cands, queries) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < cands.length; i++) {
    for (var j = 0; j < queries.length; j++) {
      if (!queries[j]) continue;
      var score = nameScore(cands[i].name, queries[j]);
      if (score > bestScore) { bestScore = score; best = cands[i]; }
    }
  }
  return best ? { series: best, score: Math.round(bestScore) } : null;
}

// ==========================================================================================
// 5) TMDB eslesmesi
// ==========================================================================================

function tmdbGet(path, lang) {
  var sep = path.indexOf('?') === -1 ? '?' : '&';
  var url = TMDB_BASE_URL + path + sep + 'api_key=' + TMDB_API_KEY + '&language=' + (lang || 'tr-TR');
  return jsonGet(url, { accept: 'application/json' });
}

/** TMDB/IMDB kimligini dizi bilgilerine cevirir. */
function resolveItem(id) {
  var sid = String(id);
  if (sid.indexOf('tt') === 0) {
    return tmdbGet('/find/' + sid + '?external_source=imdb_id').then(function (data) {
      var rec = data && data.tv_results && data.tv_results.length ? data.tv_results[0] : null;
      if (!rec) throw new Error('IMDB id icin TMDB dizi kaydi yok: ' + sid);
      return tmdbGet('/tv/' + rec.id + '?append_to_response=external_ids').then(function (d) {
        return buildItem(d);
      });
    });
  }
  return tmdbGet('/tv/' + sid + '?append_to_response=external_ids').then(function (d) {
    return buildItem(d);
  });
}

function buildItem(d) {
  var name = d.name || d.original_name || '';
  var originalName = d.original_name || d.name || '';
  var year = d.first_air_date ? parseInt(String(d.first_air_date).slice(0, 4), 10) : null;
  return { tmdbId: d.id, title: name, originalName: originalName, year: year };
}

// ==========================================================================================
// 6) Akis cikarma
// ==========================================================================================

function makeStream(suffix, url, quality, referer, title) {
  return {
    name: '⌜ DiziBox ⌟ | ' + suffix,
    title: title || '',
    url: url,
    quality: quality || 'auto',
    size: 'Unknown',
    headers: {
      'User-Agent': USER_AGENT,
      'Referer': referer,
    },
    subtitles: [],
  };
}

function dedupeStreams(streams) {
  var seen = {};
  var out = [];
  for (var i = 0; i < streams.length && out.length < 12; i++) {
    var s = streams[i];
    if (!s.url) continue;
    var key = s.url.split('?')[0];
    if (seen[key]) continue;
    seen[key] = 1;
    out.push(s);
  }
  return out;
}

/** Bolum post'unu oynaticiya verilecek akis girdilerine cevirir. */
function episodeToStreams(ep, mediaTitle, logPrefix) {
  var streams = [];
  var siteReferer = 'https://www.dizibox.live/';

  // 1) Post icindeki dogrudan kaynaklar
  for (var i = 0; i < ep.direct.length && i < 6; i++) {
    var d = ep.direct[i];
    streams.push(makeStream('HLS/MP4 | ' + qualityFromUrl(d), d, qualityFromUrl(d), siteReferer, mediaTitle));
  }

  // 2) Player listesi
  var embeds = [];
  for (var j = 0; j < ep.players.length; j++) {
    var p = ep.players[j];
    if (p.embedType === 'haydi') {
      if (p.decodedUrl) {
        streams.push(makeStream('Odnok | ' + qualityFromUrl(p.decodedUrl), p.decodedUrl, qualityFromUrl(p.decodedUrl), siteReferer, mediaTitle));
      }
      continue;
    }
    if (p.embedType === 'hls' || p.embedType === 'mp4') {
      streams.push(makeStream(p.provider + ' | ' + qualityFromUrl(p.embedUrl), p.embedUrl, qualityFromUrl(p.embedUrl), siteReferer, mediaTitle));
      continue;
    }
    embeds.push(p);
  }

  // 3) Embed sayfalarindan dogrudan kaynak cikarma (king/moly/genel) — PARALEL
  //    (sirali probe toplam sureyi 10 sn zaman asiminin uzerine tasiyabiliyordu)
  var probes = [];
  var limit = embeds.length < 4 ? embeds.length : 4;
  for (var k = 0; k < limit; k++) {
    (function (p) {
      probes.push(siteGet(p.embedUrl, { referer: ep.url }).then(function (r) {
        if (r.status !== 200) throw new Error('embed ' + r.status);
        var srcs = extractDirectSources(r.body);
        console.log(logPrefix + ' embed { provider: ' + p.provider + ', kaynak: ' + srcs.length + ' }');
        for (var i = 0; i < srcs.length && i < 5; i++) {
          streams.push(makeStream(p.provider + ' | ' + qualityFromUrl(srcs[i]), srcs[i], qualityFromUrl(srcs[i]), r.finalUrl, mediaTitle));
        }
      }).catch(function (err) {
        console.log(logPrefix + ' embed basarisiz { provider: ' + p.provider + ', hata: ' + (err && err.message ? err.message : err) + ' }');
      }));
    })(embeds[k]);
  }

  return Promise.all(probes).then(function () {
    return dedupeStreams(streams);
  });
}

/** Sezon kategorisi + bolum post'unu bulur ve akislari uretir. */
function getEpisodeStreams(series, season, episode, mediaTitle, logPrefix) {
  var s = toInt(season, 1) || 1;
  var e = toInt(episode, 1) || 1;

  return getSeasons(series.id).then(function (seasons) {
    var cat = null;
    for (var i = 0; i < seasons.length; i++) {
      if (seasons[i].season === s) { cat = seasons[i]; break; }
    }
    if (cat) return getEpisodes(cat.id, s, e);

    // Yedek: sezon kategorisi bulunamazsa tum sezonlari tara
    console.log(logPrefix + ' sezon ' + s + ' kategorisi yok, tum sezonlar taraniyor');
    var all = [];
    function seasonLoop(k) {
      if (k >= seasons.length) return Promise.resolve(all);
      return getEpisodes(seasons[k].id, s, e).then(function (eps) {
        for (var i = 0; i < eps.length; i++) all.push(eps[i]);
        // hedef bolum bu sezonda bulunduysa kalan sezonlari tarama
        for (var j = 0; j < eps.length; j++) {
          if (eps[j].season === s && eps[j].episode === e) return all;
        }
        return seasonLoop(k + 1);
      });
    }
    return seasonLoop(0);
  }).then(function (eps) {
    var target = null;
    for (var i = 0; i < eps.length; i++) {
      if (eps[i].season === s && eps[i].episode === e) { target = eps[i]; break; }
    }
    if (!target) {
      // Yedek: bolum numarasi eslesen ilk kayit
      for (var j = 0; j < eps.length; j++) {
        if (eps[j].episode === e && (eps[j].season === s || eps[j].season === null)) { target = eps[j]; break; }
      }
    }
    if (!target) throw new Error('Bolum bulunamadi: S' + s + 'E' + e + ' (' + series.name + ')');
    console.log(logPrefix + ' bolum { id: ' + target.id + ', ad: ' + target.title + ' }');
    return episodeToStreams(target, mediaTitle, logPrefix);
  });
}

// ==========================================================================================
// 7) getStreams ana girisi
// ==========================================================================================

function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[DiziBox][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', tur: ' + mediaType + ', S: ' + season + ', E: ' + episode + ' }');

  if (String(mediaType) === 'movie') {
    console.log(logPrefix + ' DiziBox yalnizca dizi saglar; movie istegi atlandi');
    return Promise.resolve([]);
  }

  var sk = String(id) + '|' + toInt(season, 1) + '|' + toInt(episode, 1);
  var hit = cacheGet(_streamCache, sk);
  if (hit) {
    console.log(logPrefix + ' onbellekten donuyor (' + hit.streams.length + ' akis)');
    return Promise.resolve(hit.streams);
  }

  // Host tespiti ile TMDB sorgusu PARALEL (ikisi birbirinden bagimsiz)
  return Promise.all([resolveHost(), resolveItem(id)]).then(function (rs) {
    var item = rs[1];
    console.log(logPrefix + ' TMDB { ad: ' + item.title + ', orijinal: ' + item.originalName + ', yil: ' + item.year + ' }');

    // Dizi eslesmesi oturum onbelleeginde mi?
    var ck = String(item.tmdbId || id);
    var cachedSeries = cacheGet(_seriesCache, ck);
    if (cachedSeries) {
      console.log(logPrefix + ' eslesme (onbellek) { dizi: ' + cachedSeries.series.name + ' }');
      return cachedSeries.series;
    }

    // Turkce ad + orijinal ad aramasi PARALEL; adaylar birlestirilip en iyi secilir
    var queries = [item.title, item.originalName];
    return Promise.all([searchSeries(item.title || ''), searchSeries(item.originalName || '')]).then(function (pairs) {
      var cands = pairs[0].concat(pairs[1]);
      var seen = {};
      var uniq = [];
      for (var i = 0; i < cands.length; i++) {
        if (!seen[cands[i].id]) { seen[cands[i].id] = 1; uniq.push(cands[i]); }
      }
      var picked = pickBestSeries(uniq, queries);
      if (!picked) throw new Error('Dizibox eslesmesi bulunamadi: ' + item.title);
      _seriesCache[ck] = { at: Date.now(), series: picked.series };
      return picked;
    });
  }).then(function (picked) {
    console.log(logPrefix + ' eslesme { dizi: ' + picked.series.name + ', slug: ' + picked.series.slug + ', puan: ' + picked.score + ' }');
    var label = (picked.series.name || '') + ' ' + toInt(season, 1) + 'x' + (toInt(episode, 1) < 10 ? '0' + toInt(episode, 1) : toInt(episode, 1));
    return getEpisodeStreams(picked.series, season, episode, label, logPrefix);
  }).then(function (streams) {
    console.log(logPrefix + ' tamamlandi: ' + streams.length + ' akis');
    if (streams && streams.length) {
      _streamCache[sk] = { at: Date.now(), streams: streams };
    }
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

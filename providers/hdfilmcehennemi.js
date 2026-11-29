// ==========================================================================================
// HDFilmCehennemi Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: hdfilmcehennemi-scraper.js (tek dosya Node CLI scraper) Nuvio sozlesmesine
// cevirilmistir. WordPress tabanli site; oynatici admin-ajax ile yuklenir.
//
// Site : https://www.hdfilmcehennemi.nl  (ana host Cloudflare 451 coğrafi engel
//         verebilir — ayna domainler: hdfilmcehennemi.land, .click,
//         hdfilmcehennemi27.org, fullhdfilmcehennemin.com, cfilmizle.com)
//
// AKIS HARITASI
//   GET /?s=<q> ................................................. arama (kartlar: img alt + href)
//   GET /film/<slug>/ ........................................... film sayfasi (player secenekleri)
//   GET /dizi/<slug>/ ........................................... dizi sayfasi (bolum linkleri)
//   GET /bolum/<slug>-<sezon>-sezon-<bolum>-bolum.../ ........... bolum sayfasi
//   Sayfada: window.videoAjax = { ajaxurl, nonce }
//            <a data-post-id data-player-name data-part-key>
//   POST admin-ajax  action=get_video_url&nonce&post_id&player_name&part_key
//       -> { data: { url: setplay.sbs/player/?t=<jeton> } }
//   setplay sayfasi: SPG.cerceve("b2","<b64A>","<b64B>")
//       -> iframe kaynagi = XOR(atob(b64A), atob(b64B)) = https://fastplay.mom/video/<id>
//   fastplay sayfasi: window.SPG_A = { sp, spT }, window.FSP = { stream: "/manifests/<id>/master.txt?verify=..." }
//   GET <fastplay><stream>  MOBILE UA + Referer yeterli (masaustu UA'da tek kullanımlık X-Sp kaniti gerekir:
//       X-Sp: <ts>.<r36>.<fnv1a(sp|ts|r36) hex> — yedek yolda hesaplanir)
//       -> HLS master playlist (1080p; ses: Turkce dublaj + Korece orijinal; altyazi: tr/en)
//   Segmentler CDN'de .png uzantisiyla maskelenir (icerik MPEG-TS).
//
// NUVIO SOZLESMESI: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//
// HAYATA GERCEK ORTAMDA (Hermes): async/await YOK — tamami Promise zinciri, ES5 tarzidir.
// Buffer/atob yok: saf JS b64 cozucu kullanilir. Math.imul (Hermes destekli) fnv1a icin.
// ==========================================================================================

var DEFAULT_HOST = 'https://www.hdfilmcehennemi.nl';
var MIRRORS = [
  'https://www.hdfilmcehennemi.land',
  'https://www.hdfilmcehennemi.click',
  'https://hdfilmcehennemi27.org',
  'https://fullhdfilmcehennemin.com',
  'https://cfilmizle.com',
];
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
// fastplay.mom manifest istekleri masaustu UA ile X-Sp kanit basligi ister ve jeton
// TEK KULLANIMLIKTIR (oynatici ayni basligi her istege gonderemez). Mobil UA ise
// X-Sp'siz her manifest/variant/ses/altyazi listesini tekrar tekrar acar — bu yuzden
// embed zinciri ve stream basliklari MOBILE_UA ile calisir.
var MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak

var activeHost = DEFAULT_HOST;
var lastRequestAt = 0;

// ==========================================================================================
// 1) Saf kod cozuculer (Hermes icin Buffer/atob yerine)
// ==========================================================================================

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function () {
  for (var i = 0; i < B64_ALPHABET.length; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
})();

/** Base64 metni -> bayt dizisi (ilk '=' dolgusunda durur). */
function b64Decode(str) {
  var out = [];
  var bits = 0;
  var acc = 0;
  var s = String(str || '');
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (ch === '=') break;
    var v = B64_LOOKUP[ch];
    if (typeof v === 'undefined') continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xFF);
    }
  }
  return out;
}

/** Bayt dizisi -> latin1 metin (charCode = bayt degeri). */
function bytesToLatin1(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** 32-bit FNV-1a hash (yedek yoldaki X-Sp kanit basligi icin; sitedeki JS ile birebir). */
function fnv1a32(str) {
  var h = 2166136261;
  var s = String(str || '');
  for (var i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function randBase36(len) {
  var out = '';
  while (out.length < len) out += Math.random().toString(36).substring(2);
  return out.substring(0, len);
}

/** FNV-1a tabanli X-Sp kanit basligi (masaustu UA yedegi; mobil UA'da gerekmiyor). */
function computeXSp(sp, spT) {
  var ts = Math.floor(Date.now() / 1000);
  if (spT && spT > ts) ts = spT;
  var r = randBase36(8);
  return ts + '.' + r + '.' + fnv1a32(String(sp) + '|' + ts + '|' + r).toString(16);
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// ==========================================================================================
// 2) HTML yardimcilari
// ==========================================================================================

function decodeEntities(s) {
  var out = String(s || '');
  var pairs = [
    ['&nbsp;', ' '], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'],
    ['&quot;', DQ], ['&apos;', APOS], ['&#39;', APOS], ['&#039;', APOS],
    ['&rsquo;', String.fromCharCode(8217)], ['&ldquo;', DQ], ['&rdquo;', DQ],
    ['&mdash;', String.fromCharCode(8212)], ['&ndash;', String.fromCharCode(8211)],
    ['&ccedil;', 'ç'], ['&Ccedil;', 'Ç'], ['&ouml;', 'ö'], ['&Ouml;', 'Ö'],
    ['&uuml;', 'ü'], ['&Uuml;', 'Ü'], ['&scedil;', 'ş'], ['&gbreve;', 'ğ'],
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
  var t = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(t).replace(/\s+/g, ' ').trim();
}

function toInt(v) {
  var n = parseInt(String(v || '').replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

/** Bir HTML etiket dizesinden nitelik degeri (tek/cift tirnak + tirnaksiz). */
function getAttr(attrString, name) {
  var esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  var re = new RegExp(esc + '\\s*=\\s*("([^"]*)"|\\' + APOS + '([^\\' + APOS + ']*)\\' + APOS + '|([^\\s>"\\' + APOS + ']+))', 'i');
  var m = re.exec(String(attrString || ''));
  if (!m) return null;
  return decodeEntities(m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] || '')));
}

function resolveUrl(base, rel) {
  if (!rel) return rel;
  var u = String(rel).trim();
  if (u.indexOf('http://') === 0 || u.indexOf('https://') === 0) return u;
  if (u.indexOf('//') === 0) return 'https:' + u;
  if (u.charAt(0) === '/') {
    var slash = base.indexOf('/', base.indexOf('://') + 3);
    return (slash === -1 ? base : base.substring(0, slash)) + u;
  }
  var cut = base.lastIndexOf('/');
  return base.substring(0, cut + 1) + u;
}

function hostOf(url) {
  var m = /^https?:\/\/([^\/?#]+)/i.exec(String(url || ''));
  return m ? m[1].replace(/^www\./, '').toLowerCase() : null;
}

// ==========================================================================================
// 3) Baslik eslestirme yardimcilari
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

function jsonLooseParse(raw) {
  try {
    return JSON.parse(raw);
  } catch (e1) {
    try {
      return JSON.parse(raw.replace(/,\s*([}\]])/g, '$1'));
    } catch (e2) {
      return null;
    }
  }
}

// ==========================================================================================
// 4) HTTP katmani + ayna (mirror) donusumu
// ==========================================================================================

function baseHeaders(referer, accept, extra) {
  var h = {
    'User-Agent': USER_AGENT,
    'Accept': accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
  };
  if (extra && extra.__mobileUA) {
    delete extra.__mobileUA;
    h['User-Agent'] = MOBILE_UA;
  }
  if (referer) h['Referer'] = referer;
  if (extra) {
    for (var k in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, k) && extra[k]) h[k] = extra[k];
    }
  }
  return h;
}

function throttle() {
  var wait = lastRequestAt + 250 - Date.now();
  lastRequestAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

/** Tek istek: 5xx/ag hatasinda 2 kez yeniden dener; 451'i oldugu gibi dondurur. */
function rawGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    return fetch(url, {
      method: opts.method || 'GET',
      headers: baseHeaders(opts.referer, opts.accept, opts.extraHeaders),
      body: opts.body,
    }).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body, url: url };
      });
    });
  }).catch(function (err) {
    if (n < 2) {
      return sleep(600 * (n + 1)).then(function () { return rawGet(url, opts, n + 1); });
    }
    throw err;
  });
}

/**
 * Site istegi. Goreceli yollar aktif host ile acilir; 451 (coğrafi engel) alinirsa
 * ayna domainler sirayla denenir ve calisan host aktif host olarak benimsenir.
 */
function siteGet(pathOrUrl, options) {
  var opts = options || {};
  if (pathOrUrl.indexOf('http://') === 0 || pathOrUrl.indexOf('https://') === 0) {
    return rawGet(pathOrUrl, opts);
  }
  var path = pathOrUrl.charAt(0) === '/' ? pathOrUrl : '/' + pathOrUrl;
  var hosts = [activeHost];
  for (var i = 0; i < MIRRORS.length; i++) {
    if (MIRRORS[i] !== activeHost) hosts.push(MIRRORS[i]);
  }
  var idx = 0;
  function tryHost() {
    if (idx >= hosts.length) {
      return rawGet(activeHost + path, opts);
    }
    var host = hosts[idx++];
    return rawGet(host + path, opts).then(function (r) {
      if (r.status === 451) return tryHost();
      activeHost = host;
      return r;
    });
  }
  return tryHost();
}

/** HTML sayfa ceker; 200 degilse hata firlatir. */
function getPage(url, options) {
  return siteGet(url, options).then(function (r) {
    if (r.status !== 200) throw new Error('Sayfa ' + r.status + ': ' + r.url);
    return r.body;
  });
}

/** JSON istek (admin-ajax vb.). */
function postAjax(url, referer, formBody) {
  return rawGet(url, {
    method: 'POST',
    body: formBody,
    referer: referer,
    accept: 'application/json, text/javascript, */*; q=0.01',
    extraHeaders: {
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
  }).then(function (r) {
    if (r.status !== 200) throw new Error('Ajax ' + r.status);
    var j = jsonLooseParse(r.body);
    if (!j) throw new Error('Ajax JSON cozulemedi');
    return j;
  });
}

// ==========================================================================================
// 5) TMDB / Cinemeta meta cozumleme
// ==========================================================================================

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR';
  return rawGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB HTTP ' + r.status + ': ' + id);
    var j = JSON.parse(r.body);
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

function fetchCinemetaMeta(id, mediaType) {
  var types = mediaType === 'movie' ? ['movie', 'series'] : ['series', 'movie'];
  var idx = 0;
  function tryType() {
    if (idx >= types.length) throw new Error('Cinemeta kaydi bulunamadi: ' + id);
    var url = CINEMETA_URL + types[idx++] + '/' + id + '.json';
    return rawGet(url, { accept: 'application/json' }).then(function (r) {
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
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

/** IMDb kimligini TMDB /find ile Turkce basliga cevirir (Cinemeta sadece Ingilizce ad verir;
 *  site basliklari Turkce oldugu icin eslesme burada patlar — bu yuzden Turkce ad sart). */
function fetchTmdbFindByImdb(imdbId, mediaType) {
  var url = TMDB_BASE_URL + '/find/' + encodeURIComponent(imdbId) + '?api_key=' + TMDB_API_KEY + '&external_source=imdb_id&language=tr-TR';
  return rawGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) return null;
    var j;
    try { j = JSON.parse(r.body); } catch (e) { return null; }
    var pool = mediaType === 'movie' ? (j.movie_results || []) : (j.tv_results || []);
    var hit = pool[0] || (j.movie_results || [])[0] || (j.tv_results || [])[0];
    if (!hit) return null;
    var names = [hit.name || hit.title];
    if (hit.original_name) names.push(hit.original_name);
    if (hit.original_title) names.push(hit.original_title);
    var date = hit.first_air_date || hit.release_date || '';
    return {
      names: names,
      year: parseInt(String(date).substring(0, 4), 10) || null,
      type: mediaType === 'movie' ? 'movie' : 'tv',
    };
  }).catch(function () {
    return null;
  });
}

/** Isim listesini duplike olmadan birlestirir (Turkce adlar one alinir). */
function mergeUniqueNames(target, extra) {
  for (var i = 0; i < (extra || []).length; i++) {
    var n = extra[i];
    if (!n || !String(n).trim()) continue;
    var nn = normalizeForCompare(n);
    if (!nn) continue;
    var dup = false;
    for (var k = 0; k < target.length; k++) {
      if (normalizeForCompare(target[k]) === nn) { dup = true; break; }
    }
    if (!dup) target.push(String(n).trim());
  }
}

// ==========================================================================================
// 6) Site aramasi + kart eslestirme
// ==========================================================================================

/** Icerik disi yollar (kategori, oyuncu, statik sayfalar...). */
var NON_CONTENT_PATH = /\/(category|tur|ulke|dil|yil|page|wp-|wp-admin|feed|iletisim|apk|hakkimizda|film-istek|abonelik|kayit|giris|hesap|etiket|author|oyuncu|yonetmen|director|actor|cast|news|blog|haber|imdb|account|contact|rating|bolum|izle-2|hd-film-cehennemi|film-robotu|yabancidiziizle)(?:[\/?#]|$)/i;

/** Arama sayfasindan icerik kartlarini cikarir. */
function extractSearchCards(html, pageUrl) {
  var out = [];
  var seen = {};
  var re = /<a\b([^>]*)>([\s\S]{0,2500}?)<\/a>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var attrs = m[1];
    var href = getAttr(attrs, 'href');
    if (!href) continue;
    var url = resolveUrl(pageUrl, href);
    if (url.indexOf('http') !== 0) continue;
    var pathOnly = url.split(/[?#]/)[0];
    if (!/\/$|\.(html?)$/i.test(pathOnly)) continue;
    if (NON_CONTENT_PATH.test(pathOnly)) continue;
    if (/(facebook|twitter|instagram|telegram|whatsapp|youtube|linkedin)\./i.test(url)) continue;
    var imgAlt = null;
    var imgRe = /<img\b([^>]*)>/i.exec(m[2]);
    if (imgRe) {
      imgAlt = getAttr(imgRe[1], 'alt') || getAttr(imgRe[1], 'title');
    }
    var title = imgAlt || getAttr(attrs, 'title') || (stripTags(m[2]).length > 1 && stripTags(m[2]).length < 160 ? stripTags(m[2]) : null);
    if (!title || title.length < 2) continue;
    if (/^(logo|hdfilmcehennemi|hd film cehennemi|film izle|hd film izle)$/i.test(title.trim())) continue;
    if (seen[url]) {
      // Ayni URL'e ikinci <a> (poster alt="Turkce ad" + metin "Turkce ad - Orjinal ad"):
      // daha zengin baslikla guncelle, yoksa orjinal ad eslesmede hic kullanilamaz.
      var prev = out[seen[url]];
      var t = title.trim();
      if (t.length > prev.title.length && prev.title.indexOf(t) === -1 && t.indexOf(prev.title) === -1) {
        prev.title = t;
      }
      continue;
    }
    seen[url] = out.length;
    out.push({
      slug: pathOnly,
      title: title.trim(),
      url: url,
      kind: /\/dizi\//i.test(url) ? 'series' : 'movie',
    });
    if (out.length >= 40) break;
  }
  return out;
}

/** Site aramasi: /?s=<q>. Donus: [{slug,title,url,kind}] */
function searchSite(query) {
  var q = encodeURIComponent(String(query || '').trim());
  return getPage('/?s=' + q).then(function (html) {
    return extractSearchCards(html, activeHost + '/');
  }).catch(function () {
    return [];
  });
}

/** Arama sonucu icinden en iyi eslesmeyi secer (ad benzerligi + tur). */
function pickBestItem(items, names, wantType) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (!it || !it.title || !it.url) continue;
    var score = 0;
    for (var j = 0; j < names.length; j++) {
      if (!names[j]) continue;
      var eq = normalizeForCompare(it.title) === normalizeForCompare(names[j]);
      var sim = diceSimilarity(it.title, names[j]);
      var cand = eq ? 85 : sim * 0.85;
      if (cand > score) score = cand;
    }
    if (score === 0) continue;
    var urlKind = /\/dizi\//i.test(it.url) ? 'tv' : 'movie';
    if (wantType === urlKind) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 60 ? best : null;
}

/** TMDB/IMDB kimligini HDFilmCehennemi kartina cevirir (arama + benzerlik). */
function resolveSiteCard(id, mediaType) {
  var isImdb = typeof id === 'string' && String(id).indexOf('tt') === 0;
  var metaTask = isImdb
    ? Promise.all([fetchCinemetaMeta(id, mediaType || 'tv'), fetchTmdbFindByImdb(id, mediaType || 'tv')]).then(function (res) {
        var cin = res[0], tm = res[1];
        var names = [];
        // Site basliklari Turkce: once TMDB tr-TR adlari, sonra Cinemeta adlari.
        if (tm && tm.names) mergeUniqueNames(names, tm.names);
        if (cin && cin.names) mergeUniqueNames(names, cin.names);
        var src = cin || tm;
        if (!src) throw new Error('Meta bulunamadi (id: ' + id + ')');
        return { names: names, year: src.year, type: src.type };
      })
    : fetchTmdbMeta(id, mediaType || 'tv');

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
        return searchSite(names[0]).then(function (items) {
          var fb = pickBestItem(items, names, wantType);
          if (!fb) throw new Error('HDFilmCehennemi uzerinde bulunamadi: ' + names.join(' / '));
          return fb;
        });
      }
      var query = names[tryIndex++];
      return searchSite(query).then(function (items) {
        var match = pickBestItem(items, names, wantType);
        if (match) return match;
        return tryNext();
      });
    }
    return tryNext();
  });
}

// ==========================================================================================
// 7) Oynatici: admin-ajax get_video_url -> setplay -> fastplay -> master m3u8
// ==========================================================================================

/** Sayfadaki window.videoAjax blokundan ajaxurl + nonce cikarir. */
function extractVideoAjax(html) {
  var i = html.indexOf('window.videoAjax');
  if (i === -1) return null;
  var chunk = html.substring(i, i + 800);
  var ajaxurl = /ajaxurl\s*:\s*['"]([^'"]+)['"]/i.exec(chunk);
  var nonce = /nonce\s*:\s*['"]([a-f0-9]{6,})['"]/i.exec(chunk);
  if (!ajaxurl || !nonce) return null;
  return { ajaxurl: ajaxurl[1], nonce: nonce[1] };
}

/**
 * Sayfadaki oynatici seceneklerini cikarir:
 * [{postId, playerName, partKey}] (a etiketleri; JS sablonlari ve bos isimler elenir).
 */
function extractPlayerOptions(html) {
  var out = [];
  var seen = {};
  var re = /<a\b([^>]*)>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var attrs = m[1];
    if (attrs.indexOf('data-post-id') === -1 || attrs.indexOf('data-player-name') === -1) continue;
    if (attrs.indexOf("' +") !== -1 || attrs.indexOf("+ '") !== -1) continue; // JS sablonu
    var postId = getAttr(attrs, 'data-post-id');
    var playerName = getAttr(attrs, 'data-player-name');
    if (!postId || !playerName) continue;
    var partKey = getAttr(attrs, 'data-part-key') || '';
    var key = postId + '|' + playerName + '|' + partKey;
    if (seen[key]) continue;
    seen[key] = true;
    out.push({ postId: postId, playerName: playerName, partKey: partKey });
  }
  // Dublaj once, altyazi sonra
  out.sort(function (a, b) {
    var rank = function (k) { return k.indexOf('altyazi') !== -1 ? 1 : 0; };
    return rank(a.partKey) - rank(b.partKey);
  });
  return out;
}

/** admin-ajax get_video_url cagrisi -> embed URL (basari: data.url). */
function ajaxGetVideoUrl(ajaxurl, nonce, postId, playerName, partKey, referer) {
  var body = 'action=get_video_url&nonce=' + encodeURIComponent(nonce) +
    '&post_id=' + encodeURIComponent(postId) +
    '&player_name=' + encodeURIComponent(playerName) +
    '&part_key=' + encodeURIComponent(partKey || '');
  return postAjax(ajaxurl, referer, body).then(function (j) {
    if (j && j.data && j.data.url) return j.data.url;
    throw new Error('get_video_url embed dondurmedi');
  });
}

/**
 * setplay embed sayfasindaki SPG.cerceve("b2","<b64A>","<b64B>") cagrisini cozer:
 * iframe kaynagi = XOR(atob(b64A), atob(b64B)) | ile ayrilmis liste.
 */
function decodeSpgCerceve(html) {
  var re = new RegExp('SPG[.]cerceve\\([^)]{0,300}', 'i');
  var m = re.exec(html);
  if (!m) return null;
  var call = m[0];
  var argRe = new RegExp('[' + APOS + DQ + ']([^' + APOS + DQ + ']{8,})[' + APOS + DQ + ']', 'g');
  var args = [];
  var am;
  while ((am = argRe.exec(call)) !== null) args.push(am[1]);
  if (args.length < 2) return null;
  var a = b64Decode(args[0]);
  var b = b64Decode(args[1]);
  var decoded = '';
  for (var i = 0; i < a.length; i++) {
    decoded += String.fromCharCode(a[i] ^ b[i % b.length]);
  }
  var first = decoded.split('|')[0];
  if (/^https?:\/\/[a-z0-9.-]+/i.test(first)) return first;
  return null;
}

/** HTML/JS icinden dogrudan m3u8|mp4 adresleri (yedek yolu). */
function extractMediaUrls(text, baseUrl) {
  var found = [];
  var seen = {};
  var cleaned = String(text || '').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  var re = /https?:\/\/[^\s"'`<>\\)]+?\.(?:m3u8|mp4|m4v|mpd)(?:\?[^\s"'`<>\\)]*)?/gi;
  var m;
  while ((m = re.exec(cleaned)) !== null) {
    var u = resolveUrl(baseUrl, m[0]);
    if (!seen[u]) { seen[u] = true; found.push(u); }
  }
  return found;
}

/** Master playlist'i ayristirir: variantlar (kalite) + SUBTITLES izleri. */
function parseAttributeList(str) {
  var out = {};
  var re = new RegExp('([A-Z0-9-]+)[=]([' + DQ + '][^' + DQ + ']*[' + DQ + ']|[^,]*)', 'g');
  var m;
  while ((m = re.exec(str)) !== null) {
    var val = m[2];
    if (val.charAt(0) === DQ && val.charAt(val.length - 1) === DQ) {
      val = val.substring(1, val.length - 1);
    }
    out[m[1]] = val;
  }
  return out;
}

function parseMasterPlaylist(url, text) {
  var result = { isMaster: false, variants: [], subtitles: [] };
  if (!text) return result;
  var lines = String(text).split(/\r?\n/);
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
          url: a.URI ? resolveUrl(url, a.URI) : null,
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
        url: resolveUrl(url, line),
        bandwidth: toInt(pending.BANDWIDTH),
        resolution: pending.RESOLUTION || null,
        height: resParts[1] ? toInt(resParts[1]) : null,
      });
      pending = null;
    }
  }
  result.isMaster = result.variants.length > 0;
  result.variants.sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
  return result;
}

/**
 * YENI SetPlay oynaticisi (window.STP): embed sayfasi artik kendi player'ini
 * barindiriyor — window.STP.stream "manifest.php?t=..." (embed ile ayni klasorde)
 * ve window.STP.tracks [{file,label}] altyazi listesi veriyor. Eskisi gibi
 * b64A/b64B XOR iframe (fastplay) yok.
 */
function extractStpConfig(embHtml) {
  var idx = embHtml.indexOf('window.STP');
  if (idx === -1) return null;
  var chunk = embHtml.substring(idx, idx + 4000);
  var streamMatch = /stream\s*:\s*['"]([^'"]+)['"]/i.exec(chunk);
  if (!streamMatch) return null;
  var tracks = [];
  var trIdx = chunk.indexOf('tracks');
  if (trIdx !== -1) {
    var trChunk = chunk.substring(trIdx, trIdx + 1500);
    var trRe = /\{[^{}]*\}/g;
    var tm;
    while ((tm = trRe.exec(trChunk)) !== null) {
      var fileM = /file\s*:\s*['"]([^'"]+)['"]/i.exec(tm[0]);
      var labelM = /label\s*:\s*['"]([^'"]*)['"]/i.exec(tm[0]);
      if (fileM) tracks.push({ file: fileM[1], label: (labelM && labelM[1]) || 'Altyazi' });
      if (tracks.length >= 6) break;
    }
  }
  return { stream: streamMatch[1], tracks: tracks };
}

/**
 * Manifest cek + master playlist ayristir.
 * 1) MOBILE UA + Referer (X-Sp gereksiz, liste tekrar tekrar acilir)
 * 2) yedek: masaustu UA + SPG_A.sp'den uretilmis tek kullanımlık X-Sp
 */
function fetchPlaylistInfo(manifestUrl, refererUrl, spPair) {
  function fetchManifest(mobileUA) {
    return rawGet(manifestUrl, {
      referer: refererUrl,
      accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
      extraHeaders: mobileUA ? { __mobileUA: true } : null,
    }).then(function (mres) {
      return { mres: mres, mobileUA: mobileUA };
    });
  }
  var spMatch = spPair ? spPair.sp : null;
  var spTMatch = spPair ? spPair.spT : null;
  // 1) mobil UA (X-Sp gereksiz) -> 2) masaustu UA + X-Sp yedegi
  return fetchManifest(true).then(function (first) {
    if (first.mres.status === 200) return first;
    var xsp = (spMatch && spMatch[1]) ? computeXSp(spMatch[1], spTMatch ? parseInt(spTMatch[1], 10) : null) : null;
    return fetchManifest(false).then(function (second) {
      second.xsp = xsp;
      return second;
    });
  }).then(function (attempt) {
    var mres = attempt.mres;
    if (mres.status !== 200) throw new Error('Manifest HTTP ' + mres.status);
    var pl = parseMasterPlaylist(mres.url, mres.body);
    var quality = 'auto';
    if (pl.variants.length && pl.variants[0].height) quality = pl.variants[0].height + 'p';
    else if (pl.isMaster) quality = 'auto';
    else quality = 'HLS';
    return {
      manifest: mres.url,
      variants: pl.variants,
      subtitles: pl.subtitles,
      isMaster: pl.isMaster,
      quality: quality,
      xsp: attempt.xsp,
    };
  });
}

/**
 * Setplay embed -> master manifest zinciri.
 * 1) YENI yol: embed sayfasinda window.STP.stream dogrudan (kendi oynaticisi)
 * 2) eski yol: embed sayfasindan SPG.cerceve ile inner iframe (fastplay.mom/video/<id>)
 *    -> fastplay sayfasindan SPG_A.sp + FSP.stream
 * 3) yedek: embed sayfasindan dogrudan medya adresleri
 */
function resolveEmbedChain(embedUrl) {
  return getPage(embedUrl, { referer: activeHost + '/', extraHeaders: { __mobileUA: true } }).then(function (embHtml) {
    // 1) YENI SetPlay kendi oynaticisi (window.STP.stream)
    var stp = extractStpConfig(embHtml);
    if (stp) {
      var stpManifestUrl = resolveUrl(embedUrl, stp.stream);
      return fetchPlaylistInfo(stpManifestUrl, embedUrl, null).then(function (info) {
        info.embedUrl = embedUrl;
        // STP.tracks altyazilari master playlist'in EXT-X-MEDIA izlerine ekle
        var subs = info.subtitles || [];
        for (var i = 0; i < (stp.tracks || []).length; i++) {
          var t = stp.tracks[i];
          var tUrl = t.file ? resolveUrl(embedUrl, t.file) : null;
          if (!tUrl) continue;
          var dup = false;
          for (var k = 0; k < subs.length; k++) {
            if (subs[k].url === tUrl) { dup = true; break; }
          }
          if (!dup) subs.push({ url: tUrl, lang: 'tr', label: t.label || 'Altyazi' });
        }
        info.subtitles = subs;
        return info;
      });
    }

    // 2) eski yol: SPG.cerceve inner iframe -> fastplay FSP.stream
    var innerUrl = decodeSpgCerceve(embHtml);
    if (!innerUrl) {
      // 3) yedek: embed sayfasinda dogrudan medya adresi olabilir
      var direct = extractMediaUrls(embHtml, embedUrl);
      if (direct.length) {
        return { embedUrl: embedUrl, manifest: direct[0], variants: [], subtitles: [], isMaster: false, quality: 'HLS' };
      }
      throw new Error('Embed ic iframe ve STP.stream cozulemedi');
    }
    return rawGet(innerUrl, { referer: embedUrl, extraHeaders: { __mobileUA: true } }).then(function (r) {
      if (r.status !== 200) throw new Error('Fastplay HTTP ' + r.status);
      var fp = r.body;
      var spMatch = /"sp"\s*:\s*"([a-f0-9]*)"/i.exec(fp);
      var spTMatch = /"spT"\s*:\s*(\d+)/i.exec(fp);
      var fspIdx = fp.indexOf('window.FSP');
      if (fspIdx === -1) throw new Error('FSP yapilandirmasi bulunamadi');
      var fspChunk = fp.substring(fspIdx, fspIdx + 3000);
      var streamMatch = /stream\s*:\s*['"]([^'"]+)['"]/i.exec(fspChunk);
      if (!streamMatch) throw new Error('FSP.stream bulunamadi');

      var manifestUrl = resolveUrl(innerUrl, streamMatch[1]);

      return fetchPlaylistInfo(manifestUrl, innerUrl, { sp: spMatch, spT: spTMatch }).then(function (info) {
        info.embedUrl = embedUrl;
        info.innerUrl = innerUrl;
        return info;
      });
    });
  });
}

/** partKey -> okunur etiket. */
function partLabel(partKey) {
  var k = String(partKey || '').toLowerCase();
  if (k.indexOf('dublaj') !== -1) return 'Türkçe Dublaj';
  if (k.indexOf('altyazi') !== -1 || k.indexOf('altyaz') !== -1) return 'Türkçe Altyazı';
  if (k) return k.charAt(0).toUpperCase() + k.substring(1);
  return 'SetPlay';
}

/**
 * Bir sayfa (film/bolum) uzerindeki tum kaynaklari akislara cevirir.
 * 1) videoAjax (ajaxurl+nonce) + player secenekleri cikarilir
 * 2) her secenek icin admin-ajax get_video_url -> embed
 * 3) embed zinciri -> master manifest
 */
function pageToStreams(html, pageUrl, mediaTitle, logPrefix) {
  var videoAjax = extractVideoAjax(html);
  var options = extractPlayerOptions(html);
  if (!videoAjax) {
    console.log(logPrefix + ' videoAjax bulunamadi: ' + pageUrl);
    return Promise.resolve([]);
  }
  if (!options.length) {
    console.log(logPrefix + ' oynatici secenegi bulunamadi: ' + pageUrl);
    return Promise.resolve([]);
  }

  var tasks = [];
  for (var i = 0; i < options.length && i < 6; i++) {
    (function (opt, idx) {
      tasks.push(
        ajaxGetVideoUrl(videoAjax.ajaxurl, videoAjax.nonce, opt.postId, opt.playerName, opt.partKey, pageUrl)
          .then(function (embedUrl) {
            console.log(logPrefix + ' kaynak ' + (idx + 1) + ' [' + partLabel(opt.partKey) + '] embed: ' + embedUrl);
            return resolveEmbedChain(embedUrl);
          })
          .then(function (info) {
            return { opt: opt, info: info };
          })
          .catch(function (err) {
            console.log(logPrefix + ' kaynak ' + (idx + 1) + ' [' + partLabel(opt.partKey) + '] cozulemedi: ' + (err && err.message ? err.message : err));
            return null;
          })
      );
    })(options[i], i);
  }

  return Promise.all(tasks).then(function (results) {
    var streams = [];
    for (var r = 0; r < results.length; r++) {
      var res = results[r];
      if (!res || !res.info || !res.info.manifest) continue;
      var info = res.info;
      var subs = [];
      for (var s = 0; s < (info.subtitles || []).length; s++) {
        var st = info.subtitles[s];
        if (st.url) subs.push({ url: st.url, lang: st.lang || 'tr', label: st.label || 'Altyazi' });
      }
      var suffix = partLabel(res.opt.partKey);
      var headers = {
        'User-Agent': MOBILE_UA,
        'Referer': info.innerUrl || info.embedUrl,
        'Accept': '*/*',
      };
      if (info.xsp) headers['X-Sp'] = info.xsp;
      streams.push({
        name: '⌜ HDFilmCehennemi ⌟ | ' + suffix + ' | HLS | ' + (info.quality || 'auto'),
        title: mediaTitle + (res.opt.partKey ? ' (' + suffix + ')' : ''),
        url: info.manifest,
        quality: info.quality || 'auto',
        size: 'Unknown',
        headers: headers,
        subtitles: subs,
      });
    }
    return streams;
  });
}

// ==========================================================================================
// 8) Dizi sayfasi: sezon/bolum listesi
// ==========================================================================================

/**
 * Dizi sayfasindaki bolum linklerini cikarir:
 *   /bolum/<slug>-<sezon>-sezon-<bolum>-bolum.../
 *   /dizi/<slug>/sezon-<n>/bolum-<m>/
 */
function extractEpisodes(html) {
  var seasons = {};
  var re = /href=["']([^"']*?-(\d+)-sezon-(\d+)-bolum[^"']*)["']/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var season = toInt(m[2]);
    var episode = toInt(m[3]);
    if (!season || !episode) continue;
    if (!seasons[season]) seasons[season] = { season: season, episodes: [] };
    var exists = false;
    for (var i = 0; i < seasons[season].episodes.length; i++) {
      if (seasons[season].episodes[i].number === episode) { exists = true; break; }
    }
    if (!exists) seasons[season].episodes.push({ number: episode, url: m[1] });
  }
  var re2 = /href=["']([^"']*\/sezon-(\d+)\/bolum-(\d+)[^"']*)["']/gi;
  while ((m = re2.exec(html)) !== null) {
    var s2 = toInt(m[2]);
    var e2 = toInt(m[3]);
    if (!s2 || !e2) continue;
    if (!seasons[s2]) seasons[s2] = { season: s2, episodes: [] };
    var exists2 = false;
    for (var j = 0; j < seasons[s2].episodes.length; j++) {
      if (seasons[s2].episodes[j].number === e2) { exists2 = true; break; }
    }
    if (!exists2) seasons[s2].episodes.push({ number: e2, url: m[1] });
  }
  var out = [];
  for (var k in seasons) {
    if (Object.prototype.hasOwnProperty.call(seasons, k)) {
      seasons[k].episodes.sort(function (a, b) { return a.number - b.number; });
      out.push(seasons[k]);
    }
  }
  out.sort(function (a, b) { return a.season - b.season; });
  return out;
}

// ==========================================================================================
// 9) getStreams ana girisi
// ==========================================================================================

/** TMDB/IMDB kimligini HDFilmCehennemi film/bolum sayfasindaki akislara cevirir. */
function getStreams(id, mediaType, season, episode) {
  if (mediaType !== 'tv' && mediaType !== 'movie' && mediaType !== 'anime') return Promise.resolve([]);

  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[HDFilmCehennemi][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  return resolveSiteCard(id, mediaType).then(function (card) {
    console.log(logPrefix + ' eslesme { url: ' + card.url + ', title: ' + card.title + ', tur: ' + card.kind + ' }');
    var mediaTitle = card.title || '';

    if (card.kind === 'movie') {
      return getPage(card.url, { referer: activeHost + '/' }).then(function (html) {
        return pageToStreams(html, card.url, mediaTitle, logPrefix);
      });
    }

    // Dizi: bolum sayfasini bul
    var s = toInt(season) || 1;
    var e = toInt(episode) || 1;
    var epTitle = mediaTitle + ' S' + s + 'E' + (e < 10 ? '0' + e : e);
    return getPage(card.url, { referer: activeHost + '/' }).then(function (seriesHtml) {
      var seasons = extractEpisodes(seriesHtml);
      var target = null;
      // 1) S/E birebir -> 2) S1 + E -> 3) herhangi sezon + E -> 4) ilk bolum
      for (var i = 0; i < seasons.length && !target; i++) {
        if (seasons[i].season !== s) continue;
        for (var j = 0; j < seasons[i].episodes.length; j++) {
          if (seasons[i].episodes[j].number === e) { target = seasons[i].episodes[j]; break; }
        }
      }
      if (!target) {
        for (var k = 0; k < seasons.length && !target; k++) {
          if (seasons[k].season !== 1) continue;
          for (var l = 0; l < seasons[k].episodes.length; l++) {
            if (seasons[k].episodes[l].number === e) { target = seasons[k].episodes[l]; break; }
          }
        }
      }
      if (!target) {
        for (var a = 0; a < seasons.length && !target; a++) {
          for (var b = 0; b < seasons[a].episodes.length; b++) {
            if (seasons[a].episodes[b].number === e) { target = seasons[a].episodes[b]; break; }
          }
        }
      }
      if (!target && seasons.length && seasons[0].episodes.length) {
        target = seasons[0].episodes[0];
      }
      if (!target) {
        console.log(logPrefix + ' bolum bulunamadi (S' + s + 'E' + e + ')');
        return [];
      }
      var epUrl = resolveUrl(card.url, target.url);
      console.log(logPrefix + ' bolum sayfasi: ' + epUrl);
      return getPage(epUrl, { referer: card.url }).then(function (epHtml) {
        return pageToStreams(epHtml, epUrl, epTitle, logPrefix);
      });
    });
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

module.exports = { getStreams: getStreams };

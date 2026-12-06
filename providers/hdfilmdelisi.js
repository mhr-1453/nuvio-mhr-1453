// ==========================================================================================
// HDFilmDelisi Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: hdfilmdelisi-scraper.js (tek dosya Node CLI scraper) Nuvio sozlesmesine
// cevirilmistir. Vixolity cozumleyicisi FilmIzyon eklentisiyle ayni altyapiyi kullanir
// (pl.vixolity.com obfuscate payload'u birebir ayni bicimdedir).
//
// Site : https://hdfilmdelisi1.com  (Next.js App Router RSC + Tailwind, Turkce)
//
// AKIS HARITASI
//   GET /api/search?q=<q> ........................................ site aramasi (JSON; slug + baslik + yil)
//   GET /film/<slug> ............................................. film detayi (RSC flight: sources[])
//   GET /dizi/<slug> ............................................. dizi detayi (RSC flight: sezonlar[])
//   GET /dizi/<slug>/sezon-<s>/bolum-<e> .......................... bolum detayi (RSC flight: sources[])
//   sources[].url = https://pl.vixolity.com/<token> .............. oynatici embed (token = 3 kat base64(videoId))
//   embed sayfasi obfuscate IIFE ................................. var AYAR = { kaynak: master m3u8, videoId, ... }
//   GET <kaynak = https://ha.vixolity.com/vs/<videoId>> .......... HLS8 master playlist
//       videoId (film)  : tt... (IMDb id) | (bolum) : tt.../s<n>/e<m>
//   Segmentler CDN'de .jpg/.gif uzantisiyla maskelenir (icerik MPEG-TS); altyazilar
//   master playlist'te #EXT-X-MEDIA TYPE=SUBTITLES (/vtt/<videoId>/sub_tr.gif) olarak gelir.
//
// v1.0.1 (2026-12-05): /api/search ucu nginx tarafindan 403 ile kapatildi (tum
//   yontemlerde ayni). Arama icin sitemap yedegi eklendi: sitemap.xml indeksi ->
//   /sitemap/films/* + /sitemap/series/* kataloglari (bellekte tutulur) -> slug
//   puanlama (birebir / icerme / dice benzerligi) -> en iyi 5 adayin detay sayfasi
//   cekilip JSON-LD (name + alternateName + datePublished) ile dogrulanir. Boylece
//   yil kapisi ve ad eslesme kurallari sitemap yolunda da gecerli kalir.
//
// v1.0.2 (2026-12-06): "kaynak bulunamadi" durumlarina karsi saglamlasitirma:
//   - Katalog yuklemesinde tek bir sitemap sayfasi dusse bile katalog kismen yuklenir
//     (once tek hata tum katalogu bosaltiyordu).
//   - Sitemap yolu: detay sayfasi dogrulamasi (JSON-LD) hicbir adayi onaylamazsa en
//     yuksek puanli aday (puan >= 80) dogrulamadan kullanilir (sitemap bayat/degismis
//     sayfa durumlarinda bos sonuc yerine akis sansi).
//   - /api/search bir kez 403 alinca sonraki aramalarda o olu uca istek atilmaz
//     (cihazda gereksiz gecikmeyi onler).
//   - Son sans: sitemap'te olmayan yeni icerik icin ad'den slug tahmin edilip
//     /film/<slug> ya da /dizi/<slug> sayfasi dogrudan denenir (JSON-LD adi
//     benzerlik kontrolunden gecer).
//
// NUVIO SOZLESMESI: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//
// HAYATA GERCEK ORTAMDA (Hermes): async/await YOK — tamami Promise zinciri, ES5 tarzidir.
// Buffer/atob yok: saf JS b64/hex/utf8 cozuculer kullanilir (FilmIzyon eklentisiyle ayni).
// ==========================================================================================

var BASE_URL = 'https://hdfilmdelisi1.com';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var NL = String.fromCharCode(10);   // satir sonu
var CR = String.fromCharCode(13);   // satir basi
var TAB = String.fromCharCode(9);   // tab
var BS = String.fromCharCode(92);   // ters bolu (escape karakteri)
var WS = ' ' + NL + CR + TAB;       // bosluk sinifi icerigi
var WSCLASS = '[' + WS + ']';       // regex bosluk sinifi

function decodeEntities(s) {
  var out = String(s || '');
  var pairs = [
    ['&nbsp;', ' '], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'],
    ['&quot;', DQ], ['&#39;', APOS], ['&#039;', APOS],
    ['&rsquo;', String.fromCharCode(8217)], ['&lsquo;', String.fromCharCode(8216)],
    ['&mdash;', String.fromCharCode(8212)], ['&ndash;', String.fromCharCode(8211)],
    ['&ccedil;', 'c'], ['&uuml;', 'u'], ['&ouml;', 'o'],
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
  var tagRe = new RegExp('<[^>]+>', 'g');
  t = t.replace(tagRe, ' ');
  return decodeEntities(t.replace(new RegExp('[ ' + WS + ']+', 'g'), ' ')).trim();
}

function toInt(v) {
  var n = parseInt(String(v || '').replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

// --- Saf kod cozuculer (Hermes icin Buffer/atob yerine) ---------------------------------

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function () {
  for (var i = 0; i < B64_ALPHABET.length; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
})();

/** Base64 metni -> bayt dizisi (ilk '=' dolgusunda durur; Buffer davranisiyla ayni). */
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

/** Hex metni -> bayt dizisi. */
function hexToBytes(hex) {
  var out = [];
  var s = String(hex || '');
  for (var i = 0; i + 1 < s.length; i += 2) {
    out.push(parseInt(s.substring(i, i + 2), 16));
  }
  return out;
}

/** Bayt dizisi -> latin1 metin (charCode = bayt degeri). */
function bytesToLatin1(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/** Bayt dizisini UTF-8 olarak cozer (4 baytli karakterler dahil). */
function utf8Decode(bytes) {
  var out = '';
  var i = 0;
  while (i < bytes.length) {
    var b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
    } else if (b < 0xE0) {
      out += String.fromCharCode(((b & 0x1F) << 6) | ((bytes[i + 1] || 0) & 0x3F));
      i += 2;
    } else if (b < 0xF0) {
      out += String.fromCharCode(((b & 0x0F) << 12) | ((bytes[i + 1] || 0) & 0x3F) << 6 | ((bytes[i + 2] || 0) & 0x3F));
      i += 3;
    } else {
      var cp = ((b & 0x07) << 18) | ((bytes[i + 1] || 0) & 0x3F) << 12 | ((bytes[i + 2] || 0) & 0x3F) << 6 | ((bytes[i + 3] || 0) & 0x3F);
      cp -= 0x10000;
      out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
      i += 4;
    }
  }
  return out;
}

function reverseString(s) {
  var out = '';
  for (var i = s.length - 1; i >= 0; i--) out += s.charAt(i);
  return out;
}

/** Verilen '{' konumundan eslesen '}' konumu (string kacislerine duyarli). */
function matchBrace(text, openIndex) {
  var depth = 0;
  var inStr = null;
  for (var i = openIndex; i < text.length; i++) {
    var c = text.charAt(i);
    if (inStr) {
      if (c === BS) {
        i++;
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === DQ || c === APOS) {
      inStr = c;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function jsonLooseParse(raw) {
  try {
    return JSON.parse(raw);
  } catch (e1) {
    var fixed = raw.replace(new RegExp(',([' + WS + ']*(?:[}]|]))', 'g'), '$1');
    try {
      return JSON.parse(fixed);
    } catch (e2) {
      return null;
    }
  }
}

// --- Baslik eslestirme yardimcilari ------------------------------------------------------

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

// ==========================================================================================
// 2) HTTP KATMANI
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
    'Cache-Control': 'no-cache',
    'Referer': referer || BASE_URL + '/',
  };
}

/** Tum istekler buradan gecer; 5xx/ag hatasinda 2 kez yeniden dener. */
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
        return { status: res.status, body: body };
      });
    });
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

// ==========================================================================================
// 3) RSC (Next.js flight) PAYLOAD COZUMLEME
// ==========================================================================================

/**
 * HTML'deki self.__next_f.push([1,"..."]) dizelerini birlestirip tek metne cevirir.
 * Her dize JS string literal'idir: JSON.parse ile acilir, bozukysa elle cozulur.
 */
function extractFlight(html) {
  var out = [];
  var needle = 'self.__next_f.push(';
  var i = 0;
  while (true) {
    i = html.indexOf(needle, i);
    if (i === -1) break;
    var j = i + needle.length;
    while (j < html.length && WS.indexOf(html.charAt(j)) !== -1) j++;
    if (html.charAt(j) !== '[') { i = j; continue; }
    j++;
    while (j < html.length && WS.indexOf(html.charAt(j)) !== -1) j++;
    while (j < html.length && html.charAt(j) >= '0' && html.charAt(j) <= '9') j++;
    while (j < html.length && WS.indexOf(html.charAt(j)) !== -1) j++;
    if (html.charAt(j) !== ',') { i = j; continue; }
    j++;
    while (j < html.length && WS.indexOf(html.charAt(j)) !== -1) j++;
    if (html.charAt(j) !== DQ) { i = j; continue; }
    var k = j + 1;
    var raw = '';
    while (k < html.length) {
      var c = html.charAt(k);
      if (c === BS) { raw += html.charAt(k) + (html.charAt(k + 1) || ''); k += 2; continue; }
      if (c === DQ) break;
      raw += c;
      k++;
    }
    var str;
    try {
      str = JSON.parse(DQ + raw + DQ);
    } catch (e) {
      str = raw
        .replace(/\\n/g, NL).replace(/\\t/g, TAB)
        .replace(/\\"/g, DQ).replace(/\\'/g, APOS)
        .replace(/\\\\/g, BS)
        .replace(new RegExp('\\\\u([0-9a-fA-F]{4})', 'g'), function (m2, h) {
          return String.fromCharCode(parseInt(h, 16));
        });
    }
    out.push(str);
    i = k;
  }
  return out.join('');
}

/**
 * Flight metninden "<key>: <deger>" cikarir (string-kacislerine duyarli suslu/koseli
 * parantez esleme ile). Deger nesne/dizi olarak doner; olamazsa ham metin.
 */
function flightValue(buf, key) {
  var re = new RegExp('"' + key + '"\\s*:');
  var m = re.exec(buf);
  if (!m) return undefined;
  var i = m.index + m[0].length;
  while (i < buf.length && WS.indexOf(buf.charAt(i)) !== -1) i++;
  var open = buf.charAt(i);
  if (open !== '{' && open !== '[') {
    var j = i;
    while (j < buf.length && ',}]'.indexOf(buf.charAt(j)) === -1) j++;
    var scalar = buf.substring(i, j);
    if (scalar.charAt(0) === DQ && scalar.charAt(scalar.length - 1) === DQ) {
      scalar = scalar.substring(1, scalar.length - 1);
    }
    return scalar;
  }
  var close = open === '{' ? '}' : ']';
  var depth = 0;
  var inStr = false;
  var esc = false;
  for (var k = i; k < buf.length; k++) {
    var c = buf.charAt(k);
    if (inStr) {
      if (esc) esc = false;
      else if (c === BS) esc = true;
      else if (c === DQ) inStr = false;
    } else {
      if (c === DQ) inStr = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          var raw = buf.substring(i, k + 1);
          var parsed = jsonLooseParse(raw);
          return (typeof parsed !== 'undefined' && parsed !== null) ? parsed : raw;
        }
      }
    }
  }
  return undefined;
}

// ==========================================================================================
// 4) VIXOLITY OYNATICI COZUMLEME
// ==========================================================================================

/**
 * pl.vixolity embed token'ini videoId'ye cevirir: token = b64(b64(b64(videoId))).
 * Film: "tt33764258" | Bolum: "tt0903747/s1/e01"
 */
function decodeEmbedToken(token) {
  var s = String(token || '').trim();
  for (var i = 0; i < 3; i++) {
    s = bytesToLatin1(b64Decode(s));
  }
  s = s.trim();
  if (/^tt[0-9]+(\/s[0-9]+\/e[0-9]+)?$/.test(s)) return s;
  return null;
}

/**
 * Vixolity embed sayfasindaki obfuscate script'i cozer (FilmIzyon ile ayni duzen):
 * hex -> ters -> base64 -> latin1 -> karakter offset -> base64 -> UTF-8 kaynak kod
 * Kaynak icinde var AYAR = { kaynak, videoId, ... } bulunur.
 */
function decodeVixolityPayload(html) {
  var re = new RegExp('[}][)][(][' + WS + ']*[' + APOS + ']([0-9a-fA-F]+)[' + APOS + ']' +
    '(?:[,][' + WS + ']*[' + APOS + ']?([0-9]+)[' + APOS + ']?)?');
  var m = re.exec(html);
  if (!m) return null;

  var offset = m[2] ? parseInt(m[2], 10) : 0;
  var bytes = hexToBytes(m[1]);
  bytes.reverse();
  var reversed = bytesToLatin1(bytes);
  var stage2 = bytesToLatin1(b64Decode(reversed));
  var stage3 = '';
  for (var i = 0; i < stage2.length; i++) {
    stage3 += String.fromCharCode((stage2.charCodeAt(i) - offset + 256) % 256);
  }
  var source;
  try {
    source = utf8Decode(b64Decode(stage3));
  } catch (e) {
    return null;
  }
  if (!source) return null;

  var ayarIdx = new RegExp('var[' + WS + ']+AYAR[' + WS + ']*[=][' + WS + ']*[{]').exec(source);
  if (!ayarIdx) return { source: source, ayar: null };
  var braceStart = ayarIdx.index + ayarIdx[0].length - 1;
  var braceEnd = matchBrace(source, braceStart);
  if (braceEnd < 0) return { source: source, ayar: null };
  var ayar = jsonLooseParse(source.substring(braceStart, braceEnd + 1));
  return { source: source, ayar: ayar || null };
}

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

function resolveUrl(base, rel) {
  if (!rel) return rel;
  if (rel.indexOf('http://') === 0 || rel.indexOf('https://') === 0) return rel;
  if (rel.indexOf('//') === 0) return 'https:' + rel;
  if (rel.charAt(0) === '/') {
    // kok goreli: sunucu kokune bagla (protocol + host)
    var slash = base.indexOf('/', base.indexOf('://') + 3);
    return (slash === -1 ? base : base.substring(0, slash)) + rel;
  }
  var cut = base.lastIndexOf('/');
  return base.substring(0, cut + 1) + rel;
}

/** Master playlist'i ayristirir: variantlar (kalite) + SUBTITLES izleri. */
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
        url: a.URI ? resolveUrl(url, a.URI) : null,
      };
      if (track.type === 'SUBTITLES' || track.type === 'CLOSED-CAPTIONS') result.subtitles.push(track);
      else if (track.type === 'AUDIO') result.audio.push(track);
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

// ==========================================================================================
// 5) TMDB / Cinemeta meta cozumleme + site eslestirme
// ==========================================================================================

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR';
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
      type: type,
    };
  });
}

/** IMDB id'yi TMDB /find uzerinden Turkce adla cozer (slug eslesmesi icin kritik). */
function fetchTmdbFind(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/find/' + encodeURIComponent(String(id)) + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&external_source=imdb_id';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) return null;
    try {
      var j = JSON.parse(r.body);
      var bucket = (j.movie_results && j.movie_results.length) ? j.movie_results
        : ((j.tv_results && j.tv_results.length) ? j.tv_results : null);
      if (!bucket) return null;
      var it = bucket[0];
      var names = [it.name || it.title];
      if (it.original_name) names.push(it.original_name);
      if (it.original_title) names.push(it.original_title);
      var date = it.first_air_date || it.release_date || '';
      return {
        names: names,
        year: parseInt(String(date).substring(0, 4), 10) || null,
        type: type,
      };
    } catch (e) {
      return null;
    }
  }).catch(function () {
    return null;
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
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

/** Site aramasi: /api/search?q= (JSON). Donus: [{slug,title,originalTitle,year,kind}] */
var _apiSearchBlocked = false; // v1.0.2: 403 bir kez alininca olu uca istek atilmaz

function searchSite(query) {
  if (_apiSearchBlocked) return Promise.resolve([]);
  var url = BASE_URL + '/api/search?q=' + encodeURIComponent(String(query || '').trim());
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status === 403) {
      _apiSearchBlocked = true;
      console.log('[HDFilmDelisi][api] /api/search 403 (engelli); sonraki aramalarda atlanacak');
      return [];
    }
    if (r.status !== 200) return [];
    var j = null;
    try { j = JSON.parse(r.body); } catch (e) { return []; }
    if (!j) return [];
    // API cevabi uc dizidir: results (film), series (dizi), kisiler.
    var buckets = [
      { list: j.results, kind: 'film' },
      { list: j.series, kind: 'series' },
    ];
    var out = [];
    for (var b = 0; b < buckets.length; b++) {
      var raw = buckets[b].list || [];
      for (var i = 0; i < raw.length && out.length < 40; i++) {
        var it = raw[i];
        if (!it || !it.slug) continue;
        out.push({
          slug: it.slug,
          title: it.baslik || it.orijinalBaslik || '',
          originalTitle: it.orijinalBaslik || null,
          year: it.yayinYili ? toInt(it.yayinYili) : null,
          rating: it.imdbPuani || null,
          kind: buckets[b].kind,
          filmUrl: BASE_URL + '/film/' + it.slug,
          seriesUrl: BASE_URL + '/dizi/' + it.slug,
        });
      }
    }
    return out;
  }).catch(function () {
    return [];
  });
}

// --- v1.0.1: sitemap katalog arama yedegi (/api/search kapatildiginda) -------------------

var _catalogPromise = null;

/**
 * Film/dizi slug katalogunu sitemap'ten yukler ve modul seviyesinde cache'ler.
 * sitemap.xml indeksindeki /sitemap/films/* ve /sitemap/series/* sayfalari okunur;
 * indeks okunamazsa dogrudan /1 sayfalari denenir.
 */
function loadCatalog() {
  if (_catalogPromise) return _catalogPromise;
  _catalogPromise = siteGet(BASE_URL + '/sitemap.xml', { accept: 'application/xml,text/xml,*/*' }).then(function (r) {
    var locs = [];
    if (r.status === 200) {
      var re = new RegExp('<loc>([^<]*sitemap/(?:films|series)/[0-9]+)</loc>', 'gi');
      var m;
      while ((m = re.exec(r.body)) !== null) locs.push(m[1]);
    }
    if (!locs.length) {
      locs = [BASE_URL + '/sitemap/films/1', BASE_URL + '/sitemap/series/1'];
    }
    var tasks = [];
    for (var i = 0; i < locs.length; i++) {
      // v1.0.2: tek sayfa dusebilir; hatada o sayfayi atla, katalog kismen yuklensin
      tasks.push(siteGet(locs[i], { accept: 'application/xml,text/xml,*/*' }).catch(function () {
        return { status: 0, body: '' };
      }));
    }
    return Promise.all(tasks).then(function (results) {
      var catalog = { film: [], series: [] };
      for (var k = 0; k < results.length; k++) {
        if (results[k].status !== 200) continue;
        var kind = locs[k].indexOf('/films/') !== -1 ? 'film' : 'series';
        var cre = new RegExp('<loc>https?://[^<]*?/(film|dizi)/([a-z0-9-]+)</loc>', 'gi');
        var cm;
        while ((cm = cre.exec(results[k].body)) !== null) {
          var bucket = (cm[1] === 'film') ? catalog.film : catalog.series;
          if (bucket.indexOf(cm[2]) === -1) bucket.push(cm[2]);
        }
      }
      console.log('[HDFilmDelisi][sitemap] katalog yuklendi: film=' + catalog.film.length + ' dizi=' + catalog.series.length);
      return catalog;
    });
  }).catch(function () {
    _catalogPromise = null; // sonraki cagride yeniden dene
    return { film: [], series: [] };
  });
  return _catalogPromise;
}

/** Slug'i aday adlara karsi puanlar: birebir 100, icerme 80-85, dice >= 60 -> sim*0.9. */
function scoreSlug(slug, names) {
  var slugNorm = normalizeForCompare(String(slug || '').replace(/-/g, ' '));
  if (!slugNorm) return 0;
  var best = 0;
  for (var i = 0; i < names.length; i++) {
    if (!names[i]) continue;
    var nb = normalizeForCompare(names[i]);
    if (!nb) continue;
    if (slugNorm === nb) return 100;
    var s = 0;
    if (nb.length >= 6 && slugNorm.indexOf(nb) !== -1) s = 85;
    else if (slugNorm.length >= 6 && nb.indexOf(slugNorm) !== -1) s = 80;
    else {
      var sim = diceSimilarity(slugNorm, nb);
      if (sim >= 60) s = Math.round(sim * 0.9);
    }
    if (s > best) best = s;
  }
  return best;
}

/** HTML'deki JSON-LD blogunu bulur (name + tarih alanı iceren ilk kayit).
 * Not: script etiketinde id oncelikli olabilir (<script id="jsonld-movie" type=...>),
 * bu yuzden type attribute'unun sirasina bagli olmadan 'application/ld+json' aranir. */
function extractJsonLd(html) {
  var needle = 'application/ld+json';
  var i = 0;
  while (true) {
    i = html.indexOf(needle, i);
    if (i === -1) return null;
    var open = html.indexOf('{', i);
    if (open === -1) return null;
    var close = matchBrace(html, open);
    if (close === -1) return null;
    var j = jsonLooseParse(html.substring(open, close + 1));
    i = close;
    if (j && j.name && (j.datePublished || j.releaseDate || j.startDate)) return j;
  }
}

/** Aday slugi detay sayfasindan dogrular (JSON-LD ad + yil). Eslesme karti veya null. */
function verifySitemapCandidate(kind, slug) {
  var url = (kind === 'film' ? BASE_URL + '/film/' : BASE_URL + '/dizi/') + slug;
  return getPage(url, { referer: BASE_URL + '/' }).then(function (html) {
    var ld = extractJsonLd(html);
    if (!ld || !ld.name) return null;
    return {
      slug: slug,
      title: ld.name,
      originalTitle: ld.alternateName || null,
      year: ld.datePublished ? toInt(ld.datePublished) : null,
      rating: null,
      kind: kind,
      filmUrl: BASE_URL + '/film/' + slug,
      seriesUrl: BASE_URL + '/dizi/' + slug,
    };
  }).catch(function () {
    return null;
  });
}

/** Slug'i basliga cevirir (kizilcik-serbeti -> Kizilcik Serbeti). */
function slugToTitle(slug) {
  return String(slug || '').replace(/-/g, ' ').replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
}

/** Ad'den ASCII slug tahmini: "Kizilcik Serbeti" -> kizilcik-serbeti. */
function slugFromName(name) {
  var s = normalizeTitle(String(name || ''));
  s = s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || null;
}

/**
 * v1.0.2 son sans: sitemap bayat olabilir; ad'den slug tahmin edilip detay sayfasi
 * dogrudan denenir. Sayfadaki JSON-LD adi aday adlarla benzerlik kontrolunden gecer.
 * Donus: kart veya null.
 */
function probeDirectSlug(kind, slug, names) {
  var url = (kind === 'film' ? BASE_URL + '/film/' : BASE_URL + '/dizi/') + slug;
  return getPage(url, { referer: BASE_URL + '/' }).then(function (html) {
    var ld = extractJsonLd(html);
    if (!ld || !ld.name) return null;
    var best = 0;
    for (var i = 0; i < names.length; i++) {
      if (!names[i]) continue;
      var s1 = diceSimilarity(ld.name, names[i]);
      if (s1 > best) best = s1;
      if (ld.alternateName) {
        var s2 = diceSimilarity(ld.alternateName, names[i]);
        if (s2 > best) best = s2;
      }
    }
    if (best < 60) return null;
    console.log('[HDFilmDelisi][slug] dogrudan slug sondasi vurdu: ' + kind + '/' + slug + ' (benzerlik ' + best + ')');
    return {
      slug: slug,
      title: ld.name,
      originalTitle: ld.alternateName || null,
      year: ld.datePublished ? toInt(ld.datePublished) : null,
      rating: null,
      kind: kind,
      filmUrl: BASE_URL + '/film/' + slug,
      seriesUrl: BASE_URL + '/dizi/' + slug,
    };
  }).catch(function () {
    return null;
  });
}

/** Tum adlarin slug tahminlerini sirayla dener (en fazla 2 ad x 2 tur = 4 istek). */
function probeDirectNames(names, wantType) {
  var kinds = wantType === 'movie' ? ['film', 'series'] : ['series', 'film'];
  var chain = Promise.resolve(null);
  for (var i = 0; i < names.length && i < 2; i++) {
    (function (name) {
      var slug = slugFromName(name);
      if (!slug) return;
      for (var k = 0; k < kinds.length; k++) {
        (function (kind) {
          chain = chain.then(function (found) {
            if (found) return found;
            return probeDirectSlug(kind, slug, names);
          });
        })(kinds[k]);
      }
    })(names[i]);
  }
  return chain;
}

/**
 * Sitemap katalog aramasi: slug puanlama + en iyi 5 adayin sayfa dogrulamasi.
 * Donus pickBestItem'a uyumlu kart listesi (yil kapisi burada uygulanmaz;
 * dogrulamada gercek yil geldigi icin cagrı tarafinda pickBestItem uygular).
 */
function searchSitemap(names, wantType) {
  return loadCatalog().then(function (catalog) {
    var pools = [];
    if (wantType === 'movie') {
      pools.push({ kind: 'film', list: catalog.film });
    } else {
      pools.push({ kind: 'series', list: catalog.series });
      pools.push({ kind: 'film', list: catalog.film });
    }
    var scored = [];
    for (var p = 0; p < pools.length; p++) {
      for (var i = 0; i < pools[p].list.length; i++) {
        var sc = scoreSlug(pools[p].list[i], names);
        if (sc >= 60) scored.push({ slug: pools[p].list[i], kind: pools[p].kind, score: sc });
      }
    }
    scored.sort(function (a, b) { return b.score - a.score; });
    var seen = {};
    var top = [];
    for (var s = 0; s < scored.length && top.length < 5; s++) {
      var key = scored[s].kind + ':' + scored[s].slug;
      if (seen[key]) continue;
      seen[key] = true;
      top.push(scored[s]);
    }
    console.log('[HDFilmDelisi][sitemap] puanlanan aday: ' + scored.length + ', dogrulanacak: ' + top.length);
    var tasks = [];
    for (var t = 0; t < top.length; t++) {
      (function (cand) {
        tasks.push(verifySitemapCandidate(cand.kind, cand.slug));
      })(top[t]);
    }
    return Promise.all(tasks).then(function (items) {
      var valid = [];
      for (var v = 0; v < items.length; v++) {
        if (items[v]) valid.push(items[v]);
      }
      // v1.0.2: dogrulama hicbir adayi onaylamazsa en iyi aday dogrulanmadan kullanilsin
      // (detay sayfasi JSON-LD'si degistiginde/yarim yuklendiginde bos donmesin)
      if (!valid.length && top.length && top[0].score >= 80) {
        console.log('[HDFilmDelisi][sitemap] dogrulama basarisiz; en iyi aday dogrulanmadan kullaniliyor: ' + top[0].slug);
        valid.push({
          slug: top[0].slug,
          title: slugToTitle(top[0].slug),
          originalTitle: null,
          year: null,
          rating: null,
          kind: top[0].kind,
          filmUrl: BASE_URL + '/film/' + top[0].slug,
          seriesUrl: BASE_URL + '/dizi/' + top[0].slug,
        });
      }
      return valid;
    });
  });
}

/** Iki normalize edilmis adin ortak baslangic uzunlugu. */
function commonPrefixLen(a, b) {
  var n = Math.min(a.length, b.length);
  var p = 0;
  while (p < n && a.charAt(p) === b.charAt(p)) p++;
  return p;
}

/**
 * Arama sonucu icinden en iyi eslesmeyi secer (ad benzerligi + yil).
 * KAYNAK KARISIKLIGI KORUMASI:
 *  - Sonuc yili ile hedef yil farki 1 yildan fazlaysa aday tamamen elenir.
 *  - Yil farki tam 1 olan adaylarda gevsek (dice) eslesme kullanilmaz,
 *    yalnizca birebir ad eslesmesi kabul edilir.
 *  - Ad dili farkliligi icin: >= 10 karakter ortak on ek yalnizca birebir yil
 *    eslesmesinde kabul edilir.
 *  - Hicbir aday emin sekilde eslesmezse null doner (akis vermemek iyidir).
 */
function pickBestItem(items, names, year, wantType) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (!it || !it.title || !it.slug) continue;
    var itYear = parseInt(it.year, 10);
    var yearKnown = !!year && !isNaN(itYear);
    if (yearKnown && Math.abs(itYear - year) > 1) continue;
    var score = 0;
    var itNorm = normalizeForCompare(it.title);
    var origNorm = it.originalTitle ? normalizeForCompare(it.originalTitle) : '';
    for (var j = 0; j < names.length; j++) {
      if (!names[j]) continue;
      var nb = normalizeForCompare(names[j]);
      var eq = itNorm === nb || (origNorm && origNorm === nb);
      // Ad dili farkliligi: uzun ortak on ek yalnizca birebir yilde guvenli
      var pfxOk = commonPrefixLen(itNorm, nb) >= 10 && (!yearKnown || itYear === year);
      var sim = (yearKnown && itYear !== year) ? 0 : diceSimilarity(it.title, names[j]);
      var cand;
      if (eq) cand = 85;
      else if (pfxOk) cand = Math.max(75, sim * 0.85);
      else cand = sim * 0.85;
      if (cand > score) score = cand;
    }
    if (score === 0) continue;
    if (yearKnown) score += (itYear === year) ? 15 : 8;
    if (wantType === 'movie' && it.kind === 'film') score += 5;
    if (wantType === 'tv' && it.kind === 'series') score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 60 ? best : null;
}

/** TMDB/IMDB kimligini HDFilmDelisi kartina cevirir (arama + benzerlik + yil). */
function resolveSiteCard(id, mediaType) {
  var isImdb = typeof id === 'string' && String(id).indexOf('tt') === 0;
  var wantTypeHint = mediaType === 'movie' ? 'movie' : 'tv';
  // IMDB id: Cinemeta (Ingilizce ad) + TMDB find (Turkce ad) birlestirilir; site
  // sluglari Turkce basliklardan turetildigi icin Turkce ad once gelir.
  var metaTask = isImdb
    ? fetchCinemetaMeta(id, mediaType || 'tv').then(function (meta) {
        return fetchTmdbFind(id, wantTypeHint).then(function (tm) {
          if (tm && tm.names.length) {
            var merged = tm.names.slice();
            for (var i = 0; i < meta.names.length; i++) {
              if (meta.names[i] && merged.indexOf(meta.names[i]) === -1) merged.push(meta.names[i]);
            }
            meta.names = merged;
            if (!meta.year && tm.year) meta.year = tm.year;
          }
          return meta;
        }).catch(function () {
          return meta;
        });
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
        // Tum adlar tukendi: sitemap yedegini son sans olarak dene
        return searchSitemap(names, wantType).then(function (items) {
          var fb = pickBestItem(items, names, meta.year, wantType);
          if (fb) return fb;
          // v1.0.2 son sans: sitemap'te olmayan yeni icerik icin slug'i tahmin et
          return probeDirectNames(names, wantType).then(function (direct) {
            if (!direct) throw new Error('HDFilmDelisi uzerinde bulunamadi: ' + names.join(' / '));
            return direct;
          });
        });
      }
      var query = names[tryIndex++];
      return searchSite(query).then(function (items) {
        var match = pickBestItem(items, names, meta.year, wantType);
        if (match) return match;
        // API bos/engelli (403 vb.): sitemap katalog yedegi
        return searchSitemap(names, wantType).then(function (sItems) {
          var sMatch = pickBestItem(sItems, names, meta.year, wantType);
          if (sMatch) return sMatch;
          return tryNext();
        });
      });
    }
    return tryNext();
  });
}

// ==========================================================================================
// 6) Sayfa kaynak cikarma (RSC flight sources[] + iframe yedegi)
// ==========================================================================================

/** Sayfadaki oynatici kaynaklarini dondurur: [{key,title,url}] (yalniz vixolity embedler). */
function extractEmbedSources(html) {
  var flight = extractFlight(html);
  var raw = flightValue(flight, 'sources');
  var out = [];
  if (Object.prototype.toString.call(raw) === '[object Array]') {
    for (var i = 0; i < raw.length; i++) {
      var s = raw[i];
      if (s && s.url) out.push({ key: s.key || null, title: s.title || null, url: s.url });
    }
  }
  if (!out.length) {
    // yedek: sayfadaki tum pl.vixolity iframe'leri
    var re = new RegExp('https?://pl[.]vixolity[.]com/([A-Za-z0-9+/=_-]+)', 'gi');
    var m;
    var seen = {};
    while ((m = re.exec(html)) !== null) {
      var url = 'https://pl.vixolity.com/' + m[1];
      if (seen[url]) continue;
      seen[url] = true;
      out.push({ key: null, title: null, url: url });
    }
  }
  return out;
}

/**
 * Dizi sayfasindaki sezon/bolum listesini cikarir.
 * 1) RSC flight "sezonlar" [{sezonNo, bolumler: [{bolumNo, ad}]}]
 * 2) yedek: /sezon-<n>/bolum-<m> linklerini HTML'den tara
 */
function extractSeasons(html, seriesUrl) {
  var seasons = [];
  var flight = extractFlight(html);
  var raw = flightValue(flight, 'sezonlar');
  if (Object.prototype.toString.call(raw) === '[object Array]' && raw.length) {
    for (var i = 0; i < raw.length; i++) {
      var s = raw[i];
      if (!s || typeof s.sezonNo === 'undefined') continue;
      var eps = [];
      var bl = s.bolumler || [];
      for (var j = 0; j < bl.length; j++) {
        if (typeof bl[j].bolumNo === 'undefined') continue;
        eps.push({ number: toInt(bl[j].bolumNo), title: bl[j].ad || null });
      }
      seasons.push({ season: toInt(s.sezonNo), episodes: eps });
    }
  }
  if (!seasons.length) {
    var re = new RegExp('/sezon-([0-9]+)/bolum-([0-9]+)', 'g');
    var m;
    var map = {};
    while ((m = re.exec(html)) !== null) {
      var sn = toInt(m[1]);
      var en = toInt(m[2]);
      if (!sn || !en) continue;
      if (!map[sn]) {
        map[sn] = { season: sn, episodes: [] };
        seasons.push(map[sn]);
      }
      var exists = false;
      for (var k = 0; k < map[sn].episodes.length; k++) {
        if (map[sn].episodes[k].number === en) { exists = true; break; }
      }
      if (!exists) map[sn].episodes.push({ number: en, title: null });
    }
    seasons.sort(function (a, b) { return a.season - b.season; });
    for (var q = 0; q < seasons.length; q++) seasons[q].episodes.sort(function (a, b) { return a.number - b.number; });
  }
  return seasons;
}

// ==========================================================================================
// 7) Embed -> master m3u8 cozumleme
// ==========================================================================================

/**
 * Tek bir vixolity embed'ini cozer:
 *   1) embed sayfasindaki obfuscate payload -> AYAR.kaynak (master URL)
 *   2) yedek: embed token'ini 3 kat base64'ten cozer -> ha.vixolity.com/vs/<videoId>
 *   3) yedek: sayfada gecen /vs/ adresi
 * Ardindan master playlist'i ceker (gercek UA + referer gerekli) ve ayristirir.
 */
function resolveEmbed(embedUrl) {
  return getPage(embedUrl, { referer: BASE_URL + '/' }).then(function (html) {
    var info = {
      embedUrl: embedUrl,
      videoId: null,
      manifest: null,
      variants: [],
      subtitles: [],
      isMaster: false,
      error: null,
    };
    var decoded = decodeVixolityPayload(html);
    if (decoded && decoded.ayar) {
      info.videoId = decoded.ayar.videoId || null;
      info.manifest = decoded.ayar.kaynak || null;
    }
    if (!info.manifest) {
      // yedek 1: token = b64(b64(b64(videoId))) -> /vs/<videoId> URL'si deterministik
      var tokenRe = new RegExp('vixolity[.]com/([A-Za-z0-9+/=_-]+)', 'i');
      var tm = tokenRe.exec(embedUrl);
      var vid = tm ? decodeEmbedToken(tm[1]) : null;
      if (vid) {
        info.videoId = vid;
        info.manifest = 'https://ha.vixolity.com/vs/' + vid;
      }
    }
    if (!info.manifest) {
      // yedek 2: embed sayfasinda gecen /vs/ adresi
      var directRe = new RegExp('https?://[a-z0-9.-]*vixolity[.]com[/]vs/[a-z0-9/_-]+', 'i');
      var direct = directRe.exec(html);
      if (direct) info.manifest = direct[0];
    }
    if (!info.manifest) {
      info.error = 'Manifest bulunamadi (payload cozulemedi)';
      return info;
    }
    return siteGet(info.manifest, {
      referer: embedUrl,
      accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
    }).then(function (mres) {
      if (mres.status === 200) {
        var pl = parseMasterPlaylist(info.manifest, mres.body);
        info.variants = pl.variants;
        info.subtitles = pl.subtitles;
        info.isMaster = pl.isMaster;
      } else {
        info.error = 'Manifest HTTP ' + mres.status;
      }
      return info;
    });
  }).catch(function (err) {
    return { embedUrl: embedUrl, videoId: null, manifest: null, variants: [], subtitles: [], isMaster: false, error: err && err.message ? err.message : String(err) };
  });
}

// ==========================================================================================
// 8) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

function makeStream(nameSuffix, url, quality, referer, subtitles, title) {
  return {
    name: '⌜ HDFilmDelisi ⌟ | ' + nameSuffix,
    title: title || '',
    url: url,
    quality: quality || 'auto',
    size: 'Unknown',
    headers: {
      'User-Agent': USER_AGENT,
      'Referer': referer || BASE_URL + '/',
    },
    subtitles: subtitles || [],
  };
}

/** Tek bir embed icin cozum gorevi uretir (dongu closure hatasini onler). */
function embedTask(src, idx) {
  return resolveEmbed(src.url).then(function (info) {
    return { info: info, idx: idx, src: src };
  });
}

/** Sayfadaki kaynaklari akislara cevirir (vixolity HLS master + altyazilar). */
function pageToStreams(html, pageUrl, mediaTitle, logPrefix) {
  var sources = extractEmbedSources(html);
  if (!sources.length) {
    console.log(logPrefix + ' oynatici kaynagi bulunamadi: ' + pageUrl);
    return Promise.resolve([]);
  }
  var tasks = [];
  for (var i = 0; i < sources.length; i++) tasks.push(embedTask(sources[i], i));

  return Promise.all(tasks).then(function (results) {
    var streams = [];
    for (var r = 0; r < results.length; r++) {
      var res = results[r];
      var info = res.info;
      if (!info.manifest) {
        console.log(logPrefix + ' kaynak ' + (res.idx + 1) + ' cozulemedi: ' + (info.error || 'bilinmeyen'));
        continue;
      }
      var quality = 'auto';
      var topVariant = (info.variants && info.variants.length) ? info.variants[0] : null;
      if (topVariant && topVariant.height) quality = topVariant.height + 'p';
      else if (info.isMaster) quality = 'auto';
      else quality = 'HLS';
      var subs = [];
      for (var s = 0; s < (info.subtitles || []).length; s++) {
        var st = info.subtitles[s];
        if (st.url) subs.push({ url: st.url, lang: st.lang || 'tr', label: st.label || 'Altyazi' });
      }
      var suffix = (res.src && res.src.title) ? res.src.title : 'Vixolity';
      streams.push(makeStream(suffix + ' | HLS | ' + quality, info.manifest, quality, info.embedUrl, subs, mediaTitle));
    }
    return streams;
  });
}

/** TMDB/IMDB kimligini HDFilmDelisi film/bolum sayfasindaki akislara cevirir. */
function getStreams(id, mediaType, season, episode) {
  if (mediaType !== 'tv' && mediaType !== 'movie' && mediaType !== 'anime') return Promise.resolve([]);

  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[HDFilmDelisi][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  return resolveSiteCard(id, mediaType).then(function (card) {
    console.log(logPrefix + ' eslesme { slug: ' + card.slug + ', title: ' + card.title + ', yil: ' + card.year + ' }');
    var wantType = (mediaType === 'movie') ? 'movie' : 'tv';
    var mediaTitle = card.title || '';

    if (wantType === 'movie') {
      return getPage(card.filmUrl, { referer: BASE_URL + '/' }).then(function (html) {
        return pageToStreams(html, card.filmUrl, mediaTitle, logPrefix);
      });
    }

    // Dizi: bolum URL'sini dogrudan kur; bulunamazsa dizi sayfasindaki sezon
    // listesinden (RSC sezonlar / link yedegi) hedef bolumu turet.
    var s = toInt(season) || 1;
    var e = toInt(episode) || 1;
    var epTitle = mediaTitle + ' S' + s + 'E' + (e < 10 ? '0' + e : e);
    var epUrl = card.seriesUrl.replace(/[/]+$/, '') + '/sezon-' + s + '/bolum-' + e;
    return getPage(epUrl, { referer: BASE_URL + '/' }).then(function (html) {
      return pageToStreams(html, epUrl, epTitle, logPrefix);
    }).catch(function (err) {
      console.log(logPrefix + ' dogrudan bolum URL basarisiz (' + (err && err.message ? err.message : err) + '), dizi sayfasi taranacak');
      return getPage(card.seriesUrl, { referer: BASE_URL + '/' }).then(function (seriesHtml) {
        var seasons = extractSeasons(seriesHtml, card.seriesUrl);
        var target = null;
        // 1) S/E birebir -> 2) S1 + E -> 3) herhangi sezon + E -> 4) ilk bolum
        for (var i = 0; i < seasons.length && !target; i++) {
          if (seasons[i].season !== s) continue;
          for (var j = 0; j < seasons[i].episodes.length; j++) {
            if (seasons[i].episodes[j].number === e) { target = { season: s, number: e }; break; }
          }
        }
        if (!target) {
          for (var k = 0; k < seasons.length && !target; k++) {
            if (seasons[k].season !== 1) continue;
            for (var l = 0; l < seasons[k].episodes.length; l++) {
              if (seasons[k].episodes[l].number === e) { target = { season: 1, number: e }; break; }
            }
          }
        }
        if (!target) {
          for (var m2 = 0; m2 < seasons.length && !target; m2++) {
            for (var n2 = 0; n2 < seasons[m2].episodes.length; n2++) {
              if (seasons[m2].episodes[n2].number === e) { target = { season: seasons[m2].season, number: e }; break; }
            }
          }
        }
        if (!target && seasons.length && seasons[0].episodes.length) {
          target = { season: seasons[0].season, number: seasons[0].episodes[0].number };
        }
        if (!target) {
          console.log(logPrefix + ' bolum bulunamadi (S' + s + 'E' + e + ')');
          return [];
        }
        var url2 = card.seriesUrl.replace(/[/]+$/, '') + '/sezon-' + target.season + '/bolum-' + target.number;
        console.log(logPrefix + ' yedek bolum URL kullaniliyor: ' + url2);
        return getPage(url2, { referer: BASE_URL + '/' }).then(function (html2) {
          return pageToStreams(html2, url2, mediaTitle + ' S' + target.season + 'E' + target.number, logPrefix);
        });
      });
    });
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

module.exports = { getStreams: getStreams };

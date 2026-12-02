// ==========================================================================================
// Anizium Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: anizium-scraper.js (tek dosya Node scraper, v3) Nuvio saglayici
// bicimine cevirilmistir (ES5 + Promise zinciri, Hermes uyumlu).
//
// Site  : anizium.co (TR dublaj / 4K anime ve film platformu, Laravel/Blade SPA)
// API   : api.anizium.de + api.anizium.online + api.anizium.co (Cloudflare WAF,
//         host yedeklemesi)
// Tur   : Anime, dizi, film (Turkce)
//
// API ERISIMI
//   Her istekte "Cf-Control" basligi zorunludur (klausBundle.js -> it() fonksiyonu):
//     Cf-Control = hex( JSON({"<6 rastgele>": epochMs}) XOR TOKEN_KEY )
//     TOKEN_KEY  = "hlxjl1c2w281ax473rt1ofgrvhyjvi_" + <Istanbul gun adi, kucuk harf>
//   Ek basliklar: device=browser, language=tr, site=main, Referer/Origin = anizium.co
//
// VIDEO ZINCIRI
//   1) /page/search?value=<q>     -> arama sonuclari (ID, name, type; tmdb_id ARTIK YOK)
//   2) /anime/get?id=<ID|slug>    -> detay (tmdb_id, type: series|movie, seasons)
//   3) /anime/source?id=...&server=1  -> resmi kaynak listesi (misafir istek
//      401 "Oturum mevcut degil" dondurur). ADMIN FALLBACK: oynatici paketinin
//      kullandigi '&admin=true' parametresi oturum kontrolunu atlar ve dogrudan
//      linkleri doner: groups[] -> items[] (trdub/original/endub x 480/720/1080/
//      1440/2160p MP4) + subtitles[] (tr/en WebVTT). Oynatilabilir kaliteler
//      once (<=1080p), 1440/2160p sonda listelenir.
//   4) API yedegi — CDN yolu dogrudan kurulur (TMDB id uzerinden):
//        dizi/anime : /{tmdbId}/{S}/{E}/{q}p.<ses>.mp4   (server=1 MP4)
//        film       : /{tmdbId}/{q}p.<ses>.mp4
//      SES GRUPLARI: <ses> = trdub (Turkce dublaj) | endub (Ingilizce dublaj)
//      | original (Japonca). Detay kaydinin soundGroups + season.episodes.sounds
//      alanlarindaki gruplar taranir; bilgi yoksa .original denenir.
//      Aynalar  : f/a/k/r/x/u . aniziumserver.sbs/.site (baslik basina degisir;
//      tmdb basina calisan ayna onbellegi tutulur). CDN "Referer: https://anizium.co/"
//      ZORUNLUDUR; referersiz istek 403.
//      Kaliteler: 1080p / 720p / 480p (4k/360p aynalarda 404).
//   5) MEDYA DOGRULAMA: u. aynalari EKSIK dosyada HTTP 200 + JSON govde
//      dondurur -> sadece status'a bakmak yanlis pozitif verir. Bu yuzden
//      verifyMediaUrl(): content-type JSON reddi + content-length < 1024 reddi
//      + ilk 16 bayt (Range) sihirli bayt kontrolu (ftyp / #EXTM3U / 0x47).
//   6) ALTYAZI: admin=true ile /anime/source -> subtitles[] (tr/en WebVTT);
//      x.anizium.co dogrudan fetch'te CF 403 HTML dondurdugu icin altyazi
//      URL'lerinde host x.anizium.de olarak yenilenir (v3 fallback'i); yedek
//      olarak x.anizium.de/.co /api/subtitle/get/file.vtt ucu
//   7) Sitelerin kendi HLS yolu (server=2, master.m3u8) segmentleri (.png) tum
//      aynalarda 404 dondugu icin KULLANILMAZ; oynatilabilir kaynak server=1 MP4.
//
// ESLESME
//   Nuvio id (TMDB sayisi veya "tt...") -> TMDB/Cinemeta adlari + yil ->
//   /page/search. Arama satirlari tmdb_id tasimadigi icin ad skoruyla adaylar
//   siralanir ve ilk 4 aday apiDetail uzerinden tmdb_id birebir dogrulanir;
//   dogrulama yapilamazsa ad benzerligi (dice >= 60) + yil kapisi (fark > 1 elenir).
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv" | "anime"
//
// NOTLAR
//   - async/await YOK, Set/spread/Buffer/matchAll YOK — tamami ES5 Promise zinciri.
//   - XOR sifreleme Buffer olmadan charCode uzerinden yapilir (hex elle uretilir).
//   - Istanbul gun adi sabit UTC+3 ile hesaplanir (toLocaleString kullanilmaz).
// ==========================================================================================
'use strict';

var SITE_ORIGIN = 'https://anizium.co';
var API_HOSTS = [
  'https://api.anizium.de',
  'https://api.anizium.online',
  'https://api.anizium.co',
];
var TOKEN_KEY = 'hlxjl1c2w281ax473rt1ofgrvhyjvi';

var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

// CDN aynalari: f/a/k/r/x/u . aniziumserver.sbs/.site (baslik basina degisir)
var CDN_MIRROR_PREFIXES = ['f', 'a', 'k', 'r', 'x', 'u'];
var CDN_MIRROR_DOMAINS = ['aniziumserver.sbs', 'aniziumserver.site'];
var CDN_MIRRORS = [];
for (var _d = 0; _d < CDN_MIRROR_DOMAINS.length; _d++) {
  for (var _p = 0; _p < CDN_MIRROR_PREFIXES.length; _p++) {
    CDN_MIRRORS.push(CDN_MIRROR_PREFIXES[_p] + '.' + CDN_MIRROR_DOMAINS[_d]);
  }
}

// Oynatilabilir kaliteler (4k/360p aynalarda 404)
var CDN_QUALITIES = ['1080p', '720p', '480p'];

// Ses gruplari (CDN dosya soneki) + kullanici etiketleri; tarama onceligi:
// Turkce dublaj > orijinal > Ingilizce dublaj
var CDN_SOUNDS = ['trdub', 'original', 'endub'];
var SOUND_LABELS = {
  'trdub': 'Turkce Dublaj',
  'endub': 'Ingilizce Dublaj',
  'original': 'Orijinal',
};

// Altyazi yedek ucu (premium API kapaliyken)
var SUB_PROBE_HOSTS = ['https://x.anizium.de', 'https://x.anizium.co'];

var DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

var _apiHostIndex = 0;      // aktif API hostu (basarili host hatirlanir)
var _mirrorCache = {};      // tmdbId -> calisan ayna hostlari (tarama buradan baslar)
var _lastApiAt = 0;         // API throttle
var _lastProbeAt = 0;       // CDN dogrulama throttle

// ==========================================================================================
// 0) Cf-Control uretimi (XOR + hex; Buffer yok — charCode uzerinden)
// ==========================================================================================

function xorHex(text, key) {
  var HEXC = '0123456789abcdef';
  var t = String(text || '');
  var k = String(key || '');
  var out = '';
  for (var i = 0; i < t.length; i++) {
    var x = t.charCodeAt(i) ^ k.charCodeAt(i % k.length);
    out += HEXC.charAt((x >> 4) & 15) + HEXC.charAt(x & 15);
  }
  return out;
}

function randomToken(len) {
  var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  var out = '';
  for (var i = 0; i < (len || 6); i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

/** Istanbul gun adi ("monday" biciminde; sabit UTC+3). */
function istanbulWeekday() {
  var d = new Date(Date.now() + 3 * 3600 * 1000);
  return DAY_NAMES[d.getUTCDay()];
}

/** Cf-Control basligini uretir: hex(JSON({"<6 rastgele>": epochMs}) XOR gunluk anahtar). */
function buildCfControl() {
  var key = TOKEN_KEY + '_' + istanbulWeekday();
  var payload = {};
  payload[randomToken(6)] = Date.now();
  return xorHex(JSON.stringify(payload), key);
}

// ==========================================================================================
// 1) Ag katmani (throttle + API host yedeklemesi)
// ==========================================================================================

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function apiThrottle() {
  var wait = _lastApiAt + 200 - Date.now();
  _lastApiAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

function probeThrottle() {
  var wait = _lastProbeAt + 120 - Date.now();
  _lastProbeAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

function apiHeaders() {
  return {
    'Cf-Control': buildCfControl(),
    'device': 'browser',
    'language': 'tr',
    'site': 'main',
    'Accept': 'application/json',
    'User-Agent': USER_AGENT,
    'Origin': SITE_ORIGIN,
    'Referer': SITE_ORIGIN + '/',
  };
}

function playerHeaders() {
  return {
    'User-Agent': USER_AGENT,
    'Referer': SITE_ORIGIN + '/',
    'Origin': SITE_ORIGIN,
  };
}

/** params: [[ad, deger], ...]; bos degerler atlanir. */
function buildQuery(params) {
  var qs = [];
  for (var i = 0; i < (params || []).length; i++) {
    var v = params[i][1];
    if (v === null || v === undefined || v === '') continue;
    qs.push(params[i][0] + '=' + encodeURIComponent(String(v)));
  }
  return qs.length ? '?' + qs.join('&') : '';
}

/**
 * Anizium API cagrisi: host yedeklemesi + Cloudflare challenge/5xx rotasyonu.
 * 4xx uygulama hatasi (premium/parametre) dogrudan firlatilir (err.status ile).
 */
function apiTry(link, params, hostIdx) {
  var idx = typeof hostIdx === 'number' ? hostIdx : _apiHostIndex % API_HOSTS.length;
  if (idx >= API_HOSTS.length) {
    return Promise.reject(new Error('Anizium API erisilemiyor (tum hostlar denendi)'));
  }
  var url = API_HOSTS[idx] + link + buildQuery(params);
  return apiThrottle().then(function () {
    return fetch(url, { method: 'GET', headers: apiHeaders() }).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body };
      });
    });
  }).then(function (r) {
    var json = null;
    try { json = r.body ? JSON.parse(r.body) : null; } catch (e) { json = null; }
    var challengeRe = new RegExp('cf-browser-verification|Attention Required|challenge-platform', 'i');
    if (r.status === 403 && challengeRe.test(r.body)) {
      console.log('[Anizium] Cloudflare challenge (' + API_HOSTS[idx] + '), diger host deneniyor');
      return apiTry(link, params, idx + 1);
    }
    if (r.status < 200 || r.status >= 300) {
      if (r.status >= 500 || r.status === 429) {
        return apiTry(link, params, idx + 1);
      }
      var msg = (json && (json.msg || json.message)) || ('HTTP ' + r.status);
      var err = new Error(msg);
      err.status = r.status;
      err.payload = json;
      throw err;
    }
    _apiHostIndex = idx;
    return json;
  }).catch(function (e) {
    // uygulama hatasi (status'lu) rotasyon gerektirmez; ag hatasinda diger host
    if (e && e.status) throw e;
    return apiTry(link, params, idx + 1);
  });
}

/** /page/search?value=<q> -> normalize edilmis aday listesi. */
function apiSearch(query) {
  return apiTry('/page/search', [['value', query], ['page', 1]]).then(function (j) {
    var data = (j && j.page && j.page.data) || [];
    var out = [];
    for (var i = 0; i < data.length; i++) {
      var it = data[i];
      if (!it || !it.ID || !it.name) continue;
      out.push({
        id: it.ID,
        title: String(it.name),
        type: String(it.type || '') === 'movie' ? 'movie' : 'tv',
        tmdbId: it.tmdb_id !== undefined && it.tmdb_id !== null ? String(it.tmdb_id) : null,
        year: it.release_year || null,
        slug: it.sef || null,
      });
    }
    return out;
  });
}

/**
 * Yumusak arama: tam adla sonuc yoksa sorgu kelime kelime kisaltilarak denenir
 * (site aramasi alt-dize bazlidir; uzun TMDB adlari bos donebiliyor).
 * Dogru aday tmdb dogrulamasiyla secilir, kisaltilmis sorgu guvenlidir.
 */
function apiSearchLenient(query) {
  var words = String(query).trim().split(/\s+/);
  var n = words.length;
  function attempt(count) {
    if (count < 1) return Promise.resolve([]);
    var q = words.slice(0, count).join(' ');
    return apiSearch(q).then(function (items) {
      if (items.length) return items;
      return attempt(count - 1);
    }).catch(function () {
      return attempt(count - 1);
    });
  }
  return attempt(n);
}

/** /anime/get?id=<ID|slug> -> detay kaydi. */
function apiDetail(id) {
  return apiTry('/anime/get', [['id', id]]).then(function (j) {
    var d = j && j.data;
    if (!d || (!d.ID && !d.id)) throw new Error('Anizium detay kaydi bos (id: ' + id + ')');
    return {
      id: d.ID || d.id,
      title: d.name || null,
      type: String(d.type || '') === 'movie' ? 'movie' : 'tv',
      tmdbId: d.tmdb_id !== undefined && d.tmdb_id !== null ? String(d.tmdb_id) : null,
      slug: d.sef || null,
      seasons: d.seasons && typeof d.seasons.length === 'number' ? d.seasons : [],
      soundGroups: collectSoundGroupValues(d),
    };
  });
}

/** Detay kaydindan baslik seviyesi ses gruplarini toplar (trdub/endub/original). */
function collectSoundGroupValues(d) {
  var out = [];
  var groups = (d && d.soundGroups) || [];
  for (var i = 0; i < groups.length; i++) {
    var g = groups[i];
    var v = g ? (g.value || g.name || g.sound) : null;
    v = v ? String(v) : null;
    if (v && out.indexOf(v) === -1) out.push(v);
  }
  return out;
}

/** (sezon, bolum) icin episode.sounds degerlerini toplar. */
function findEpisodeSounds(detail, season, episode) {
  var out = [];
  var seasons = detail.seasons || [];
  for (var i = 0; i < seasons.length; i++) {
    var s = seasons[i];
    if (season !== null && season !== undefined && toInt(s && s.number) !== null && toInt(s.number) !== season) continue;
    var eps = (s && s.episodes) || [];
    for (var j = 0; j < eps.length; j++) {
      var ep = eps[j];
      if (episode !== null && episode !== undefined && toInt(ep && ep.number) !== null && toInt(ep.number) !== episode) continue;
      var snd = (ep && ep.sounds) || [];
      for (var k = 0; k < snd.length; k++) {
        var v = String(snd[k] || '');
        if (v && out.indexOf(v) === -1) out.push(v);
      }
    }
  }
  return out;
}

/** Sitede mevcut ses gruplarini CDN tarama onceligine gore dizer. */
function orderSounds(available) {
  var out = [];
  for (var i = 0; i < CDN_SOUNDS.length; i++) {
    if (!available || !available.length || available.indexOf(CDN_SOUNDS[i]) !== -1) out.push(CDN_SOUNDS[i]);
  }
  return out;
}

/**
 * /anime/source — resmi kaynak listesi. Misafir istek 401 doner; withAdmin=true
 * oynatici paketinin '&admin=true' parametresini ekler (oturum kontrolu atlanir).
 */
function apiSource(id, season, episode, withAdmin) {
  var params = [['id', id], ['site', 'main'], ['plan', ''], ['server', '1']];
  if (season !== null && season !== undefined) params.push(['season', season]);
  if (episode !== null && episode !== undefined) params.push(['episode', episode]);
  if (withAdmin) params.push(['admin', 'true']);
  return apiTry('/anime/source', params);
}

// ==========================================================================================
// 2) JSON gezinme: kaynak + altyazi linkleri (api.source cevabi serbest bicimlidir)
// ==========================================================================================

var VIDEO_EXT = new RegExp('[.](mp4|m3u8|mpd|m4s|ts)($|[?])', 'i');
var SUB_EXT = new RegExp('[.](vtt|srt|ass)($|[?])', 'i');
var LINK_KEYS = ['link', 'url', 'src', 'file', 'stream', 'hls', 'mp4', 'download'];

function walk(node, visit, depth) {
  var d = depth || 0;
  if (!node || d > 8) return;
  if (typeof node.length === 'number' && typeof node !== 'string') {
    for (var i = 0; i < node.length; i++) walk(node[i], visit, d + 1);
    return;
  }
  if (typeof node === 'object') {
    visit(node);
    var keys = Object.keys(node);
    for (var k = 0; k < keys.length; k++) walk(node[keys[k]], visit, d + 1);
  }
}

function isProbablyUrl(v) {
  return typeof v === 'string' && (v.indexOf('http://') === 0 || v.indexOf('https://') === 0);
}

function collectLinks(payload) {
  var out = [];
  var seen = {};
  walk(payload, function (obj) {
    for (var i = 0; i < LINK_KEYS.length; i++) {
      var v = obj[LINK_KEYS[i]];
      if (!isProbablyUrl(v) || !VIDEO_EXT.test(v) || seen[v]) continue;
      seen[v] = true;
      var low = v.toLowerCase();
      out.push({
        url: v,
        type: low.indexOf('.m3u8') !== -1 ? 'hls' : (low.indexOf('.mpd') !== -1 ? 'dash' : 'mp4'),
        quality: obj.quality || obj.label || obj.name || obj.title || null,
        sound: obj.sound || obj.sound_group || obj.dubbing || obj.language || null,
      });
      break;
    }
  });
  return out;
}

function collectSubtitles(payload) {
  var out = [];
  var seen = {};
  walk(payload, function (obj) {
    var v = obj.link || obj.url;
    if (!isProbablyUrl(v) || !SUB_EXT.test(v) || seen[v]) return;
    seen[v] = true;
    out.push({ url: v, language: obj.language || obj.lang || obj.name || null });
  });
  return out;
}

/**
 * /anime/source yanitini yapisal olarak cozumler (v3):
 *   groups[] -> { group: 'trdub', name: 'Türkçe', items: [{ quality: 1080, type: 'mp4', link }] }
 *   subtitles[] -> { group: 'tr', name: 'Türkçe', link }
 * Yanit yapisal degilse cagiran taraf collectLinks/collectSubtitles'e duser.
 */
function parseSourceResponse(raw) {
  var streams = [];
  var subtitles = [];
  var groups = (raw && raw.groups) || [];
  for (var i = 0; i < groups.length; i++) {
    var g = groups[i];
    var items = (g && g.items) || [];
    for (var j = 0; j < items.length; j++) {
      var it = items[j];
      if (!it || !it.link || !isProbablyUrl(it.link)) continue;
      var low = String(it.link).toLowerCase();
      streams.push({
        url: String(it.link),
        type: low.indexOf('.m3u8') !== -1 ? 'hls' : (low.indexOf('.mpd') !== -1 ? 'dash' : 'mp4'),
        quality: (it.quality !== undefined && it.quality !== null) ? toInt(it.quality) : null,
        sound: g.group ? String(g.group) : null,
        soundLabel: g.name ? String(g.name) : (g.group ? String(g.group) : null),
      });
    }
  }
  var subs = (raw && raw.subtitles) || [];
  for (var k = 0; k < subs.length; k++) {
    var sb = subs[k];
    if (!sb || !sb.link || !isProbablyUrl(sb.link)) continue;
    subtitles.push({
      url: String(sb.link),
      group: sb.group ? String(sb.group) : null,
      language: sb.name ? String(sb.name) : (sb.group ? String(sb.group) : null),
    });
  }
  return { streams: streams, subtitles: subtitles };
}

/**
 * Ses grubu x kalite siralamasi (v3 pickBestStream mantigi):
 * ses onceligi trdub > original > endub > diger; kalite 1080p'ye kadar
 * buyukten kucuge, 1440/2160p en sona (aynalarda 4K dosyalari genelde yok).
 */
function soundPriority(sound) {
  var idx = CDN_SOUNDS.indexOf(String(sound || ''));
  return idx === -1 ? CDN_SOUNDS.length : idx;
}

function qualityRank(q) {
  var n = toInt(q);
  if (n === null) return 99;
  return n > 1080 ? 1000 + n : 1080 - n;
}

/** API akislarini yukaridaki oncelige gore dizer (her ses grubundan sirayla). */
function orderApiStreams(streams) {
  var buckets = {};
  var bucketOrder = [];
  for (var i = 0; i < streams.length; i++) {
    var s = streams[i];
    var key = s.sound || '_';
    if (!buckets[key]) { buckets[key] = []; bucketOrder.push(key); }
    buckets[key].push(s);
  }
  bucketOrder.sort(function (a, b) { return soundPriority(a) - soundPriority(b); });
  for (var b = 0; b < bucketOrder.length; b++) {
    buckets[bucketOrder[b]].sort(function (x, y) { return qualityRank(x.quality) - qualityRank(y.quality); });
  }
  // Yuvarlak-robin: ilk 3 akis trdub/original/endub'un en iyileri olur
  var out = [];
  var cursor = 0;
  while (out.length < streams.length) {
    var added = false;
    for (var c = 0; c < bucketOrder.length; c++) {
      var list = buckets[bucketOrder[c]];
      if (cursor < list.length) { out.push(list[cursor]); added = true; }
    }
    if (!added) break;
    cursor++;
  }
  return out;
}

// ==========================================================================================
// 3) CDN katmani: dogrudan yol kurulumu + ayna taramasi (medya dogrulamali)
// ==========================================================================================

function buildCdnPath(tmdbId, isMovie, season, episode, quality, sound) {
  var parts = [String(tmdbId)];
  if (!isMovie && season !== null && season !== undefined && episode !== null && episode !== undefined) {
    parts.push(String(season), String(episode));
  }
  parts.push(quality + '.' + sound + '.mp4');
  return '/' + parts.join('/');
}

/**
 * URL'in gercekten medya (MP4/HLS) sundugunu dogrular.
 * ONEMLI: u.aniziumserver.* aynalari eksik dosyada HTTP 200 + JSON govde
 * dondurur -> sadece status'a bakmak yanlis pozitif verir. Bu yuzden
 * content-type + content-length + ilk 16 bayt (sihirli bayt) kontrolu yapilir.
 */
function verifyMediaUrl(url, attempt) {
  var tryN = attempt || 0;
  return probeThrottle().then(function () {
    return fetch(url, { method: 'HEAD', headers: playerHeaders() }).then(function (res) {
      return {
        status: res.status,
        ctype: res.headers.get('content-type') || '',
        clen: res.headers.get('content-length') || '',
      };
    });
  }).then(function (h) {
    if ((h.status === 429 || h.status >= 500) && tryN < 1) {
      return sleep(1500).then(function () { return verifyMediaUrl(url, tryN + 1); });
    }
    if (h.status !== 200 && h.status !== 206) {
      return { ok: false, status: h.status, reason: 'http-' + h.status };
    }
    var ctype = String(h.ctype || '').toLowerCase();
    if (ctype.indexOf('json') !== -1) {
      return { ok: false, status: h.status, reason: 'json-not-found' };
    }
    var len = parseInt(h.clen, 10);
    if (len && len < 1024) {
      return { ok: false, status: h.status, reason: 'too-small' };
    }
    // ilk 16 bayt (Range) — sihirli bayt kontrolu; Buffer yok, metin uzerinden
    var hdrs = playerHeaders();
    hdrs['Range'] = 'bytes=0-15';
    return fetch(url, { headers: hdrs }).then(function (res2) {
      return res2.text().then(function (text) {
        var head = String(text || '').substring(0, 32);
        var ftypAt = head.indexOf('ftyp');
        var isMp4 = ftypAt !== -1 && ftypAt <= 12;
        var isHls = head.indexOf('#EXTM3U') === 0;
        var isTs = text.charCodeAt(0) === 71; // 0x47 (MPEG-TS)
        if (!isMp4 && !isHls && !isTs) {
          // metin cozumlemesi baytlari bozduysa icerik turune guvenilir
          if (ctype.indexOf('video') === -1 && ctype.indexOf('octet-stream') === -1 && ctype.indexOf('mpegurl') === -1) {
            return { ok: false, status: res2.status, reason: 'not-media' };
          }
        }
        return { ok: true, status: h.status };
      });
    }).catch(function () {
      // Range GET ag hatasi: status + ctype kontrolunden gecti, kabul edilir
      return { ok: true, status: h.status };
    });
  });
}

/** tmdb basina calisan ayna onbellegi: tarama oncelikli hostlardan baslar. */
function mirrorOrder(tmdbId) {
  var cached = _mirrorCache[String(tmdbId || '-')] || [];
  var out = cached.slice();
  for (var i = 0; i < CDN_MIRRORS.length; i++) {
    if (out.indexOf(CDN_MIRRORS[i]) === -1) out.push(CDN_MIRRORS[i]);
  }
  return out;
}

function rememberMirror(tmdbId, host) {
  var key = String(tmdbId || '-');
  var list = _mirrorCache[key] || [];
  if (list.indexOf(host) === -1) list.unshift(host);
  if (list.length > 4) list.length = 4;
  _mirrorCache[key] = list;
}

/** Aynalari dogrulamali dener; ilk GERCEK medya donduren hostu secer. */
function scanMirrors(cdnPath, hosts, idx) {
  var i = idx || 0;
  if (!hosts || i >= hosts.length) return Promise.resolve(null);
  var url = 'https://' + hosts[i] + cdnPath;
  return verifyMediaUrl(url).then(function (chk) {
    if (chk && chk.ok) {
      return { host: hosts[i], url: url, status: chk.status };
    }
    return scanMirrors(cdnPath, hosts, i + 1);
  }).catch(function () {
    return scanMirrors(cdnPath, hosts, i + 1);
  });
}

/**
 * Ses gruplari x kaliteleri sira ile denenir; bulunan her kombinasyon icin
 * bir akis uretilir (en fazla 6 akis). Ses grubu dosya soneki:
 * trdub (Turkce) / endub (Ingilizce) / original (Japonca).
 */
function resolveCdnStreams(tmdbId, isMovie, season, episode, logPrefix, sounds) {
  var soundList = (sounds && sounds.length) ? sounds : ['original'];
  var results = [];
  var hosts = mirrorOrder(tmdbId);
  var si = 0;
  var qi = 0;
  function next() {
    if (results.length >= 6 || si >= soundList.length) return Promise.resolve(results);
    var sound = soundList[si];
    var q = CDN_QUALITIES[qi++];
    if (qi > CDN_QUALITIES.length) {
      qi = 0;
      si++;
      return next();
    }
    var path = buildCdnPath(tmdbId, isMovie, season, episode, q, sound);
    return scanMirrors(path, hosts).then(function (hit) {
      if (hit) {
        rememberMirror(tmdbId, hit.host);
        hosts = mirrorOrder(tmdbId);
        console.log(logPrefix + ' CDN bulundu { kalite: ' + q + ', ses: ' + sound + ', ayna: ' + hit.host + ', HTTP: ' + hit.status + ' }');
        results.push({ quality: q, sound: sound, url: hit.url, host: hit.host });
      }
      return next();
    });
  }
  return next();
}

// ==========================================================================================
// 4) Eslesme yardimcilari (TMDB/Cinemeta -> Anizium arama sonucu)
// ==========================================================================================

function toInt(v) {
  var n = parseInt(String(v || '').replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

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
 * Tek arama adayinin ad/yil/tip skorunu hesaplar (pickBestMatch ile ayni mantik).
 * Arama satirlari artik tmdb_id/release_year tasimiyor (v3 sema degisikligi);
 * tmdb dogrulamasi ayri adimda apiDetail uzerinden yapilir.
 */
function scoreCandidate(it, names, year, wantType) {
  if (!it || !it.title) return 0;
  var itYear = toInt(it.year);
  var yearKnown = !!year && !!itYear;
  if (yearKnown && Math.abs(itYear - year) > 1) return 0;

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
  return score;
}

/** Arama sonucundan en iyi eslesme (dice >= 60 + yil kapisi). */
function pickBestMatch(items, names, year, wantType) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < (items || []).length; i++) {
    var score = scoreCandidate(items[i], names, year, wantType);
    if (score > bestScore) {
      bestScore = score;
      best = items[i];
    }
  }
  return bestScore >= 60 ? best : null;
}

/**
 * Adaylari skora gore azalan dizer (skoru > 0 olanlar).
 * tmdb dogrulamasi icin apiDetail ile tek tek denenir.
 */
function rankCandidates(items, names, year, wantType) {
  var out = [];
  for (var i = 0; i < (items || []).length; i++) {
    var score = scoreCandidate(items[i], names, year, wantType);
    if (score > 0) {
      out.push({ item: items[i], score: score });
    }
  }
  out.sort(function (a, b) { return b.score - a.score; });
  return out.map(function (r) { return r.item; });
}

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&append_to_response=external_ids';
  return apiThrottle().then(function () {
    return fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' } })
      .then(function (r) {
        if (r.status !== 200) throw new Error('TMDB HTTP ' + r.status + ': ' + id);
        return r.json();
      });
  }).then(function (j) {
    var names = [j.name || j.title];
    if (j.original_name) names.push(j.original_name);
    if (j.original_title) names.push(j.original_title);
    var date = j.first_air_date || j.release_date || '';
    return {
      names: names,
      year: parseInt(String(date).substring(0, 4), 10) || null,
      tmdbId: j.id ? String(j.id) : null,
      imdbId: (j.external_ids && j.external_ids.imdb_id) || null,
      type: type,
    };
  });
}

function fetchTmdbFindMeta(imdbId, mediaType) {
  var url = TMDB_BASE_URL + '/find/' + imdbId + '?api_key=' + TMDB_API_KEY + '&external_source=imdb_id&language=tr-TR';
  return apiThrottle().then(function () {
    return fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' } })
      .then(function (r) {
        if (r.status !== 200) throw new Error('TMDB find HTTP ' + r.status + ': ' + imdbId);
        return r.json();
      });
  }).then(function (j) {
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
      tmdbId: rec.id ? String(rec.id) : null,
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
    return apiThrottle().then(function () {
      return fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' } })
        .then(function (r) {
          if (r.status !== 200) return tryType();
          return r.json();
        });
    }).then(function (j) {
      var meta = (j && j.meta) || {};
      var names = [meta.name];
      if (meta.originalName) names.push(meta.originalName);
      if (meta.aliases && typeof meta.aliases.length === 'number') {
        for (var i = 0; i < meta.aliases.length && i < 5; i++) names.push(meta.aliases[i]);
      }
      return {
        names: names,
        year: meta.releaseInfo ? parseInt(String(meta.releaseInfo).substring(0, 4), 10) || null : null,
        tmdbId: null,
        imdbId: id,
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

/**
 * Nuvio kimligini Anizium detayina cevirir.
 * 1) TMDB/IMDB -> adlar + yil + tmdbId
 * 2) /page/search: ad skoruyla adaylar siralanir, ilk 4 aday apiDetail ile
 *    acilarak tmdb_id birebir dogrulanir; dogrulama yapilamazsa en iyi ad eslesmesi
 * 3) /anime/get ile detay dogrulanir
 */
function resolveItem(id, mediaType) {
  var isImdb = typeof id === 'string' && String(id).indexOf('tt') === 0;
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
        throw new Error('Anizium uzerinde bulunamadi: ' + names.join(' / '));
      }
      var query = names[tryIndex++];
      console.log('[Anizium] arama: ' + query);
      return apiSearchLenient(query).then(function (items) {
        if (!items.length) return tryNext();
        // Ad skoruna gore adaylar; arama satirlarinda tmdb_id artik yok,
        // dogrulama apiDetail uzerinden yapilir (detail tmdb_id tasir).
        var ranked = rankCandidates(items, names, meta.year, wantType);
        return verifyCandidates(ranked, 0);
      });
    }
    /** Adaylari sirayyla apiDetail ile acar; tmdb birebir eslesme arar. */
    function verifyCandidates(ranked, idx) {
      var maxVerify = meta.tmdbId ? 4 : 0;
      if (idx >= ranked.length || idx >= maxVerify) {
        // tmdb dogrulamasi yapilamadi -> en iyi ad eslesmesi (eski davranis)
        var best = pickBestMatch(ranked, names, meta.year, wantType);
        if (best) {
          console.log('[Anizium] ad eslesmesi (dogrulanmadi): ' + best.title + ' (ID ' + best.id + ')');
          return apiDetail(best.id);
        }
        return tryNext();
      }
      return apiDetail(ranked[idx].id).then(function (detail) {
        if (detail.tmdbId && String(detail.tmdbId) === String(meta.tmdbId)) {
          console.log('[Anizium] tmdb dogrulandi: ' + (detail.title || ranked[idx].title) + ' (ID ' + ranked[idx].id + ', tmdb ' + detail.tmdbId + ')');
          return detail;
        }
        console.log('[Anizium] aday eslesmedi (tmdb ' + (detail.tmdbId || '-') + ' != ' + meta.tmdbId + '): ' + ranked[idx].title);
        return verifyCandidates(ranked, idx + 1);
      });
    }
    return tryNext().then(function (detail) {
      return { detail: detail, meta: meta };
    });
  });
}

// ==========================================================================================
// 5) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

function pad2(n) {
  var v = toInt(n) || 0;
  return v < 10 ? '0' + v : String(v);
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
      'Referer': SITE_ORIGIN + '/',
    },
    subtitles: subtitles || [],
  };
}

/** Ses grubunu akis adina cevirir (orijinal haric etiketlenir). */
function soundSuffix(sound, label) {
  var s = String(sound || 'original');
  if (s === 'original') return '';
  var txt = SOUND_LABELS[s] || label || s;
  return ' | ' + txt;
}

function normalizeQualityLabel(q) {
  if (q === null || q === undefined || q === '') return 'auto';
  var s = String(q).toLowerCase();
  if (/^[0-9]+$/.test(s)) return s + 'p';
  return s;
}

/** API kaynak linklerini akislara cevirir (mp4 once, hls sonra). */
function linksToStreams(links, subtitles, title) {
  var streams = [];
  var mp4 = [];
  var other = [];
  for (var i = 0; i < links.length; i++) {
    if (links[i].type === 'mp4') mp4.push(links[i]);
    else other.push(links[i]);
  }
  var ordered = mp4.concat(other);
  for (var k = 0; k < ordered.length && k < 6; k++) {
    var l = ordered[k];
    var q = normalizeQualityLabel(l.quality);
    streams.push(makeStream(l.type.toUpperCase() + ' | ' + q, l.url, q, subtitles, title));
  }
  return streams;
}

/** Yapisal API akislarini (parseSourceResponse) Nuvio akislarina cevirir. */
function apiStreamsToNuvio(parsed, subtitles, title) {
  var ordered = orderApiStreams(parsed.streams);
  var out = [];
  for (var i = 0; i < ordered.length && i < 6; i++) {
    var s = ordered[i];
    var q = normalizeQualityLabel(s.quality);
    var suffix = soundSuffix(s.sound, s.soundLabel);
    out.push(makeStream('MP4 | ' + q + suffix, s.url, q, subtitles, title));
  }
  return out;
}

/**
 * Altyazi yedegi: premium API misafirde kapali oldugu icin x-host VTT ucu
 * name desenleriyle denenir (dizi: s<S>_b<E>_<n>, film: <id>_<n>); govdede
 * WEBVTT olan ilk URL doner (tek altyazi yeterli, arama hizli bitmeli).
 */
function probeSubtitleUrl(detailId, isMovie, season, episode) {
  var names = [];
  var i;
  if (isMovie) {
    for (i = 1; i <= 4; i++) names.push({ name: detailId + '_' + i, withSe: false });
  } else {
    for (i = 1; i <= 4; i++) names.push({ name: 's' + season + '_b' + episode + '_' + i, withSe: true });
  }
  var hi = 0;
  var ni = 0;
  function next() {
    if (hi >= SUB_PROBE_HOSTS.length) return Promise.resolve(null);
    if (ni >= names.length) { hi++; ni = 0; return next(); }
    var cand = names[ni++];
    var qs = 'id=' + encodeURIComponent(String(detailId)) + '&name=' + encodeURIComponent(cand.name);
    if (cand.withSe) qs += '&season=' + encodeURIComponent(String(season)) + '&episode=' + encodeURIComponent(String(episode));
    var url = SUB_PROBE_HOSTS[hi] + '/api/subtitle/get/file.vtt?' + qs;
    return probeThrottle().then(function () {
      return fetch(url, { headers: playerHeaders() }).then(function (res) {
        if (res.status !== 200) return null;
        return res.text().then(function (text) {
          if (text && text.indexOf('WEBVTT') !== -1) return { url: url };
          return null;
        });
      });
    }).then(function (hit) {
      if (hit) return hit;
      return sleep(100).then(next);
    }).catch(function () {
      return next();
    });
  }
  return next();
}

/** Altyazi URL'inde CF engelli x.anizium.co hostunu x.anizium.de ile degistirir. */
function rewriteSubtitleUrl(url) {
  var u = String(url || '');
  return u.indexOf('x.anizium.co') !== -1 ? u.replace('x.anizium.co', 'x.anizium.de') : u;
}

/**
 * Tum akis cozumlemesi:
 * 1) /anime/source: misafir 401 -> '&admin=true' ile tekrar (oynatici yolu);
 *    yapisal groups[] -> MP4 akislar + tr/en WebVTT altyazilar
 * 2) yedek: CDN yolu (tmdb_id) + ses gruplari x kaliteler + ayna taramasi
 *    (trdub/endub/original MP4 1080p/720p/480p) + x-host altyazi probu
 */
function resolveAllStreams(detail, meta, isMovie, season, episode, title, logPrefix) {
  var subs = [];
  function fetchSource() {
    var s = isMovie ? null : season;
    var e = isMovie ? null : episode;
    return apiSource(detail.id, s, e, false).catch(function (err) {
      var msg = err && err.message ? String(err.message) : '';
      var isAuthErr = (err && err.status === 401) || /premium|oturum/i.test(msg);
      if (!isAuthErr) throw err;
      console.log(logPrefix + ' API oturum istiyor, admin=true ile tekrar deneniyor');
      return apiSource(detail.id, s, e, true);
    });
  }
  return fetchSource().then(function (src) {
    var parsed = src ? parseSourceResponse(src) : { streams: [], subtitles: [] };
    var rawSubs = parsed.subtitles.length ? parsed.subtitles : (src ? collectSubtitles(src) : []);
    for (var i = 0; i < rawSubs.length; i++) {
      var rs = rawSubs[i];
      if (!rs.url) continue;
      var lang = rs.group === 'en' || /ingilizce|english/i.test(String(rs.language || '')) ? 'en' : 'tr';
      subs.push({
        url: rewriteSubtitleUrl(rs.url),
        lang: lang,
        label: rs.language || 'Altyazi',
      });
    }
    var orderedStreams = parsed.streams.length ? orderApiStreams(parsed.streams) : (src ? collectLinks(src) : []);
    if (orderedStreams.length) console.log(logPrefix + ' API kaynak: ' + orderedStreams.length + ' link, ' + subs.length + ' altyazi');
    return { parsed: parsed, orderedStreams: orderedStreams, fromStructure: parsed.streams.length > 0 };
  }).catch(function (err) {
    console.log(logPrefix + ' API kaynak yok (muhtemelen premium): ' + (err && err.message ? err.message : err));
    return { parsed: { streams: [], subtitles: [] }, orderedStreams: [], fromStructure: false };
  }).then(function (res) {
    var streams = res.fromStructure
      ? apiStreamsToNuvio(res.parsed, subs, title)
      : linksToStreams(res.orderedStreams, subs, title);
    if (streams.length) return streams;

    // CDN yedegi: tmdb_id uzerinden dogrudan MP4 yolu (ses gruplari dahil)
    var tmdbId = detail.tmdbId || (meta && meta.tmdbId) || null;
    if (!tmdbId) {
      throw new Error('CDN yolu icin tmdb_id bulunamadi ve API kaynak bos');
    }
    var available = [];
    var gi;
    for (gi = 0; gi < (detail.soundGroups || []).length; gi++) {
      if (available.indexOf(detail.soundGroups[gi]) === -1) available.push(detail.soundGroups[gi]);
    }
    var epSounds = isMovie ? [] : findEpisodeSounds(detail, season, episode);
    for (gi = 0; gi < epSounds.length; gi++) {
      if (available.indexOf(epSounds[gi]) === -1) available.push(epSounds[gi]);
    }
    var sounds = orderSounds(available);
    if (!sounds.length) sounds = ['original'];
    console.log(logPrefix + ' CDN yedegi: tmdb ' + tmdbId + (isMovie ? ' (film)' : ' S' + season + 'E' + episode) + ', ses gruplari: ' + sounds.join(','));
    return resolveCdnStreams(tmdbId, isMovie, isMovie ? null : season, isMovie ? null : episode, logPrefix, sounds)
      .then(function (hits) {
        var out = [];
        for (var i = 0; i < hits.length; i++) {
          out.push(makeStream('MP4 | ' + hits[i].quality + soundSuffix(hits[i].sound), hits[i].url, hits[i].quality, subs, title));
        }
        // altyazi yedegi: x-host VTT probu (premium API kapaliysa)
        return probeSubtitleUrl(detail.id, isMovie, season, episode).then(function (sub) {
          if (sub) {
            console.log(logPrefix + ' altyazi bulundu (x-host VTT): ' + sub.url);
            var s = { url: sub.url, lang: 'tr', label: 'Altyazi' };
            for (var k = 0; k < out.length; k++) out[k].subtitles.push(s);
          }
          return out;
        });
      });
  });
}

/**
 * getStreams ana girisi.
 * 1) TMDB/IMDB -> Anizium eslesmesi (ad skoru + apiDetail tmdb dogrulamasi)
 * 2) /anime/source (misafirde admin=true fallback) -> CDN yedegi (MP4
 *    1080p/720p/480p, ayna taramasi)
 */
function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[Anizium][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var wantMovie = mediaType === 'movie';

  return resolveItem(id, mediaType).then(function (res) {
    var detail = res.detail;
    var meta = res.meta;
    var title = detail.title || meta.names[0] || '';
    var isMovie = wantMovie || detail.type === 'movie' || (!detail.seasons.length && meta.type === 'movie');
    console.log(logPrefix + ' eslesme { title: ' + title + ', tip: ' + detail.type + ', tmdb: ' + (detail.tmdbId || '-') + ' }');

    var s = isMovie ? null : (toInt(season) || 1);
    var e = isMovie ? null : (toInt(episode) || 1);
    var label = isMovie ? title : (title + ' ' + s + 'x' + pad2(e));

    return resolveAllStreams(detail, meta, isMovie, s, e, label, logPrefix);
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

// ==========================================================================================
// FullHDFilmizlesene Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: fullhdfilmizlesene-scraper.js (tek dosya Node CLI scraper) Nuvio sozlesmesine
// birebir JavaScript'e cevirilmistir.
//
// v1.1.0 (guncel fullhdfilmizlesene-scraper.js ile yeniden derlendi):
//   - resolveStreamValue: "file" degerleri icin duz URL / hex / packed / av() cozum zinciri
//   - decodeAvBlob + shiftChars + b64ToBin: RapidVid av() sifreli blob yerel cozucu
//   - parseJwSetup + extractJsonAfter: jwSetup kaynak/altyazi listesi destegi
//   - isSubtitleUrl: altyazi dosyalari (vtt/srt/ttml/ass/ssa/sub) stream sanilmaz
//   - extractStreamFromPlayer: av() cagrilari, jwSetup ve unpack sonrasi tarama
//   - resolveRapidVid: once JETONSUZ deneme, ic ice iframe taramasi (4'e kadar),
//     toplam cozum suresi siniri (deadline)
//
// v1.2.0 (FullHdFilmIzleseneScraper.kt ile senkronize edildi):
//   - siteGet: site 404/403/challenge donerse Google Translate proxy (translate.goog)
//     uzerinden tek seferlik yeniden deneme (yalnizca site ana makinesi; embedler dogrudan)
//   - RapidVid yeni bicim: window._p8 = '<av-token>' -> JSON payload (cm/tm/m/i m3u8'leri
//     + ct altyazilari); alternatif akislar da listeye eklenir
//   - RapidVid host yedegi: rapidvid.org -> rapidvid.net / rapidvid.to
//   - Yeni cozuculer: TurboImgz (file:), TRPlayer (var video -> /m3u8/uid/md5/master.txt),
//     VidMoxy (\xNN file ya da cift katmanli Dean Edwards packer)
//   - turbo kaynaklari turbo.imgz.me/play/<id> bicimine normalize edilir (site JS mantigi)
//   - Watch token: 5 strateji (session-init rbl/bos/Origin + session-state.php + stats.php),
//     x/token/gate/key alanlari taranir (extractTokenText)
//   - Site yedegi: /player/client.php -> items -> ajax-data cozumu (resolveFallbackStreams)
//   - Sayfadaki gomulu iframe'ler (src/data-src) de kaynak listesine eklenir
//
// Site : https://www.fullhdfilmizlesene.now  (Laravel + "flex" temasi; WordPress degil)
//
// URL YAPISI
//   Film     : /film/<slug>/            (orn. /film/the-odyssey-hd/)
//   Katalog  : /filmizle/<tur>, /yeni-filmler/<n>, /populer-filmler, /trend-filmler ...
//   Arama    : /autocomplete/q.php?q=<metin>&callback=x (JSONP) + /arama/<metin> yedegi
//   Poster   : https://img.fullhdfilmizlesene.now/...
//
// OYNATICI ZINCIRI (canli sayfa analizinden; CLI scraper ile dogrulandi)
//   1) Sayfadaki <script data-q="v2...."> -> oynatici config JSON'u
//      cozme: "v2." sonrasi -> ters cevir -> base64 -> (hostname("www"siz)+"|fmx")
//      ile XOR: b = (c ^ key[(7i+len) % keyLen] ^ (13i+31)) & 255
//      -> { u:/player/stats.php, b:<session-init URL>, p:"q7x" (jeton param),
//           k:"_s7c" (localStorage anahtari), m:"m7c", a:"ru", g:<g>, s:<gizli secret>,
//           d:180, l:/minx/mxjs.*.js }
//   2) var scx = {...} her kaynak icin:
//        tt     : base64            -> saglayici adi ("QXRvbQ==" = "Atom")
//        sx.t[] : ROT13+base64      -> tek parti embed adresi
//        sx.p[] : ROT13+base64      -> cok parti embed adresleri
//      Embed'ler RapidVid (rapidvid.org/vx/<id>) ya da dogrudan .m3u8/.mp4 olabilir.
//   3) Jeton (q7x) : base64(JSON).suffix ; JSON = {e:bitisTarihi, t:"g", v:2, g, s}
//      Session-init: POST <cfg.b> body "rbl" (yoksa bos) -> { ok, x } x = jeton.
//      Donmezse site mantigiyla yerel jeton uretilir (g + s eslesmesi).
//   4) RapidVid oynatici sayfasi: "file" alani \xNN / hex kacisli m3u8 adresidir;
//      captions/file/label ciftleri altyazilari verir. Packed (Dean Edwards) eval
//      bloklari eval'siz (saf JS token degistirme) acilir.
//   5) m3u8 master playlist: varyantlar (kalite) + EXT-X-MEDIA altyazi izleri;
//      H.264 (avc1) codec'li varyant tercih edilir.
//
// v1.0.1 DEGISIKLIKLERI (yeni CLI scraper analiziyle):
//   - .ajax-data[data-id] bloklari: bazen oynatici HTML'i scx yerine bu sifreli
//     bloklardan gelir (base64(tersten) + tek bayt XOR, anahtar String(no)+"ajax").
//     Bloklar cozulup icindeki iframe embed / dogrudan m3u8 adresleri kaynaga eklenir.
//   - RapidVid embed 404/engel donerse ayni video kimligi farkli yol oneklerinde de
//     durabilir: vx/vod/pt/fl/fastly adaylari sirayyla denenir.
//   - Oynatici config'inin yeni anahtarlari (r, c) bilinmeyen alan olarak atlanir;
//     jeton akisi (b, p, s, g) degismemistir.
// NOT: Site yalnizca FILM icerir (bolum/season yapisi yoktur); getStreams'in
// season/episode parametreleri bu saglayicida kullanilmaz. RapidVid TR-only'dir;
// kullanici TR IP ile erisir (Nuvio cihazi), sandbox testlerinde embed 404 doner.
//
// NUVIO SOZLESMESI: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//
// HAYATA GERCEK ORTAMDA (Hermes): async/await YOK — tamami Promise zinciri, ES5 tarzidir.
// Buffer/URL/vm yok: saf JS b64/hex/utf8 cozuculer ve bracket tarayici kullanilir
// (HDFilmDelisi/FilmIzyon eklentileriyle ayni altyapi).
// ==========================================================================================

var BASE_URL = 'https://www.fullhdfilmizlesene.now';
var SITE_HOST = 'fullhdfilmizlesene.now'; // XOR anahtarinda "www." atilir
var IMG_BASE = 'https://img.fullhdfilmizlesene.now';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var NL = String.fromCharCode(10);   // satir sonu
var CR = String.fromCharCode(13);   // satir basi
var TAB = String.fromCharCode(9);   // tab
var WS = ' ' + NL + CR + TAB;       // bosluk sinifi icerigi

// ==========================================================================================
// 1) KARAKTER / METIN YARDIMCILARI
// ==========================================================================================

function decodeEntities(s) {
  var out = String(s || '');
  var pairs = [
    ['&nbsp;', ' '], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'],
    ['&quot;', DQ], ['&#39;', APOS], ['&#039;', APOS], ['&apos;', APOS],
    ['&rsquo;', String.fromCharCode(8217)], ['&lsquo;', String.fromCharCode(8216)],
    ['&mdash;', String.fromCharCode(8212)], ['&ndash;', String.fromCharCode(8211)],
    ['&uuml;', 'u'], ['&ouml;', 'o'], ['&ccedil;', 'c'],
  ];
  for (var i = 0; i < pairs.length; i++) {
    while (out.indexOf(pairs[i][0]) !== -1) out = out.split(pairs[i][0]).join(pairs[i][1]);
  }
  var dec = new RegExp('&#([0-9]+);', 'g');
  out = out.replace(dec, function (mm, d) { return String.fromCharCode(parseInt(d, 10)); });
  var hex = new RegExp('&#x([0-9A-Fa-f]+);', 'gi');
  out = out.replace(hex, function (mm, h) { return String.fromCharCode(parseInt(h, 16)); });
  return out;
}

function stripTags(html) {
  var t = String(html || '');
  var scriptRe = new RegExp('<script[^]*?</script>', 'gi');
  t = t.replace(scriptRe, ' ');
  var styleRe = new RegExp('<style[^]*?</style>', 'gi');
  t = t.replace(styleRe, ' ');
  var brRe = new RegExp('<br\\s*/?>', 'gi');
  t = t.replace(brRe, ' ');
  var tagRe = new RegExp('<[^>]+>', 'g');
  t = t.replace(tagRe, ' ');
  return decodeEntities(t.replace(new RegExp('[ ' + WS + ']+', 'g'), ' ')).trim();
}

function toInt(v) {
  var n = parseInt(String(v || '').replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function reverseString(s) {
  var out = '';
  var str = String(s || '');
  for (var i = str.length - 1; i >= 0; i--) out += str.charAt(i);
  return out;
}

function rot13(s) {
  var out = '';
  var str = String(s || '');
  for (var i = 0; i < str.length; i++) {
    var c = str.charAt(i);
    var lower = c.toLowerCase();
    if (lower >= 'a' && lower <= 'z') {
      out += String.fromCharCode(str.charCodeAt(i) + (lower < 'n' ? 13 : -13));
    } else {
      out += c;
    }
  }
  return out;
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

/** Ad'den slug tahmini: "The Odyssey" -> "the-odyssey" */
function slugifyName(s) {
  return normalizeTitle(String(s || '')).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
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

/** Kok/relative URL'leri taban adresine baglar (URL sinifi yok). */
function resolveUrl(base, rel) {
  if (!rel) return rel;
  var r = String(rel).replace('&amp;', '&');
  if (r.indexOf('http://') === 0 || r.indexOf('https://') === 0) return r;
  if (r.indexOf('//') === 0) return 'https:' + r;
  if (r.charAt(0) === '/') {
    var slash = base.indexOf('/', base.indexOf('://') + 3);
    return (slash === -1 ? base : base.substring(0, slash)) + r;
  }
  var cut = base.lastIndexOf('/');
  return base.substring(0, cut + 1) + r;
}

// ==========================================================================================
// 2) SAF KOD COZUCULER (Hermes icin Buffer/atob yerine)
// ==========================================================================================

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function () {
  for (var i = 0; i < B64_ALPHABET.length; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
})();

/** Base64 metni -> bayt dizisi (url-safe karakterler once standartlastirilir). */
function b64Decode(str) {
  var s = String(str || '').replace(new RegExp('[\\r\\n\\s]+', 'g'), '')
    .replace(/-/g, '+').replace(/_/g, '/');
  var out = [];
  var bits = 0;
  var acc = 0;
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

/** UTF-8 metin -> bayt dizisi (b64Encode icin). */
function utf8Bytes(str) {
  var out = [];
  var s = String(str || '');
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
      var c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
        var cp = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00);
        out.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
        i++;
        continue;
      }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
    else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
  }
  return out;
}

/** Metin -> base64 (dolgulu). */
function b64Encode(str) {
  var bytes = utf8Bytes(str);
  var out = '';
  var i;
  for (i = 0; i + 2 < bytes.length; i += 3) {
    var n1 = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_ALPHABET.charAt((n1 >> 18) & 63) + B64_ALPHABET.charAt((n1 >> 12) & 63) +
      B64_ALPHABET.charAt((n1 >> 6) & 63) + B64_ALPHABET.charAt(n1 & 63);
  }
  var rem = bytes.length - i;
  if (rem === 1) {
    var n2 = bytes[i] << 16;
    out += B64_ALPHABET.charAt((n2 >> 18) & 63) + B64_ALPHABET.charAt((n2 >> 12) & 63) + '==';
  } else if (rem === 2) {
    var n3 = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_ALPHABET.charAt((n3 >> 18) & 63) + B64_ALPHABET.charAt((n3 >> 12) & 63) +
      B64_ALPHABET.charAt((n3 >> 6) & 63) + '=';
  }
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

/** Base64 metni -> UTF-8 metin. */
function b64DecodeText(str) {
  return utf8Decode(b64Decode(str));
}

function hexToBytes(hex) {
  var out = [];
  var s = String(hex || '');
  for (var i = 0; i + 1 < s.length; i += 2) {
    out.push(parseInt(s.substring(i, i + 2), 16));
  }
  return out;
}

/** Metnin icindeki ilk string literalinin icerigini dondurur ('...'.split('|') gibi). */
function extractFirstStringLiteral(s) {
  var t = String(s || '');
  var i = 0;
  while (i < t.length && t.charAt(i) !== DQ && t.charAt(i) !== APOS) i++;
  if (i >= t.length) return null;
  var quote = t.charAt(i);
  var j = i + 1;
  while (j < t.length) {
    if (t.charAt(j) === '\\') { j += 2; continue; }
    if (t.charAt(j) === quote) return t.substring(i + 1, j);
    j++;
  }
  return null;
}

/** Verilen acilis karakterinden eslesen kapatis konumu (string literalleri atlanir). */
function matchBracket(src, start, open, close) {
  var depth = 0;
  var quote = null;
  for (var i = start; i < src.length; i++) {
    var ch = src.charAt(i);
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === DQ || ch === APOS) { quote = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Virgulleri sadece en ust derinlikte bolen string-duyarli ayirici. */
function splitTopLevel(src) {
  var out = [];
  var depth = 0;
  var quote = null;
  var cur = '';
  for (var i = 0; i < src.length; i++) {
    var ch = src.charAt(i);
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += src.charAt(i + 1) || ''; i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === DQ || ch === APOS) { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; cur += ch; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.replace(new RegExp('[' + WS + ']', 'g'), '') !== '') out.push(cur);
  return out;
}

/** JS string literali ('...' veya "...") icini cozer. */
function unquoteJsString(s) {
  var t = String(s || '').trim();
  if (t.length >= 2) {
    var first = t.charAt(0);
    var last = t.charAt(t.length - 1);
    if ((first === DQ && last === DQ) || (first === APOS && last === APOS)) {
      t = t.substring(1, t.length - 1);
    }
  }
  var out = '';
  for (var i = 0; i < t.length; i++) {
    var c = t.charAt(i);
    if (c !== '\\') { out += c; continue; }
    var n = t.charAt(i + 1);
    i++;
    if (n === 'n') out += NL;
    else if (n === 't') out += TAB;
    else if (n === 'r') out += CR;
    else if (n === '0') out += String.fromCharCode(0);
    else if (n === 'x' || n === 'u') {
      var len = n === 'x' ? 2 : 4;
      var code = parseInt(t.substring(i + 1, i + 1 + len), 16);
      if (Number.isFinite(code)) { out += String.fromCharCode(code); i += len; }
      else out += n;
    } else out += n;
  }
  return out;
}

// ==========================================================================================
// 3) SITE SIFRELEME (canli sayfa analizinden)
// ==========================================================================================

/** "v2...." degerini cozer: ters -> base64 -> XOR((hostname|fmx)). */
function decodeDataQ(value, host) {
  var t = String(value || '');
  if (!t) return '';
  var h = String(host || SITE_HOST);
  if (t.indexOf('v2.') !== 0) {
    // eski surum: duz base64
    return b64DecodeText(t);
  }
  var e = reverseString(t.substring(3)).replace(/-/g, '+').replace(/_/g, '/');
  e += '==='.substring((e.length + 3) % 4);
  var raw = b64Decode(e);
  var keyStr = h.replace(/^www\./, '') + '|fmx';
  var kb = [];
  for (var i = 0; i < keyStr.length; i++) kb.push(keyStr.charCodeAt(i) & 0xFF);
  var outBytes = [];
  for (var j = 0; j < raw.length; j++) {
    outBytes.push((raw[j] ^ kb[(7 * j + raw.length) % kb.length] ^ (13 * j + 31)) & 255);
  }
  return utf8Decode(outBytes);
}

/** scx kaynak girdisini cozer: tt=base64 ad, sx.t/sx.p = ROT13+base64 embed. */
function decodeScx(scxRaw) {
  var out = [];
  var scx = scxRaw;
  if (typeof scxRaw === 'string') {
    try { scx = JSON.parse(scxRaw); } catch (e) { return out; }
  }
  if (!scx || typeof scx !== 'object') return out;
  var keys = Object.keys(scx);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var entry = scx[key] || {};
    var name = b64DecodeText(entry.tt || '');
    var src = {
      id: key,
      name: name || key,
      order: entry.order === undefined ? null : entry.order,
      parts: [],
    };
    var pick = function (arr, kind) {
      var list = (arr && typeof arr.length === 'number') ? arr : [];
      var res = [];
      for (var k = 0; k < list.length; k++) {
        var url = '';
        try {
          var r = rot13(String(list[k] || ''));
          url = b64DecodeText(r) || r;
        } catch (e2) { url = ''; }
        res.push({ kind: kind, index: kind === 'part' ? k + 1 : 1, url: url });
      }
      return res;
    };
    var sx = entry.sx || {};
    src.parts = pick(sx.p, 'part').concat(pick(sx.t, 'tek'));
    if (src.parts.length) out.push(src);
  }
  // order alanina gore sirala (varsa)
  out.sort(function (a, b) {
    var oa = a.order === null ? 9999 : Number(a.order);
    var ob = b.order === null ? 9999 : Number(b.order);
    return oa - ob;
  });
  return out;
}

/** Gecerli "q7x" jetonu uretir: base64(JSON).suffix. */
function mintToken(secret, g, ttlSeconds) {
  var ttl = ttlSeconds || 3600;
  var payload = JSON.stringify({
    e: Math.floor(Date.now() / 1000) + ttl,
    t: 'g', v: 2, g: Number(g), s: String(secret || ''),
  });
  return b64Encode(payload) + '.' + Math.random().toString(36).substring(2, 12);
}

/** \xNN / hex kacisli degeri duz metne cevirir. */
function decodeHexish(value) {
  var s = String(value || '').trim();
  if (!s) return '';
  if (/\\x[0-9a-fA-F]{2}/.test(s)) {
    var bytes = [];
    var re = /\\x([0-9a-fA-F]{2})/g;
    var m;
    while ((m = re.exec(s)) !== null) bytes.push(parseInt(m[1], 16));
    var head = s.replace(/\\x[0-9a-fA-F]{2}/g, '');
    return head + utf8Decode(bytes);
  }
  if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0 && s.length >= 20) {
    return utf8Decode(hexToBytes(s));
  }
  return s;
}

/** .ajax-data[data-id] bloklarindaki sifreli HTML'i cozer:
 *  base64(tersten) + tek bayt XOR; maske = String(no)+"ajax" anahtarindan turetilir. */
function decodeAjaxData(id, no) {
  try {
    var key = String(no) + 'ajax';
    var mask = 255 & (key.charCodeAt(0) ^ key.length);
    var a = reverseString(String(id)).replace(/-/g, '+').replace(/_/g, '/');
    a += '==='.substring((a.length + 3) % 4);
    var bytes = b64Decode(a);
    for (var i = 0; i < bytes.length; i++) bytes[i] = (bytes[i] ^ mask) & 255;
    return utf8Decode(bytes);
  } catch (e) { return ''; }
}

/** Packed (Dean Edwards) oynatici kodunu eval'siz acar: token degistirme algoritmasi. */
function baseN(c, a) {
  var out = '';
  var n = c;
  do {
    var d = n % a;
    out = (d > 35 ? String.fromCharCode(d + 29) : d.toString(36)) + out;
    n = parseInt(String(n / a), 10);
  } while (n > 0);
  return out;
}

function unpackPacked(code) {
  try {
    var src = String(code || '');
    var headRe = new RegExp('(?:eval\\s*\\(\\s*)?function\\s*\\(\\s*p\\s*,\\s*a\\s*,\\s*c\\s*,\\s*k\\s*,\\s*e\\s*,\\s*[dr]\\s*\\)\\s*\\{');
    var m = headRe.exec(src);
    if (!m) return null;
    var funcStart = m.index;
    var braceStart = m.index + m[0].length - 1;
    var braceEnd = matchBracket(src, braceStart, '{', '}');
    if (braceEnd < 0) return null;
    var i = braceEnd + 1;
    while (i < src.length && WS.indexOf(src.charAt(i)) !== -1) i++;
    if (src.charAt(i) !== '(') return null;
    var parenEnd = matchBracket(src, i, '(', ')');
    if (parenEnd < 0) return null;
    var args = splitTopLevel(src.substring(i + 1, parenEnd));
    if (args.length < 4) return null;
    var payload = unquoteJsString(args[0]);
    var a = parseInt(args[1], 10);
    var cCount = parseInt(args[2], 10);
    if (!Number.isFinite(a) || !Number.isFinite(cCount)) return null;
    var kRaw = extractFirstStringLiteral(args[3]);
    if (kRaw === null) {
      // dizi formu: ['a','b','c']
      var arrSrc = args[3].trim();
      if (arrSrc.charAt(0) === '[') {
        try { kRaw = null; kRaw = JSON.parse(arrSrc.replace(/'/g, DQ)).join('|'); } catch (e2) { kRaw = null; }
      }
    }
    if (kRaw === null) return null;
    var k = kRaw.split('|');
    // Iki e() varyanti: duz base36 (tarayici kontrolu) ya da radix-a konumlu
    var flat36 = /e\s*=\s*function\s*\(\s*c\s*\)\s*\{\s*return\s*c\.toString\(36\)\s*\}/.test(src);
    for (var c = cCount - 1; c >= 0; c--) {
      var word = k[c];
      if (word) {
        var re = new RegExp('\\b' + (flat36 ? c.toString(36) : baseN(c, a)) + '\\b', 'g');
        payload = payload.replace(re, word);
      }
    }
    console.log('[FullHDFilmizlesene][player] packed oynatici kodu acildi (' + payload.length + ' bayt)');
    return payload;
  } catch (e) { return null; }
}

// ==========================================================================================
// 4) HTML YARDIMCILARI
// ==========================================================================================

function allMatches(html, re) {
  var out = [];
  var r = new RegExp(re.source, re.flags.indexOf('g') === -1 ? re.flags + 'g' : re.flags);
  var m;
  while ((m = r.exec(html)) !== null) {
    out.push(m);
    if (m.index === r.lastIndex) r.lastIndex++;
  }
  return out;
}

function attr(tag, name) {
  var re = new RegExp(name + '\\s*=\\s*[' + DQ + APOS + ']([^' + DQ + APOS + ']*)[' + DQ + APOS + ']', 'i');
  var m = re.exec(tag);
  return m ? decodeEntities(m[1]) : null;
}

function grab(html, re) {
  var m = re.exec(html);
  return m ? m[1] : null;
}

function jsonLdBlocks(html) {
  var blocks = allMatches(html, /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  var out = [];
  for (var i = 0; i < blocks.length; i++) {
    try { out.push(JSON.parse(decodeEntities(blocks[i][1].trim()))); } catch (e) { /* bozuk blok atlanir */ }
  }
  return out;
}

/** Movie / TVSeries / Episode JSON-LD kaydini bulur. */
function findJsonLd(html) {
  var blocks = jsonLdBlocks(html);
  var ldTypes = ['Movie', 'TVSeries', 'Episode'];
  for (var i = 0; i < blocks.length; i++) {
    var b = blocks[i];
    if (ldTypes.indexOf(b['@type']) !== -1) return b;
    if (b['@graph'] && typeof b['@graph'].length === 'number') {
      for (var j = 0; j < b['@graph'].length; j++) {
        if (ldTypes.indexOf(b['@graph'][j]['@type']) !== -1) return b['@graph'][j];
      }
    }
  }
  return blocks[0] || null;
}

function metaContent(html, prop) {
  var re1 = new RegExp('<meta[^>]+(?:property|name)\\s*=\\s*[' + DQ + APOS + ']' + prop + '[' + DQ + APOS + '][^>]*>', 'i');
  var m = re1.exec(html);
  if (m) return attr(m[0], 'content');
  var re2 = new RegExp('<meta[^>]+content\\s*=\\s*[' + DQ + APOS + ']([^' + DQ + APOS + ']*)[' + DQ + APOS + '][^>]*(?:property|name)\\s*=\\s*[' + DQ + APOS + ']' + prop + '[' + DQ + APOS + '][^>]*>', 'i');
  m = re2.exec(html);
  return m ? decodeEntities(m[1]) : null;
}

/** Sayfadaki <script data-q> oynatici config'ini cozer. */
function parsePlayerConfig(html) {
  var m = /<script[^>]*\bdata-q\s*=\s*["']([^"']+)["'][^>]*>/i.exec(html);
  if (!m) return null;
  var raw = decodeDataQ(m[1], SITE_HOST);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

/** Sayfadaki var scx = {...} blogunu cozer. */
function parseScxRaw(html) {
  var m = /var\s+scx\s*=\s*(\{[\s\S]*?\});/.exec(html);
  if (m) {
    try { return JSON.parse(m[1]); } catch (e) { return null; }
  }
  return null;
}

/** Film detay meta'sini cikarir (baslik + yil + poster + aciklama). */
function parseDetail(html, url) {
  var ld = findJsonLd(html) || {};
  var h1 = grab(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i);
  var h2 = grab(html, new RegExp('<div[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*izle-titles[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>[\\s\\S]*?<h2[^>]*>([\\s\\S]*?)<\\/h2>', 'i'));
  var title = stripTags(h1) || ld.name || metaContent(html, 'og:title') || '';
  var altTitle = stripTags(h2) || ld.alternateName || null;

  var posterTag = grab(html, new RegExp('<img[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\bic-afis\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>', 'i'));
  var poster = (posterTag ? attr(posterTag, 'src') : null) || ld.image || metaContent(html, 'og:image');

  var description = stripTags(grab(html, new RegExp('<div[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\bozet-ic\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>([\\s\\S]*?)<\\/div>', 'i'))) ||
    stripTags(ld.description) || '';

  var year = toInt(String(ld.dateCreated || '').substring(0, 4)) ||
    toInt(String(ld.datePublished || webPageDate(html) || '').substring(0, 4));

  var imdbId = grab(html, /imdb\.com\/title\/(tt\d+)/i);

  return {
    url: url,
    slug: filmSlugFromUrl(url),
    title: title,
    originalTitle: (altTitle && altTitle !== title) ? altTitle : null,
    description: description,
    year: year,
    poster: poster || null,
    imdbId: imdbId || null,
  };
}

function webPageDate(html) {
  var blocks = jsonLdBlocks(html);
  for (var i = 0; i < blocks.length; i++) {
    var g = blocks[i]['@graph'];
    if (g && typeof g.length === 'number' && g[0]) {
      return g[0].datePublished || g[0].dateCreated || '';
    }
  }
  return '';
}

/** /film/<slug>/ adresinden slug ayiklar (regex yerine split). */
function filmSlugFromUrl(url) {
  var parts = String(url || '').split('/film/');
  if (parts.length < 2 || !parts[1]) return null;
  return parts[1].split('/')[0] || null;
}

/** /arama/<metin> yedek arama sayfasindaki film kartlarini cozer. */
function parseFilmList(html) {
  var films = [];
  var items = allMatches(html, new RegExp('<li[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\bfilm\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>([\\s\\S]*?)<\\/li>', 'gi'));
  for (var i = 0; i < items.length; i++) {
    var li = items[i][1];
    var a = new RegExp('<a[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\btt\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*href=[' + DQ + APOS + ']([^' + DQ + APOS + ']+)[' + DQ + APOS + '][^>]*>([\\s\\S]*?)<\\/a>', 'i').exec(li);
    if (!a) continue;
    var href = decodeEntities(a[1]);
    var slug = filmSlugFromUrl(href);
    var title = stripTags(grab(li, new RegExp('<span[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\bfilm-title\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>([\\s\\S]*?)<\\/span>', 'i'))) ||
      stripTags(a[2]);
    var kt = stripTags(grab(li, new RegExp('<span[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\bkt\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>([\\s\\S]*?)<\\/span>', 'i')) || '');
    var year = toInt(stripTags(grab(li, new RegExp('<span[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\bfilm-yil\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>([\\s\\S]*?)<\\/span>', 'i')) || ''));
    var posterTag = grab(li, new RegExp('<img[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*\\bafis\\b[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>', 'i'));
    var poster = null;
    if (posterTag) {
      poster = attr(posterTag, 'data-src') || null;
      if (!poster) {
        var ss = attr(posterTag, 'data-srcset');
        if (ss) poster = ss.split(',')[0].trim().split(new RegExp('[' + WS + ']+'))[0];
      }
      if (!poster) {
        var src = attr(posterTag, 'src');
        if (src && /^data:/i.test(src) === false) poster = src;
      }
    }
    if (!poster) {
      var srcSet = grab(li, /<source[^>]+srcset=["']([^"']+)["']/i);
      if (srcSet) poster = srcSet.split(',')[0].trim().split(new RegExp('[' + WS + ']+'))[0];
    }
    if (slug && title) {
      films.push({
        title: title,
        originalTitle: kt || null,
        slug: slug,
        url: /^https?:/i.test(href) ? href : BASE_URL + '/film/' + slug + '/',
        year: year || null,
        poster: poster || null,
      });
    }
  }
  return films;
}

// ==========================================================================================
// 5) HTTP KATMANI
// ==========================================================================================

var _lastRequestAt = 0;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  // Site 429 rate-limit uyguluyor; istekler arasinda guvenli aralik birakilir
  var wait = _lastRequestAt + 1200 - Date.now();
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

/** URL site ana makinesine mi ait? (translate proxy yalnizca site sayfalari icin) */
function isSiteHostUrl(url) {
  var m = /^https?:\\/\\/([^\\/?#]+)/i.exec(String(url || ''));
  if (!m) return false;
  var host = m[1].toLowerCase().replace(/^www\\./, '');
  var siteHost = String(SITE_HOST || '').toLowerCase();
  return host === siteHost || host.indexOf('.' + siteHost) !== -1;
}

/** Site adresini Google Translate proxy adresine cevirir (Kotlin SiteHttp.translateUrl ile ayni).
 *  Site TR disi verimerkezi IP'lerine 404/403 dondururse sayfa translate.goog uzerinden cekilir. */
function translateProxyUrl(url) {
  if (!isSiteHostUrl(url)) return null;
  var m = /^(https?:\\/\\/)([^\\/?#]+)(\\/[^?#]*)?(\\?[^#]*)?([#].*)?$/.exec(String(url || ''));
  if (!m) return null;
  var host = m[2].toLowerCase().replace(/^www\\./, '');
  var trParams = '_x_tr_sl=tr&_x_tr_tl=en&_x_tr_hl=en';
  return 'https://' + host.replace(/\\./g, '-') + '.translate.goog' + (m[3] || '/') +
    (m[4] ? m[4] + '&' : '?') + trParams;
}

/** Tum istekler buradan gecer; ag hatasinda 2 kez, 429/5xx'te uzun geri cekilme ile yeniden dener. */
function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  var BACKOFF = [2000, 4000, 8000];
  return throttle().then(function () {
    var init = {
      method: opts.method || 'GET',
      headers: Object.assign(baseHeaders(opts.referer, opts.accept), opts.extraHeaders || {}),
    };
    if (opts.body !== undefined && opts.body !== null) init.body = opts.body;
    return fetch(url, init).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body };
      });
    });
  }).then(function (r) {
    // Site TR disi verimerkezi IP'lerine 404/403/challenge dondurebilir:
    // site sayfalari Google Translate proxy uzerinden bir kez daha denenir (v1.2.0).
    var pageHead = String(r.body || '').substring(0, 2000);
    var challenge = /Just a moment|cf_chl|challenge-platform|cf-browser-verification/i.test(pageHead);
    if ((r.status === 404 || r.status === 403 || challenge) && !opts._viaProxy && isSiteHostUrl(url)) {
      var proxied = translateProxyUrl(url);
      if (proxied) {
        console.log('[FullHDFilmizlesene][http] ' + r.status + ' -> translate.goog proxy deneniyor: ' + url);
        var proxyOpts = Object.assign({}, opts, { _viaProxy: true });
        return siteGet(proxied, proxyOpts).then(function (pr) {
          if (pr.status === 200) return pr;
          return r; // proxy de basarisizsa orijinal yaniti dondur
        }).catch(function () { return r; });
      }
    }
    if ((r.status === 429 || r.status >= 500) && n < 2) {
      var wait = BACKOFF[Math.min(n, BACKOFF.length - 1)];
      console.log('[FullHDFilmizlesene][http] ' + r.status + ' -> ' + wait + 'ms beklenip yeniden deneniyor: ' + url);
      return sleep(wait).then(function () { return siteGet(url, opts, n + 1); });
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

// ==========================================================================================
// 6) ARAMA (JSONP autocomplete + /arama yedegi)
// ==========================================================================================

function searchSite(query) {
  var q = encodeURIComponent(String(query || '').trim());
  var url = BASE_URL + '/autocomplete/q.php?q=' + q + '&callback=x';
  return siteGet(url, { accept: '*/*' }).then(function (r) {
    var out = [];
    if (r.status === 200) {
      var text = String(r.body || '').trim();
      var m = /x\\(([\\s\\S]*)\\)\\s*;?\\s*$/.exec(text);
      if (m) {
        try {
          var arr = JSON.parse(m[1]);
          for (var i = 0; i < arr.length; i++) {
            var it = arr[i];
            if (!it || !it.dizilink) continue;
            out.push({
              title: it.baslik || '',
              originalTitle: it.altbaslik || null,
              slug: it.dizilink,
              url: BASE_URL + '/' + (it.prefix || 'film') + '/' + it.dizilink + '/',
              year: toInt(it.yil),
              poster: it.vidresim || null,
              kind: it.tarz || null,
            });
          }
        } catch (e) { /* JSONP bozuk; yedege dusulur */ }
      }
    }
    if (!out.length) {
      return siteGet(BASE_URL + '/arama/' + encodeURIComponent(String(query || '').replace(new RegExp('[' + WS + ']+', 'g'), '+')))
        .then(function (r2) {
          if (r2.status !== 200) return [];
          return parseFilmList(r2.body);
        }).catch(function () { return []; });
    }
    return out;
  }).catch(function () { return []; });
}

/** Adaylari TMDB ad/yil ile puanlar; en iyi 2 aday doner. */
function rankCandidates(list, names, year) {
  var scored = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i];
    var best = 0;
    for (var n = 0; n < names.length; n++) {
      var qn = normalizeForCompare(names[n]);
      if (!qn) continue;
      var tn = normalizeForCompare(c.title || '');
      var on = normalizeForCompare(c.originalTitle || '');
      var sn = normalizeForCompare(c.slug || '');
      var score = 0;
      if (tn === qn || on === qn || sn === qn) score = 100;
      else if (tn.indexOf(qn) !== -1 || qn.indexOf(tn) !== -1 && tn.length) score = 60;
      else score = Math.round(diceSimilarity(c.title || '', names[n]) / 2);
      if (on && on !== tn) {
        if (on === qn) score = Math.max(score, 100);
        else score = Math.max(score, Math.round(diceSimilarity(c.originalTitle, names[n]) / 2));
      }
      if (score > best) best = score;
    }
    var total = best;
    if (c.year && year) {
      var diff = Math.abs(c.year - year);
      if (diff === 0) total += 25;
      else if (diff === 1) total += 12;
      else total -= 15;
    }
    scored.push({ card: c, score: total });
  }
  scored.sort(function (a, b) { return b.score - a.score; });
  return scored.slice(0, 2).map(function (x) { return x.card; });
}

// ==========================================================================================
// 7) TMDB / CINEMETA META COZUMLEME
// ==========================================================================================

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + encodeURIComponent(String(id)) + '?api_key=' + TMDB_API_KEY + '&language=tr-TR';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB HTTP ' + r.status + ': ' + id);
    var j = JSON.parse(r.body);
    var names = [j.name || j.title];
    if (j.original_name) names.push(j.original_name);
    if (j.original_title) names.push(j.original_title);
    var date = j.first_air_date || j.release_date || '';
    return {
      names: names,
      year: toInt(String(date).substring(0, 4)),
      type: type,
    };
  });
}

/** IMDB id'yi TMDB /find uzerinden cozer. */
function fetchTmdbFind(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/find/' + encodeURIComponent(String(id)) + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&external_source=imdb_id';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) return null;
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
      year: toInt(String(date).substring(0, 4)),
      type: type,
    };
  }).catch(function () {
    return null;
  });
}

function fetchCinemetaMeta(id, mediaType) {
  var types = mediaType === 'movie' ? ['movie', 'series'] : ['series', 'movie'];
  var idx = 0;
  function tryType() {
    if (idx >= types.length) throw new Error('Cinemeta kaydi bulunamadi: ' + id);
    var url = CINEMETA_URL + types[idx++] + '/' + encodeURIComponent(String(id)) + '.json';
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
        year: meta.releaseInfo ? toInt(String(meta.releaseInfo).substring(0, 4)) : null,
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

/** TMDB/Cinemeta meta'sini toplar (baslik listesi + yil). */
function resolveMeta(id, mediaType) {
  var strId = String(id || '');
  var first = (strId.indexOf('tt') === 0)
    ? fetchTmdbFind(strId, mediaType)
    : fetchTmdbMeta(strId, mediaType);
  return first.then(function (meta) {
    if (meta && meta.names && meta.names[0]) return meta;
    return fetchCinemetaMeta(strId, mediaType);
  }).catch(function () {
    return fetchCinemetaMeta(strId, mediaType);
  });
}

// ==========================================================================================
// 8) OYNATICI COZUMLEME (RapidVid + genel embedler)
// ==========================================================================================

/** Sayfadaki gomulu kaynaklari (embed) cikarir: scx + ajax-data bloklari. */
function parseEmbeddedSources(html) {
  var sources = [];
  var decoded = decodeScx(parseScxRaw(html));
  for (var i = 0; i < decoded.length; i++) {
    var s = decoded[i];
    for (var p = 0; p < s.parts.length; p++) {
      sources.push({
        provider: s.name, providerId: s.id, kind: s.parts[p].kind, part: s.parts[p].index,
        embed: normalizeTurboEmbed(s.name, s.parts[p].url), resolved: false, stream: null, subtitles: [], errors: [],
      });
    }
  }
  // .ajax-data[data-id] bloklari: sifreli oynatici HTML'i (bazen scx yerine kullanilir)
  var blocks = allMatches(html, new RegExp('<[^>]*class=[' + DQ + APOS + '][^' + DQ + APOS + ']*ajax-data[^' + DQ + APOS + ']*[' + DQ + APOS + '][^>]*>', 'gi'));
  for (var x = 0; x < blocks.length; x++) {
    var blockTag = blocks[x][0];
    var bId = attr(blockTag, 'data-id');
    var bNo = attr(blockTag, 'data-no');
    if (!bId || !bNo) continue;
    var inner = decodeAjaxData(bId, bNo);
    if (!inner) continue;
    // Cozulen HTML'deki iframe embedleri (YouTube fragmanlari atlanir)
    var ifr = allMatches(inner, /<iframe[^>]*src=["']([^"']+)["'][^>]*>/gi);
    for (var y = 0; y < ifr.length; y++) {
      var iframeSrc = decodeEntities(ifr[y][1]);
      if (!iframeSrc || /youtube\\.com|youtu\\.be/i.test(iframeSrc)) continue;
      var dup1 = false;
      for (var d1 = 0; d1 < sources.length; d1++) {
        if (sources[d1].embed === iframeSrc) { dup1 = true; break; }
      }
      if (!dup1) {
        sources.push({
          provider: 'Ajax', providerId: 'ajax', kind: 'tek', part: 1,
          embed: iframeSrc, resolved: false, stream: null, subtitles: [], errors: [],
        });
      }
    }
    // Cozulen HTML'de dogrudan medya adresleri (m3u8/mpd/mp4)
    var med = allMatches(inner, /["'](https?:[^"'\\s]+\\.(?:m3u8|mpd|mp4)[^"'\\s]*)["']/gi);
    for (var z = 0; z < med.length; z++) {
      var mediaUrl = med[z][1].replace(/\\\\\//g, '/');
      var dup2 = false;
      for (var d2 = 0; d2 < sources.length; d2++) {
        if (sources[d2].embed === mediaUrl) { dup2 = true; break; }
      }
      if (!dup2) {
        sources.push({
          provider: 'Ajax', providerId: 'ajax', kind: 'tek', part: 1,
          embed: mediaUrl, resolved: false, stream: null, subtitles: [], errors: [],
        });
      }
    }
  }
  // Sayfadaki gomulu iframe'ler de kaynak listesine eklenir (src / data-src) (v1.2.0)
  var pageIfr = allMatches(html, /<iframe[^>]*(?:src|data-src)=["']([^"']+)["'][^>]*>/gi);
  for (var w = 0; w < pageIfr.length; w++) {
    var pvSrc = decodeEntities(pageIfr[w][1]).trim();
    if (!pvSrc || !/^https?:\\/\\//i.test(pvSrc)) continue;
    if (/youtube\\.com|youtu\\.be/i.test(pvSrc)) continue;
    var dup3 = false;
    for (var d3 = 0; d3 < sources.length; d3++) {
      if (sources[d3].embed === pvSrc) { dup3 = true; break; }
    }
    if (!dup3) {
      sources.push({
        provider: 'Iframe', providerId: 'iframe', kind: 'tek', part: 1,
        embed: pvSrc, resolved: false, stream: null, subtitles: [], errors: [],
      });
    }
  }
  return sources;
}

/** "turbo" kaynaklarinin adresi turbo.imgz.me/play/<id> bicimine cevrilir (site JS mantigi). */
function normalizeTurboEmbed(sourceName, url) {
  if (!/turbo/i.test(String(sourceName || ''))) return url;
  var m = /(?:movie|watch)\\/([^\\/?#]+)/i.exec(String(url || ''));
  var id = m ? m[1] : null;
  return id ? 'https://turbo.imgz.me/play/' + id : url;
}

/** K9L anahtarli karakter kaydirma (offset = key[i%3]%5+1). */
function shiftChars(text, key, sign) {
  var k = String(key || 'K9L');
  var out = '';
  for (var i = 0; i < text.length; i++) {
    var off = (k.charCodeAt(i % 3) % 5) + 1;
    out += String.fromCharCode((text.charCodeAt(i) + sign * off) & 255);
  }
  return out;
}

/** base64 -> binary string (latin1; her bayt tek karaktere maplenir). */
function b64ToBin(s) {
  try {
    var t = String(s || '');
    var bytes = b64Decode(t + '==='.slice((t.length + 3) % 4));
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  } catch (e) { return ''; }
}

/**
 * RapidVid "av()" sifrelemesi:
 *   ters -> base64 -> "K9L" karakter kaydirma -> base64  =>  m3u8 adresi
 * Sayfada av() tanimi yoksa (harici JS) bu yerel cozucu kullanilir.
 * Nuvio ortaminda vm/eval bulunmadigi icin CLI scraper'daki sayfa-ici
 * helper cagrisi (callPageHelper) atlandi; yerel cozucu yeterlidir.
 */
function decodeAvBlob(blob, key) {
  var raw = String(blob || '').trim();
  raw = raw.replace(new RegExp('^[' + DQ + APOS + ']'), '').replace(new RegExp('[' + DQ + APOS + ']$'), '');
  if (!raw || raw.length < 8) return null;
  var variants = [raw.split('').reverse().join(''), raw];
  var found = null;
  for (var vi = 0; vi < variants.length && !found; vi++) {
    var bin = b64ToBin(variants[vi]);
    if (!bin) continue;
    var signs = [1, -1];
    for (var si = 0; si < signs.length && !found; si++) {
      var shifted = shiftChars(bin, key, signs[si]);
      var dec = b64ToBin(shifted);
      // v1.2.0: dogrudan URL'nin yaninda JSON payload (window._p8) da kabul edilir
      if (dec && (/^https?:\\/\\//i.test(dec) || /^[\\{\\[]/.test(dec))) { found = dec; break; }
      if (/^https?:\\/\\//i.test(shifted) || /^[\\{\\[]/.test(shifted)) { found = shifted; break; }
    }
  }
  return found;
}

/** Altyazi dosyasi adresi mi? (vtt/srt/ttml/ass/ssa/sub) - stream sanilmamali. */
function isSubtitleUrl(url) {
  return /\\.(vtt|srt|ttml|ass|ssa|sub)(?:$|[?#])/i.test(String(url || ''));
}

/** "ad = { ... }" kalibindan JSON nesnesi cikarir (string literal duyarli). */
function extractJsonAfter(src, key) {
  var text = String(src || '');
  var re = new RegExp('(?:^|[^\\\\w$.])' + key + '\\s*=\\s*\\{', 'i');
  var m = re.exec(text);
  if (!m) return null;
  var braceStart = text.indexOf('{', m.index);
  if (braceStart < 0) return null;
  var braceEnd = matchBracket(text, braceStart, '{', '}');
  if (braceEnd < 0) return null;
  try { return JSON.parse(text.slice(braceStart, braceEnd + 1)); } catch (e) { return null; }
}

/** RapidVid "jwSetup" ayarlarindan kaynak + altyazi listesi. */
function parseJwSetup(page) {
  var out = { sources: [], tracks: [] };
  var js = extractJsonAfter(page, 'jwSetup');
  if (!js) return out;
  var list = function (v) { return (v && typeof v.length === 'number') ? v : (v ? [v] : []); };
  var i;
  var srcs = list(js.sources);
  for (i = 0; i < srcs.length; i++) {
    var s = srcs[i];
    if (!s) continue;
    var f = s.file || s.url || s.src || '';
    out.sources.push({
      file: f, url: f,
      label: s.label || s.name || '',
      type: s.type || '',
      lang: s.language || s.lang || '',
    });
  }
  var tracks = list(js.tracks);
  for (i = 0; i < tracks.length; i++) {
    var t = tracks[i];
    if (!t) continue;
    var f2 = t.file || t.url || t.src || '';
    out.tracks.push({
      file: f2, url: f2,
      label: t.label || t.name || '',
      kind: t.kind || '',
      lang: t.language || t.lang || '',
    });
  }
  return out;
}

/**
 * Tek bir "file" degerini m3u8 adresine cevirir.
 * Desteklenen bicimler: duz URL, \xNN kacisli, duz hex, av() sifreli,
 * eval(function(p,a,c,k...)) paketli.
 */
function resolveStreamValue(value, page) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  var avCall = new RegExp('^\\s*av\\s*\\(\\s*[' + DQ + APOS + ']([^' + DQ + APOS + ']+)[' + DQ + APOS + ']\\s*\\)\\s*;?\\s*$').exec(raw);
  if (avCall) raw = avCall[1];
  if (/^\\s*(?:eval\\s*\\(\\s*)?function\\s*\\(/i.test(raw)) {
    var un = unpackPacked(raw);
    if (un) raw = un;
  }
  var cands = [raw, decodeHexish(raw)];
  for (var i = 0; i < cands.length; i++) {
    var s = String(cands[i] || '').replace(/\\\\\//g, '/').replace(/\\\\+$/, '').replace(/^\\\\+/, '');
    if (/^https?:\\/\\//i.test(s)) return s;
  }
  var blob = decodeAvBlob(raw);
  // JSON payload (window._p8) stream olarak donmemeli; yalnizca URL kabul edilir
  if (blob && /^https?:\\/\\//i.test(blob)) return blob;
  return null;
}

/** Oynatici sayfasindan m3u8 + altyazilari cikarir.
 *  v1.1.0: resolveStreamValue zinciri (av/hex/packed/duz), av() sayfa taramasi,
 *  jwSetup kaynak/altyazi listesi ve isSubtitleUrl filtresi ekildi. */
function extractStreamFromPlayer(page) {
  var result = { stream: null, subtitles: [], raw: null, alternates: [] };
  var scan = function (text) {
    if (!text) return;
    var m;
    var fileRe = /\\\\?"file\\\\?"\\s*:\s*\\\\?"((?:[^"\\\\]|\\\\.)*?)\\\\?"/g;
    while ((m = fileRe.exec(text)) !== null) {
      var decoded = resolveStreamValue(m[1], page);
      if (!result.stream && decoded && !isSubtitleUrl(decoded)) {
        result.stream = decoded;
        result.raw = m[1];
      }
    }
    var capRe = /captions"\\s*,\\s*"file"\\s*:\\s*"([^"]+)"\\s*,\\s*"label"\\s*:\s*"([^"]+)"/g;
    while ((m = capRe.exec(text)) !== null) {
      result.subtitles.push({ url: m[1].replace(/\\\\\//g, '/'), label: m[2] });
    }
    var altRe = /"label"\\s*:\\s*"([^"]*)"\\s*,\\s*"file"\\s*:\\s*"([^"]+)"/g;
    while ((m = altRe.exec(text)) !== null) {
      var exists = result.subtitles.some(function (s) { return s.url === m[2]; });
      if (!exists) result.subtitles.push({ url: m[2].replace(/\\\\\//g, '/'), label: m[1] });
    }
    if (!result.stream) {
      var direct = /"(https?:\\\\?\\/\\\\?\\/[^"'\\s]+\\.m3u8[^"'\\s]*)"/i.exec(text);
      if (direct) result.stream = direct[1].replace(/\\\\\//g, '/').replace(/\\\\+$/, '');
    }
  };
  scan(page);
  // RapidVid yeni bicimi: window._p8 = '<av-token>' -> URL ya da JSON payload (cm/tm/m/i + ct) (v1.2.0)
  if (!result.stream) {
    var p8m = new RegExp('window\\\\._p8\\\\s*=\\\\s*[' + DQ + APOS + ']([^' + DQ + APOS + ']+)[' + DQ + APOS + ']').exec(page);
    if (p8m) {
      var p8json = decodeAvBlob(p8m[1], 'K9L');
      if (p8json && /^https?:\\/\\//i.test(p8json)) {
        // token dogrudan m3u8 adresi
        result.stream = p8json;
        result.raw = 'window._p8';
      } else if (p8json) {
        // token JSON payload: cm/tm/m/i akislari + ct altyazilari
        var p8 = parseRapidVidPayload(p8json);
        if (p8.streams.length) {
          result.stream = p8.streams[0];
          result.raw = 'window._p8';
          result.alternates = p8.streams.slice(1);
        }
        for (var pi = 0; pi < p8.subtitles.length; pi++) {
          var ps = p8.subtitles[pi];
          var pSeen = false;
          for (var pq = 0; pq < result.subtitles.length; pq++) {
            if (result.subtitles[pq].url === ps.url) { pSeen = true; break; }
          }
          if (!pSeen) result.subtitles.push(ps);
        }
      }
    }
  }
  if (!result.stream) {
    var unpacked = unpackPacked(page);
    if (unpacked) {
      scan(unpacked);
      if (!result.raw) result.raw = 'eval-unpacked';
    }
  }
  // av('...') cagrilari (yerel cozucu ile)
  var m2;
  var avRe = new RegExp('\\\\bav\\\\s*\\\\(\\\\s*[' + DQ + APOS + ']([A-Za-z0-9+/=_\\\\-]{8,})[' + DQ + APOS + ']\\\\s*\\\\)', 'g');
  while (!result.stream && (m2 = avRe.exec(page)) !== null) {
    var avUrl = resolveStreamValue(m2[1], page);
    if (avUrl) {
      result.stream = avUrl;
      result.raw = 'av(' + m2[1].slice(0, 24) + '...)';
    }
  }
  // jwSetup: kaynak + altyazi listesi
  var js = parseJwSetup(page);
  var ji;
  for (ji = 0; ji < js.sources.length && !result.stream; ji++) {
    var su = resolveStreamValue(js.sources[ji].file, page);
    if (su) {
      result.stream = su;
      result.raw = 'jwSetup:' + (js.sources[ji].label || js.sources[ji].type || 'source');
    }
  }
  for (ji = 0; ji < js.tracks.length; ji++) {
    var tu = resolveStreamValue(js.tracks[ji].file, page);
    if (!tu) continue;
    var tExists = result.subtitles.some(function (s) { return s.url === tu; });
    if (!tExists) result.subtitles.push({ url: tu, label: js.tracks[ji].label || js.tracks[ji].lang || 'sub' });
  }
  if (!result.stream) {
    var direct2 = /"(https?:\\\\?\\/\\\\?\\/?[^"'\\s]+\\.m3u8[^"'\\s]*)"/i.exec(page);
    if (direct2) result.stream = direct2[1].replace(/\\\\\//g, '/').replace(/\\\\+$/, '');
  }
  return result;
}

/** RapidVid yol onekleri: ayni video kimligi farkli prefix'lerde durabilir. */
var RAPIDVID_PREFIXES = ['vx', 'vod', 'pt', 'fl', 'fastly'];

// ==========================================================================================
// 8b) YENI EMBED COZUCULER (TurboImgz / TRPlayer / VidMoxy — Kotlin scraper ile ayni)
// ==========================================================================================

/** RapidVid yeni bicimindeki JSON payload'i cozer: cm/tm/m/i m3u8'leri + ct altyazilari. */
function parseRapidVidPayload(jsonText) {
  var out = { streams: [], subtitles: [] };
  var t = String(jsonText || '').trim();
  if (t.charAt(0) !== '{') return out;
  var j = null;
  try { j = JSON.parse(t); } catch (e) { return out; }
  if (!j || typeof j !== 'object') return out;
  var keys = ['cm', 'tm', 'm', 'i'];
  for (var i = 0; i < keys.length; i++) {
    var u = j[keys[i]];
    if (typeof u === 'string' && /^https?:\\/\\//i.test(u) && out.streams.indexOf(u) === -1) {
      out.streams.push(u);
    }
  }
  var ct = (j.ct && typeof j.ct.length === 'number') ? j.ct : [];
  for (var c = 0; c < ct.length; c++) {
    var tr = ct[c];
    if (!tr) continue;
    var f = String(tr.file || '').replace(/\\\\\//g, '/');
    if (/^https?:\\/\\//i.test(f)) {
      out.subtitles.push({ url: f, label: tr.label || 'Türkçe' });
    }
  }
  return out;
}

/** Embed sayfasini ceker; {status, body} doner. */
function embedGet(embedUrl, referer) {
  return siteGet(embedUrl, { referer: referer || BASE_URL + '/' }).then(function (r) {
    return { status: r.status, body: String(r.body || '') };
  });
}

/** TurboImgz: sayfadaki `file: "..."` degeri dogrudan m3u8 adresidir. */
function resolveTurboImgz(embedUrl, referer) {
  var out = { provider: 'TurboImgz', embed: embedUrl, stream: null, subtitles: [], errors: [] };
  return embedGet(embedUrl, referer).then(function (p) {
    if (p.status !== 200) { out.errors.push('embed ' + p.status + ': ' + embedUrl); return out; }
    var m = new RegExp('file:\\s*[' + DQ + APOS + ']([^' + DQ + APOS + ']+)[' + DQ + APOS + ']').exec(p.body);
    if (!m) { out.errors.push('file alani bulunamadi'); return out; }
    var url = m[1].replace(/\\\\\//g, '/');
    if (!/^https?:\\/\\//i.test(url)) { out.errors.push('file URL degil'); return out; }
    out.stream = url;
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
  });
}

/** TRPlayer: var video = {"uid":..,"md5":..,"id":..} -> <origin>/m3u8/<uid>/<md5>/master.txt */
function resolveTurkeyPlayer(embedUrl, referer) {
  var out = { provider: 'TRPlayer', embed: embedUrl, stream: null, subtitles: [], errors: [] };
  return embedGet(embedUrl, referer).then(function (p) {
    if (p.status !== 200) { out.errors.push('embed ' + p.status + ': ' + embedUrl); return out; }
    var m = /var\\s+video\\s*=\\s*(\\{[\\s\\S]*?\\});/.exec(p.body);
    if (!m) { out.errors.push('var video bulunamadi'); return out; }
    var raw = m[1];
    var uid = (/"uid"\\s*:\\s*"?([^",}]+)"?/.exec(raw) || [])[1];
    var md5 = (/"md5"\\s*:\\s*"([^"]+)"/.exec(raw) || [])[1];
    var id = (/"id"\\s*:\\s*"?([^",}]+)"?/.exec(raw) || [])[1];
    if (!uid || !md5 || !id) { out.errors.push('uid/md5/id eksik'); return out; }
    var origin = (/^(https?:\\/\\/[^\\/]+)/i.exec(embedUrl) || [])[1] || '';
    out.stream = origin + '/m3u8/' + uid + '/' + md5 + '/master.txt?s=1&id=' + id + '&cache=1';
    out.streamReferer = origin + '/';
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
  });
}

/** \xNN dizisini duz metne cevirir (VidMoxy bicimi: butun deger hex karakterlerinden olusur). */
function vidmoxyHexToString(value) {
  var cleaned = String(value || '').replace(/\\\\x/g, '').replace(/\\\\/g, '').replace(/ /g, '');
  var out = '';
  for (var i = 0; i + 1 < cleaned.length; i += 2) {
    var code = parseInt(cleaned.substring(i, i + 2), 16);
    if (!Number.isFinite(code)) break;
    out += String.fromCharCode(code);
  }
  return out;
}

/** VidMoxy: dogrudan "file" (\\xNN sifreli) ya da Dean Edwards packer (cift katman). */
function resolveVidMoxy(embedUrl, referer) {
  var out = { provider: 'VidMoxy', embed: embedUrl, stream: null, subtitles: [], errors: [] };
  return embedGet(embedUrl, referer).then(function (p) {
    if (p.status !== 200) { out.errors.push('embed ' + p.status + ': ' + embedUrl); return out; }
    var page = p.body;
    var direct = /"file"\\s*:\\s*"([^"]*\\\\x[^"]*)"/.exec(page);
    var m3u8 = direct ? vidmoxyHexToString(direct[1]) : null;
    if (!m3u8) {
      var ev = /\\};\\s*(eval\\(function[\\s\\S]*?)var played = \\d+;/.exec(page);
      if (ev) {
        var un = unpackPacked(ev[1]) || '';
        var twice = un ? (unpackPacked(un) || un) : '';
        var fm = /"file"\\s*:\\s*"([^"]*)"/.exec(twice || '');
        if (fm) m3u8 = vidmoxyHexToString(fm[1]);
      }
    }
    if (!m3u8 || !/^https?:\\/\\//i.test(m3u8)) { out.errors.push('m3u8 bulunamadi'); return out; }
    out.stream = m3u8;
    var origin = (/^(https?:\\/\\/[^\\/]+)/i.exec(embedUrl) || [])[1] || '';
    out.streamReferer = origin + '/';
    // Altyazilar: jwSetup.tracks
    var js = parseJwSetup(page);
    for (var i = 0; i < js.tracks.length; i++) {
      var tu = js.tracks[i].url;
      if (tu && /^https?:\\/\\//i.test(tu)) {
        out.subtitles.push({ url: tu, label: js.tracks[i].label || js.tracks[i].lang || 'Türkçe' });
      }
    }
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
  });
}

/** Yanit JSON'undan jeton (x/token/gate/key) alanini cikarir (Kotlin extractToken ile ayni). */
function extractTokenText(body) {
  var t = String(body || '').trim();
  if (t.charAt(0) !== '{') return null;
  var j = null;
  try { j = JSON.parse(t); } catch (e) { return null; }
  if (!j || typeof j !== 'object') return null;
  var keys = ['x', 'token', 'gate', 'key'];
  for (var i = 0; i < keys.length; i++) {
    var v = j[keys[i]];
    if (typeof v === 'string' && v && v !== '1' && !/error/i.test(v)) return v;
  }
  return null;
}

/** RapidVid: jeton alir ve embed sayfasindan m3u8 cozer.
 *  v1.1.0: once JETONSUZ denenir (gecersiz jeton 404 uretebilir), ayni video
 *  kimligi vx/vod/pt/fl/fastly yol adaylarinda sirayla denenir, sayfadaki ic
 *  ice iframe oynaticilar (4'e kadar) da taranir ve toplam cozum suresi
 *  sinirlanir (deadline). */
function resolveRapidVid(embedUrl, cfg, referer) {
  var out = { provider: 'RapidVid', embed: embedUrl, stream: null, subtitles: [], token: null, errors: [], blocked: false };
  var tokenParam = (cfg && cfg.p) || 'q7x';
  var deadline = Date.now() + 60000;

  // Yol adaylarini kur: orijinal embed + alternatif prefix'ler
  var candidates = [embedUrl];
  var originMatch = /^https?:\\/\\/[^\\/]+/i.exec(embedUrl);
  if (originMatch) {
    var origin = originMatch[0];
    var segs = embedUrl.substring(origin.length).replace(/^\\/+/, '').split('/');
    var idPart = segs.length ? segs[segs.length - 1] : '';
    if (idPart) {
      for (var q = 0; q < RAPIDVID_PREFIXES.length; q++) {
        if (segs.indexOf(RAPIDVID_PREFIXES[q]) === -1) {
          var alt = origin + '/' + RAPIDVID_PREFIXES[q] + '/' + idPart;
          if (candidates.indexOf(alt) === -1) candidates.push(alt);
        }
      }
    }
  }
  // Ayni video kimligi diger RapidVid hostlarinda da durabilir (Kotlin yedegi) (v1.2.0)
  if (/rapidvid\\.org/i.test(embedUrl)) {
    var altHosts = ['rapidvid.net', 'rapidvid.to'];
    for (var h = 0; h < altHosts.length; h++) {
      var altUrl = embedUrl.replace(/rapidvid\\.org/gi, altHosts[h]);
      if (candidates.indexOf(altUrl) === -1) candidates.push(altUrl);
    }
  }

  function withToken(u, token) {
    return token
      ? u + (u.indexOf('?') !== -1 ? '&' : '?') + tokenParam + '=' + encodeURIComponent(token)
      : u;
  }

  function scanPage(page, cand) {
    var ex = extractStreamFromPlayer(page);
    if (ex.stream) {
      out.embed = cand;
      out.stream = ex.stream;
      out.subtitles = ex.subtitles;
      out.alternates = ex.alternates || [];
      return true;
    }
    return false;
  }

  // Bir aday icin: ana sayfa + ic ice iframe'ler (en fazla 4) taranir
  function tryCandidate(ci, token) {
    if (ci >= candidates.length) return Promise.resolve(false);
    if (Date.now() > deadline) {
      out.errors.push('zaman asimi');
      return Promise.resolve(false);
    }
    var cand = candidates[ci];
    var target = withToken(cand, token);
    return siteGet(target, { referer: referer || BASE_URL + '/' }).then(function (r) {
      var page = String(r.body || '');
      var blocked = r.status !== 200 ||
        /404 Not Found/i.test(page.substring(0, 600)) ||
        /Just a moment|cf_chl|challenge-platform/i.test(page);
      if (blocked) {
        out.blocked = true;
        out.errors.push(cand + ' -> ' + r.status + '/engel (jeton/IP)');
        return tryCandidate(ci + 1, token);
      }
      if (scanPage(page, cand)) {
        out.errors = out.errors.filter(function (msg) {
          return msg.indexOf('-> 404') === -1 && msg.indexOf('/engel') === -1;
        });
        return true;
      }
      // Ic ice oynatici: sayfadaki iframe adresleri de denenir
      var inners = [];
      var im;
      var innerRe = /<iframe[^>]*src=["']([^"']+)["'][^>]*>/gi;
      while ((im = innerRe.exec(page)) !== null) {
        if (/^https?:\\/\\//i.test(im[1])) inners.push(im[1]);
        if (inners.length >= 4) break;
      }
      var ii = 0;
      function tryInner() {
        if (ii >= inners.length) return Promise.resolve(false);
        if (Date.now() > deadline) return Promise.resolve(false);
        var inner = inners[ii++];
        return siteGet(inner, { referer: cand }).then(function (ir) {
          if (ir.status !== 200) return tryInner();
          if (scanPage(String(ir.body || ''), cand)) {
            out.innerPlayer = inner;
            return true;
          }
          return tryInner();
        }).catch(function () {
          return tryInner();
        });
      }
      return tryInner().then(function (hit) {
        if (hit) return true;
        out.errors.push(cand + ' -> m3u8 bulunamadi');
        return tryCandidate(ci + 1, token);
      });
    }).catch(function (e) {
      out.errors.push(cand + ' -> okunamadi: ' + (e && e.message ? e.message : e));
      return tryCandidate(ci + 1, token);
    });
  }

  // 1) JETONSUZ dene: TR kullanici taraycida embed adresini jetonsuz acar.
  //    Gecersiz jeton eklemek 404 sonucu uretebilir; once bu yol denenir.
  return tryCandidate(0, null).then(function (hit) {
    if (hit) return out;
    // 2) Resmi jeton: birden fazla strateji (Kotlin scraper ile ayni set) (v1.2.0)
    var strategies = (cfg && cfg.b) ? [
      { url: cfg.b, body: 'rbl', extra: { 'X-Requested-With': 'XMLHttpRequest' } },
      { url: cfg.b, body: '', extra: { 'X-Requested-With': 'XMLHttpRequest' } },
      { url: cfg.b, body: 'rbl', extra: { 'X-Requested-With': 'XMLHttpRequest', 'Origin': BASE_URL } },
      { url: BASE_URL + '/player/session-state.php', body: 'rbl', extra: { 'X-Requested-With': 'XMLHttpRequest' } },
      { url: BASE_URL + '/player/stats.php', body: 'token=', extra: { 'X-Requested-With': 'XMLHttpRequest' } },
    ] : [];
    var si = 0;
    function tryInit() {
      if (si >= strategies.length || Date.now() > deadline) return Promise.resolve(null);
      var st = strategies[si++];
      return siteGet(st.url, {
        method: 'POST',
        body: st.body,
        extraHeaders: Object.assign({ 'Content-Type': 'text/plain;charset=UTF-8' }, st.extra),
        referer: embedUrl,
      }).then(function (r) {
        var token = extractTokenText(String(r.body || ''));
        if (token) return token;
        return tryInit();
      }).catch(function (e) {
        out.errors.push('jeton stratejisi basarisiz: ' + (e && e.message ? e.message : e));
        return tryInit();
      });
    }
    return tryInit().then(function (token) {
      // 3) Yerel jeton (sayfadaki f() mantigi ile ayni imza)
      if (!token && cfg && cfg.s && cfg.g) {
        token = mintToken(cfg.s, cfg.g, 3600);
        out.errors.push('yerel jeton uretildi');
      }
      out.token = token;
      if (!token) {
        out.errors.push('jeton alinamadi');
        return out;
      }
      return tryCandidate(0, token).then(function (hit2) {
        if (!hit2) {
          out.errors.push(out.blocked
            ? 'RapidVid tum adreslerde 404: bu IP icin engelli olabilir'
            : 'RapidVid erisilemedi');
        }
        return out;
      });
    });
  });
}

function resolveGeneric(embedUrl, referer) {
  var out = { provider: 'Generic', embed: embedUrl, stream: null, subtitles: [], errors: [] };
  return siteGet(embedUrl, { referer: referer || BASE_URL + '/' }).then(function (r) {
    if (r.status !== 200) {
      out.errors.push('embed ' + r.status + ': ' + embedUrl);
      return out;
    }
    var page = String(r.body || '');
    var ex = extractStreamFromPlayer(page);
    out.stream = ex.stream;
    out.subtitles = ex.subtitles;
    if (!out.stream) {
      var m = /(https?:\\\\?\\/\\\\?\\/[^"'\\\\s]+?\\.(?:m3u8|mpd|mp4)[^"'\\\\s]*)/i.exec(page);
      if (m) out.stream = m[1].replace(/\\\\\//g, '/').replace(/\\\\+$/, '');
    }
    if (!out.stream) out.errors.push('m3u8 bulunamadi');
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
  });
}

/** Site yedegi: /player/client.php -> {items:[{id,no}]} -> ajax-data cozumu -> embedler.
 *  scx bulunamadiginda ya da hicbir akis cozulemediginde denenir (Kotlin resolveFallbackItems). */
function resolveFallbackStreams(pageUrl, cfg, referer, logPrefix) {
  var sources = [];
  return siteGet(BASE_URL + '/player/client.php', {
    method: 'POST',
    body: 'rbl',
    extraHeaders: { 'X-Requested-With': 'XMLHttpRequest' },
    referer: referer || BASE_URL + '/',
  }).then(function (r) {
    var j = null;
    try { j = JSON.parse(String(r.body || '').trim()); } catch (e) { j = null; }
    if (!j || !j.items || typeof j.items.length !== 'number') return [];
    console.log(logPrefix + ' fallback: ' + j.items.length + ' oge (client.php)');
    for (var i = 0; i < j.items.length; i++) {
      var it = j.items[i];
      if (!it || !it.id) continue;
      var inner = decodeAjaxData(String(it.id), String(it.no || '1'));
      if (!inner) continue;
      var ifr = allMatches(inner, /<iframe[^>]*(?:src|data-src)=["']([^"']+)["'][^>]*>/gi);
      for (var y = 0; y < ifr.length; y++) {
        var src2 = decodeEntities(ifr[y][1]);
        if (/^https?:\\/\\//i.test(src2) && !/youtube\\.com|youtu\\.be/i.test(src2)) {
          sources.push({ provider: 'Fallback', providerId: 'fallback', kind: 'tek', part: 1,
            embed: src2, resolved: false, stream: null, subtitles: [], errors: [] });
        }
      }
      var med = allMatches(inner, /["'](https?:[^"'\\s]+\\.(?:m3u8|mpd|mp4)[^"'\\s]*)["']/gi);
      for (var z = 0; z < med.length; z++) {
        sources.push({ provider: 'Fallback', providerId: 'fallback', kind: 'tek', part: 1,
          embed: med[z][1].replace(/\\\\\//g, '/'), resolved: false, stream: null, subtitles: [], errors: [] });
      }
    }
    var results = [];
    var k = 0;
    function next() {
      if (k >= sources.length) return Promise.resolve(results);
      var s = sources[k++];
      return resolveOne(s, cfg, pageUrl, '', logPrefix).then(function (res) {
        if (res) results.push(res);
        return next();
      });
    }
    return next();
  }).catch(function () {
    return [];
  });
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
        codecs: pending.CODECS || '',
        height: resParts[1] ? toInt(resParts[1]) : null,
      });
      pending = null;
    }
  }
  result.isMaster = result.variants.length > 0;
  result.variants.sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
  return result;
}

/** H.264 (avc1) tercih ederek en iyi varyanti secer. */
function pickBestVariant(variants) {
  if (!variants || !variants.length) return null;
  var score = function (v) {
    var s = v.height || 0;
    if (/avc1/i.test(v.codecs || '')) s += 100000;
    if (/av01/i.test(v.codecs || '')) s -= 1000;
    return s;
  };
  return variants.slice().sort(function (a, b) { return score(b) - score(a); })[0];
}

function fetchPlaylist(url, referer) {
  return siteGet(url, { referer: referer || BASE_URL + '/', accept: '*/*' }).then(function (r) {
    return { status: r.status, text: String(r.body || '') };
  });
}

// ==========================================================================================
// 9) SITE KARTI ESLESTIRME (TMDB/IMDB id -> film sayfasi)
// ==========================================================================================

/** Adaylari tek tek yukler; detay sayfasi baslik/yil dogrulamasindan geceni doner. */
function tryCandidates(candidates, meta, logPrefix) {
  var idx = 0;
  function next() {
    if (idx >= candidates.length) return Promise.resolve(null);
    var c = candidates[idx++];
    return getPage(c.url, {}).then(function (html) {
      var d = parseDetail(html, c.url);
      // Sayfa basligi TMDB adlariyla karsilastirilir (esik 75; 'Yeni Baslangiclar'
      // gibi farkli filmler ~67 kalir, 'Odyssey'/'The Odyssey' 75 ile gecer)
      var bestScore = 0;
      for (var n = 0; n < meta.names.length; n++) {
        bestScore = Math.max(bestScore, diceSimilarity(d.title, meta.names[n]));
        if (d.originalTitle) bestScore = Math.max(bestScore, diceSimilarity(d.originalTitle, meta.names[n]));
      }
      var yearOk = !meta.year || !d.year || Math.abs(d.year - meta.year) <= 1;
      if (bestScore >= 75 && yearOk) {
        console.log(logPrefix + ' eslesme { slug: ' + c.slug + ', baslik: ' + d.title + ', yil: ' + d.year + ', benzerlik: ' + bestScore + ' }');
        return { html: html, detail: d, url: c.url };
      }
      console.log(logPrefix + ' aday reddedildi { slug: ' + c.slug + ', site baslik: ' + d.title + ', site yil: ' + d.year + ', tmdb yil: ' + meta.year + ', benzerlik: ' + bestScore + ' }');
      return next();
    }).catch(function (err) {
      console.log(logPrefix + ' aday yuklenemedi: ' + (err && err.message ? err.message : err));
      return next();
    });
  }
  return next();
}

/** Ad'den slug tahmin edip /film/<slug>/ sayfasini dogrudan dener (son sans). */
function slugAttempt(meta, logPrefix) {
  var slug = slugifyName(meta.names[0]);
  var url = BASE_URL + '/film/' + slug + '/';
  return getPage(url, {}).then(function (html) {
    var d = parseDetail(html, url);
    var ok = diceSimilarity(d.title, meta.names[0]) >= 70 ||
      diceSimilarity(d.originalTitle || '', meta.names[0]) >= 70;
    if (ok && (!meta.year || !d.year || Math.abs(d.year - meta.year) <= 1)) {
      console.log(logPrefix + ' slug tahmini dogrulandi: ' + slug);
      return { html: html, detail: d, url: url };
    }
    throw new Error('slug tahmini dogrulanamadi: ' + slug);
  });
}

/** TMDB/IMDB kimligini site film sayfasina cevirir. */
function findFilmPage(id, mediaType, logPrefix) {
  return resolveMeta(id, mediaType).then(function (meta) {
    var nameIdx = 0;
    function nextName() {
      if (nameIdx >= meta.names.length) {
        return slugAttempt(meta, logPrefix).catch(function (err) {
          throw new Error('site icinde eslesme bulunamadi: ' + meta.names.join(' / '));
        });
      }
      var q = meta.names[nameIdx++];
      if (!q) return nextName();
      return searchSite(q).then(function (list) {
        if (!list.length) {
          console.log(logPrefix + ' arama bos dondü: ' + q);
          return nextName();
        }
        var candidates = rankCandidates(list, meta.names, meta.year);
        console.log(logPrefix + ' arama ' + q + ' -> ' + list.length + ' aday, en iyi: ' +
          (candidates[0] ? candidates[0].slug + ' (' + candidates[0].year + ')' : '-'));
        return tryCandidates(candidates, meta, logPrefix).then(function (hit) {
          return hit || nextName();
        });
      });
    }
    return nextName();
  });
}

// ==========================================================================================
// 10) NUVIO CIKTI + getStreams ANA GIRISI
// ==========================================================================================

function makeStream(nameSuffix, url, quality, referer, subtitles, title) {
  return {
    name: '⌜ FullHDFilmizlesene ⌟ | ' + nameSuffix,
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

/** Tek bir embed icin cozum + master playlist analizi yapar. */
function resolveOne(src, cfg, pageUrl, mediaTitle, logPrefix) {
  var referer = pageUrl;
  var task;
  if (/rapidvid/i.test(src.embed)) task = resolveRapidVid(src.embed, cfg, referer);
  else if (/turbo\\.imgz\\.me|\\/play\\//i.test(src.embed)) task = resolveTurboImgz(src.embed, referer);
  else if (/trplayer|turkeyplayer|trstx/i.test(src.embed)) task = resolveTurkeyPlayer(src.embed, referer);
  else if (/vidmoxy/i.test(src.embed)) task = resolveVidMoxy(src.embed, referer);
  else if (/\\.(m3u8|mpd|mp4)(\\?|$)/i.test(src.embed)) {
    src.resolved = true;
    src.stream = src.embed;
    src.provider = 'Direct';
    task = Promise.resolve(src);
  } else task = resolveGeneric(src.embed, referer);

  return task.then(function (r) {
    if (r && r.provider) src.provider = r.provider;
    src.stream = src.stream || (r && r.stream) || null;
    src.streamReferer = (r && r.streamReferer) || null;
    var subsRaw = (r && r.subtitles) || [];
    var alternates = (r && r.alternates) || [];
    if (!src.stream) {
      console.log(logPrefix + ' kaynak ' + src.provider + ' cozulemedi: ' +
        ((r && r.errors) || []).join(' | '));
      return null;
    }
    // m3u8 master ise varyantlar + altyazi izleri cekilir
    if (/\\.m3u8(\\?|$)/i.test(src.stream)) {
      return fetchPlaylist(src.stream, src.embed).then(function (pl) {
        if (pl.status !== 200) return { src: src, subsRaw: subsRaw, pl: null, alternates: alternates };
        return { src: src, subsRaw: subsRaw, pl: parseMasterPlaylist(src.stream, pl.text), alternates: alternates };
      }).catch(function () {
        return { src: src, subsRaw: subsRaw, pl: null, alternates: alternates };
      });
    }
    return { src: src, subsRaw: subsRaw, pl: null, alternates: alternates };
  });
}

/** Cozum sonuclarini Nuvio akis listesine cevirir (alternatif akislar dahil). */
function streamsFromResults(list, mediaTitle, logPrefix) {
  var streams = [];
  for (var k = 0; k < list.length; k++) {
    var src = list[k].src;
    var pl = list[k].pl;
    var subsRaw = list[k].subsRaw;
    var quality = 'auto';
    var best = pl ? pickBestVariant(pl.variants) : null;
    if (best && best.height) quality = best.height + 'p';
    else if (pl && pl.isMaster) quality = 'auto';
    else if (/\\.mp4(\\?|$)/i.test(src.stream)) quality = 'MP4';
    else quality = 'HLS';

    var subs = [];
    var seenUrls = {};
    for (var a = 0; a < subsRaw.length; a++) {
      if (subsRaw[a].url && !seenUrls[subsRaw[a].url]) {
        seenUrls[subsRaw[a].url] = 1;
        subs.push({ url: subsRaw[a].url, lang: 'tr', label: subsRaw[a].label || 'Altyazi' });
      }
    }
    if (pl) {
      for (var b = 0; b < pl.subtitles.length; b++) {
        var t = pl.subtitles[b];
        if (t.url && !seenUrls[t.url]) {
          seenUrls[t.url] = 1;
          subs.push({ url: t.url, lang: t.lang || 'tr', label: t.label || 'Altyazi' });
        }
      }
    }

    var ref = src.streamReferer || src.embed;
    var suffix = src.provider +
      (src.kind === 'part' && src.part > 1 ? ' | Kisim ' + src.part : '') +
      ' | HLS | ' + quality;
    streams.push(makeStream(suffix, src.stream, quality, ref, subs, mediaTitle));
    console.log(logPrefix + ' akis: ' + src.provider + ' ' + quality + ' ' + src.stream);
    // window._p8 payload'indan gelen alternatif akislar
    var alts = list[k].alternates || [];
    for (var ai = 0; ai < alts.length; ai++) {
      streams.push(makeStream(src.provider + ' Alternatif | HLS', alts[ai], 'HLS', ref, subs, mediaTitle));
      console.log(logPrefix + ' alternatif akis: ' + src.provider + ' ' + alts[ai]);
    }
  }
  return streams;
}

/** Film sayfasindaki kaynaklari Nuvio akislarina cevirir. */
function pageToStreams(html, pageUrl, mediaTitle, logPrefix) {
  var cfg = parsePlayerConfig(html);
  var sources = parseEmbeddedSources(html);
  if (!sources.length) {
    console.log(logPrefix + ' oynatici kaynagi bulunamadi, site yedegi (client.php) deneniyor: ' + pageUrl);
    return resolveFallbackStreams(pageUrl, cfg, pageUrl, logPrefix).then(function (list) {
      return streamsFromResults(list, mediaTitle, logPrefix);
    });
  }
  console.log(logPrefix + ' ' + sources.length + ' kaynak bulundu (config: ' + (cfg ? 'var' : 'yok') + ')');

  var results = [];
  var i = 0;
  function next() {
    if (i >= sources.length) return Promise.resolve(results);
    var s = sources[i++];
    return resolveOne(s, cfg, pageUrl, mediaTitle, logPrefix).then(function (res) {
      if (res) results.push(res);
      return next();
    });
  }

  return next().then(function (list) {
    var streams = streamsFromResults(list, mediaTitle, logPrefix);
    if (!streams.length) {
      console.log(logPrefix + ' hicbir kaynak cozulemedi, site yedegi (client.php) deneniyor');
      return resolveFallbackStreams(pageUrl, cfg, pageUrl, logPrefix).then(function (list2) {
        return streamsFromResults(list2, mediaTitle, logPrefix);
      });
    }
    return streams;
  });
}

/** TMDB/IMDB kimligini FullHDFilmizlesene film sayfasindaki akislara cevirir. */
function getStreams(id, mediaType, season, episode) {
  if (mediaType !== 'tv' && mediaType !== 'movie' && mediaType !== 'anime') return Promise.resolve([]);

  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[FullHDFilmizlesene][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  return findFilmPage(id, mediaType, logPrefix).then(function (hit) {
    var mediaTitle = hit.detail.title || '';
    return pageToStreams(hit.html, hit.url, mediaTitle, logPrefix);
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

module.exports = {
  getStreams: getStreams,
  _internals: {
    decodeDataQ: decodeDataQ,
    decodeScx: decodeScx,
    mintToken: mintToken,
    b64Encode: b64Encode,
    b64DecodeText: b64DecodeText,
    slugifyName: slugifyName,
    parsePlayerConfig: parsePlayerConfig,
    parseScxRaw: parseScxRaw,
    parseEmbeddedSources: parseEmbeddedSources,
    extractStreamFromPlayer: extractStreamFromPlayer,
    unpackPacked: unpackPacked,
    resolveStreamValue: resolveStreamValue,
    decodeAvBlob: decodeAvBlob,
    parseJwSetup: parseJwSetup,
    isSubtitleUrl: isSubtitleUrl,
    extractJsonAfter: extractJsonAfter,
    decodeHexish: decodeHexish,
    decodeAjaxData: decodeAjaxData,
    RAPIDVID_PREFIXES: RAPIDVID_PREFIXES,
    resolveRapidVid: resolveRapidVid,
    searchSite: searchSite,
    parseFilmList: parseFilmList,
    parseDetail: parseDetail,
    rankCandidates: rankCandidates,
    resolveMeta: resolveMeta,
    parseMasterPlaylist: parseMasterPlaylist,
    pickBestVariant: pickBestVariant,
    normalizeTurboEmbed: normalizeTurboEmbed,
    parseRapidVidPayload: parseRapidVidPayload,
    extractTokenText: extractTokenText,
    translateProxyUrl: translateProxyUrl,
    isSiteHostUrl: isSiteHostUrl,
    resolveTurboImgz: resolveTurboImgz,
    resolveTurkeyPlayer: resolveTurkeyPlayer,
    resolveVidMoxy: resolveVidMoxy,
    resolveFallbackStreams: resolveFallbackStreams,
  },
};

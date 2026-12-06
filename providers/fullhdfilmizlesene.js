// ==========================================================================================
// FullHDFilmizlesene Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: fullhdfilmizlesene-scraper.js (tek dosya Node CLI scraper) Nuvio sozlesmesine
// birebir JavaScript'e cevirilmistir.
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
//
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
  if (!s1.length || !s2.length) return 0;
  var g1 = s1.split(/[^a-z0-9]+/).filter(Boolean);
  var g2 = s2.split(/[^a-z0-9]+/).filter(Boolean);
  if (!g1.length || !g2.length) return 0;
  var map2 = {};
  for (var i = 0; i < g2.length; i++) map2[g2[i]] = (map2[g2[i]] || 0) + 1;
  var hit = 0;
  for (var j = 0; j < g1.length; j++) {
    if (map2[g1[j]]) { hit++; map2[g1[j]]--; }
  }
  return Math.round(200 * hit / (g1.length + g2.length));
}

/** Goreceli adresi mutlak adres yapar (URL sinifi olmadan). */
function resolveUrl(base, rel) {
  var r = String(rel || '');
  if (/^https?:\/\//i.test(r)) return r;
  var b = String(base || '');
  if (r.charAt(0) === '/') {
    var m = /^(https?:\/\/[^\/]+)/i.exec(b);
    return m ? m[1] + r : r;
  }
  var cut = b.substring(0, b.lastIndexOf('/') + 1);
  return cut + r;
}

// ==========================================================================================
// 2) SAF KOD COZUCULER (Hermes icin Buffer/atob yerine)
// ==========================================================================================

(function () {
  // b64 tablosu modul yuklenirken bir kez kurulur
})();

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function initB64() {
  for (var i = 0; i < B64_ALPHABET.length; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
  B64_LOOKUP['-'] = 62; // urlsafe
  B64_LOOKUP['_'] = 63; // urlsafe
})();

function b64Decode(str) {
  var s = String(str || '').replace(/[\r\n\s]/g, '').replace(/-/g, '+').replace(/_/g, '/');
  var padLen = (4 - (s.length % 4)) % 4;
  for (var p = 0; p < padLen; p++) s += '=';
  var out = [];
  var buf = 0, bits = 0;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (ch === '=') break;
    var v = B64_LOOKUP[ch];
    if (v === undefined) continue;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xFF);
    }
  }
  return out;
}

function utf8Bytes(str) {
  var out = [];
  var s = String(str || '');
  for (var i = 0; i < s.length; i++) {
    var code = s.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
      var lo = s.charCodeAt(i + 1);
      if (lo >= 0xDC00 && lo <= 0xDFFF) {
        code = 0x10000 + ((code - 0xD800) << 10) + (lo - 0xDC00);
        i++;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) {
      out.push(0xC0 | (code >> 6), 0x80 | (code & 63));
    } else if (code < 0x10000) {
      out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    } else {
      out.push(0xF0 | (code >> 18), 0x80 | ((code >> 12) & 63),
        0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
  }
  return out;
}

function b64Encode(str) {
  var bytes = utf8Bytes(str);
  var out = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var b1 = bytes[i];
    var b2 = i + 1 < bytes.length ? bytes[i + 1] : null;
    var b3 = i + 2 < bytes.length ? bytes[i + 2] : null;
    out += B64_ALPHABET.charAt(b1 >> 2);
    out += B64_ALPHABET.charAt(((b1 & 3) << 4) | (b2 === null ? 0 : (b2 >> 4)));
    out += b2 === null ? '=' : B64_ALPHABET.charAt(((b2 & 15) << 2) | (b3 === null ? 0 : (b3 >> 6)));
    out += b3 === null ? '=' : B64_ALPHABET.charAt(b3 & 63);
  }
  return out;
}

function utf8Decode(bytes) {
  var out = '';
  var arr = bytes || [];
  for (var i = 0; i < arr.length;) {
    var b = arr[i];
    var code = 0;
    if (b < 0x80) { code = b; i += 1; }
    else if ((b & 0xE0) === 0xC0) {
      code = ((b & 31) << 6) | (arr[i + 1] & 63); i += 2;
    } else if ((b & 0xF0) === 0xE0) {
      code = ((b & 15) << 12) | ((arr[i + 1] & 63) << 6) | (arr[i + 2] & 63); i += 3;
    } else if ((b & 0xF8) === 0xF0) {
      code = ((b & 7) << 18) | ((arr[i + 1] & 63) << 12) | ((arr[i + 2] & 63) << 6) | (arr[i + 3] & 63);
      i += 4;
    } else { code = b; i += 1; }
    if (code >= 0x10000) {
      code -= 0x10000;
      out += String.fromCharCode(0xD800 + (code >> 10), 0xDC00 + (code & 0x3FF));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

function b64DecodeText(str) {
  return utf8Decode(b64Decode(str));
}

function hexToBytes(hex) {
  var out = [];
  var s = String(hex || '');
  for (var i = 0; i + 1 < s.length; i += 2) {
    out.push(parseInt(s.substring(i, i + 2), 16) & 0xFF);
  }
  return out;
}

/** string literalinin icerigini dondurur ('...' veya "..."; cift tirnak icerir). */
function extractFirstStringLiteral(s) {
  var src = String(s || '');
  for (var i = 0; i < src.length; i++) {
    var q = src.charAt(i);
    if (q === DQ || q === APOS) {
      var out = '';
      for (var j = i + 1; j < src.length; j++) {
        var c = src.charAt(j);
        if (c === '\\') { out += c + src.charAt(j + 1); j++; continue; }
        if (c === q) return out;
        out += c;
      }
      return null;
    }
  }
  return null;
}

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
    else if (ch === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** En ust seviyedeki virgulleri boler (string/dizi parantezlerini dengeler). */
function splitTopLevel(src) {
  var out = [];
  var depth = 0;
  var quote = null;
  var cur = '';
  for (var i = 0; i < src.length; i++) {
    var ch = src.charAt(i);
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += src.charAt(i + 1); i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === DQ || ch === APOS) { quote = ch; cur += ch; continue; }
    if (ch === '[' || ch === '{' || ch === '(') depth++;
    else if (ch === ']' || ch === '}' || ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map(function (x) { return x.trim(); });
}

/** JS string literali ('...' veya "...") icini cozer. */
function unquoteJsString(s) {
  var t = String(s || '').trim();
  if (t.length >= 2 && (t.charAt(0) === DQ || t.charAt(0) === APOS)) {
    var body = t.substring(1, t.length - 1);
    try {
      return JSON.parse(t.replace(/^'/, DQ).replace(/'$/, DQ));
    } catch (e) {
      body = body.replace(/\\'/g, APOS).replace(/\\"/g, DQ).replace(/\\\\/g, '\\');
      return body;
    }
  }
  return t;
}

// ==========================================================================================
// 3) SIFRE COZME (oynatici config + scx + jeton + ajax-data)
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
  var flags = re.flags.indexOf('g') === -1 ? re.flags + 'g' : re.flags;
  var r = new RegExp(re.source, flags);
  var m;
  while ((m = r.exec(html)) !== null) {
    out.push(m);
    if (m.index === r.lastIndex) r.lastIndex++;
  }
  return out;
}

function attr(tag, name) {
  var m = new RegExp(name + '\\s*=\\s*["' + APOS + ']([^"' + APOS + ']*)["' + APOS + ']', 'i').exec(tag);
  return m ? decodeEntities(m[1]) : null;
}

function grab(html, re) {
  var m = re.exec(html);
  return m ? m[1] : null;
}

function jsonLdBlocks(html) {
  return allMatches(html, /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
    .map(function (m) {
      try { return JSON.parse(decodeEntities(m[1].trim())); } catch (e) { return null; }
    })
    .filter(Boolean);
}

function findJsonLd(html) {
  var blocks = jsonLdBlocks(html);
  for (var i = 0; i < blocks.length; i++) {
    var b = blocks[i];
    if (b['@type'] === 'Movie' || b['@type'] === 'TVSeries' || b['@type'] === 'Episode') return b;
    if (b['@graph'] && typeof b['@graph'].length === 'number') {
      for (var j = 0; j < b['@graph'].length; j++) {
        var x = b['@graph'][j];
        if (x && ['Movie', 'TVSeries', 'Episode'].indexOf(x['@type']) !== -1) return x;
      }
    }
  }
  return blocks[0] || null;
}

function metaContent(html, prop) {
  var m = new RegExp('<meta[^>]+(?:property|name)\\s*=\\s*["' + APOS + ']' + prop + '["' + APOS + '][^>]*>', 'i').exec(html);
  if (m) return attr(m[0], 'content');
  m = new RegExp('<meta[^>]+content\\s*=\\s*["' + APOS + ']([^"' + APOS + ']*)["' + APOS + '][^>]*(?:property|name)\\s*=\\s*["' + APOS + ']' + prop + '["' + APOS + '][^>]*>', 'i').exec(html);
  return m ? decodeEntities(m[1]) : null;
}

// ==========================================================================================
// 5) SAYFA PARCALARI (oynatici config + detay + liste)
// ==========================================================================================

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
  var h2 = grab(html, new RegExp('<div[^>]*class=["\'][^"\']*izle-titles[^"\']*["\'][^>]*>[\\s\\S]*?<h2[^>]*>([\\s\\S]*?)<\\/h2>', 'i'));
  var title = stripTags(h1) || ld.name || metaContent(html, 'og:title') || '';
  var altTitle = stripTags(h2) || ld.alternateName || null;

  var posterTag = grab(html, /<img[^>]*class=["'][^"']*\bic-afis\b[^"']*["'][^>]*>/i);
  var poster = (posterTag ? attr(posterTag, 'src') : null) || ld.image || metaContent(html, 'og:image');

  var description = stripTags(grab(html, /<div[^>]*class=["'][^"']*\bozet-ic\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)) ||
    stripTags(ld.description) || '';

  var year = toInt(String(ld.dateCreated || '').substring(0, 4)) ||
    toInt(String(ld.datePublished || webPageDate(html) || '').substring(0, 4));

  var imdbId = grab(html, /imdb\.com\/title\/(tt\d+)/i);

  return {
    url: url,
    slug: (String(url).match(/\/film\/([^/?#]+)/) || [])[1] || null,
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

/** /arama/<metin> yedek arama sayfasindaki film kartlarini cozer. */
function parseFilmList(html) {
  var films = [];
  var items = allMatches(html, /<li[^>]*class=["'][^"']*\bfilm\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi);
  for (var i = 0; i < items.length; i++) {
    var li = items[i][1];
    var a = /<a[^>]*class=["'][^"']*\btt\b[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(li);
    if (!a) continue;
    var href = decodeEntities(a[1]);
    var slug = (href.match(/\/film\/([^/?#]+)/) || [])[1] || null;
    var title = stripTags(grab(li, /<span[^>]*class=["'][^"']*\bfilm-title\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)) ||
      stripTags(a[2]);
    var kt = stripTags(grab(li, /<span[^>]*class=["'][^"']*\bkt\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || '');
    var year = toInt(stripTags(grab(li, /<span[^>]*class=["'][^"']*\bfilm-yil\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || ''));
    var posterTag = grab(li, /<img[^>]*class=["'][^"']*\bafis\b[^"']*["'][^>]*>/i);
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
// 6) HTTP KATMANI
// ==========================================================================================

var _lastRequestAt = 0;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  var now = Date.now();
  var wait = 0;
  if (_lastRequestAt && now - _lastRequestAt < 1200) wait = 1200 - (now - _lastRequestAt);
  _lastRequestAt = now + wait;
  return wait ? sleep(wait) : Promise.resolve();
}

function baseHeaders(referer, accept) {
  var h = {
    'User-Agent': USER_AGENT,
    'Accept': accept || 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
  };
  if (referer) h['Referer'] = referer;
  return h;
}

/** Site/embed istegi: 3 sn hizalama, 429/5xx icin geri cekilmeli yeniden deneme. */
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
// 7) ARAMA + TMDB/CINEMETA ESLESTIRME
// ==========================================================================================

/** JSONP autocomplete aramasi; bos donerse /arama/<metin> yedegi taranir. */
function searchSite(query) {
  var q = String(query || '');
  var url = BASE_URL + '/autocomplete/q.php?q=' + encodeURIComponent(q) + '&callback=x';
  return siteGet(url, { accept: '*/*' }).then(function (r) {
    var out = [];
    var text = String(r.body || '').trim();
    var m = /x\(([\s\S]*)\)\s*;?\s*$/.exec(text);
    if (m) {
      var arr = null;
      try { arr = JSON.parse(m[1]); } catch (e) { arr = null; }
      if (arr && typeof arr.length === 'number') {
        for (var i = 0; i < arr.length; i++) {
          var row = arr[i] || {};
          if (!row.dizilink) continue;
          out.push({
            title: row.baslik || '',
            originalTitle: row.altbaslik || null,
            slug: row.dizilink,
            url: BASE_URL + '/' + (row.prefix || 'film') + '/' + row.dizilink + '/',
            year: toInt(row.yil) || null,
            poster: row.vidresim || null,
          });
        }
      }
    }
    if (out.length) return out;
    // yedek: /arama/<metin> sayfasindaki film kartlari
    var altUrl = BASE_URL + '/arama/' + encodeURIComponent(q.replace(/\s+/g, '+'));
    return siteGet(altUrl, {}).then(function (r2) {
      if (r2.status !== 200) return out;
      return parseFilmList(String(r2.body || ''));
    }).catch(function () { return out; });
  }).catch(function () { return []; });
}

/** Arama adaylarini TMDB adlari + yil ile puanlar; en iyi 2 aday doner. */
function rankCandidates(list, names, year) {
  var scored = [];
  for (var i = 0; i < list.length; i++) {
    var card = list[i];
    var best = 0;
    for (var n = 0; n < names.length; n++) {
      best = Math.max(best, diceSimilarity(card.title, names[n]));
      if (card.originalTitle) best = Math.max(best, diceSimilarity(card.originalTitle, names[n]));
    }
    var yearScore = year && card.year ? (Math.abs(card.year - year) <= 1 ? 20 : -25) : 0;
    scored.push({ card: card, score: best + yearScore });
  }
  scored.sort(function (a, b) { return b.score - a.score; });
  return scored.slice(0, 2).map(function (x) { return x.card; });
}

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'tv' ? 'tv' : 'movie';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB ' + r.status);
    var j = JSON.parse(String(r.body || '{}'));
    var names = [];
    if (j.title) names.push(j.title);
    if (j.name) names.push(j.name);
    if (j.original_title && names.indexOf(j.original_title) === -1) names.push(j.original_title);
    if (j.original_name && names.indexOf(j.original_name) === -1) names.push(j.original_name);
    return { names: names, year: toInt((j.release_date || j.first_air_date || '').substring(0, 4)) };
  });
}

function fetchTmdbFind(id, mediaType) {
  var url = TMDB_BASE_URL + '/find/' + encodeURIComponent(id) +
    '?api_key=' + TMDB_API_KEY + '&language=tr-TR&external_source=imdb_id';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB find ' + r.status);
    var j = JSON.parse(String(r.body || '{}'));
    var hit = null;
    var pools = mediaType === 'tv' ? [j.tv_results, j.movie_results] : [j.movie_results, j.tv_results];
    for (var p = 0; p < pools.length; p++) {
      if (pools[p] && pools[p].length) { hit = pools[p][0]; break; }
    }
    if (!hit) throw new Error('TMDB find bos: ' + id);
    var names = [];
    if (hit.title) names.push(hit.title);
    if (hit.name) names.push(hit.name);
    if (hit.original_title && names.indexOf(hit.original_title) === -1) names.push(hit.original_title);
    if (hit.original_name && names.indexOf(hit.original_name) === -1) names.push(hit.original_name);
    return { names: names, year: toInt((hit.release_date || hit.first_air_date || '').substring(0, 4)) };
  });
}

function fetchCinemetaMeta(id, mediaType) {
  var type = mediaType === 'tv' || mediaType === 'anime' ? 'series' : 'movie';
  var url = CINEMETA_URL + type + '/' + encodeURIComponent(id) + '.json';
  function tryType() {
    return siteGet(url, { accept: 'application/json' }).then(function (r) {
      if (r.status !== 200) throw new Error('Cinemeta ' + r.status);
      var j = JSON.parse(String(r.body || '{}'));
      var meta = j && j.meta;
      if (!meta) throw new Error('Cinemeta meta yok');
      var names = [];
      if (meta.name) names.push(meta.name);
      if (meta.originalName && names.indexOf(meta.originalName) === -1) names.push(meta.originalName);
      if (meta.releaseInfo) {
        var yi = toInt(String(meta.releaseInfo).substring(0, 4));
        return { names: names, year: yi || null };
      }
      return { names: names, year: null };
    });
  }
  return tryType();
}

/** TMDB (tr) -> TMDB find (imdb) -> Cinemeta sirasiyla meta cozer. */
function resolveMeta(id, mediaType) {
  var isImdb = /^tt\d+/i.test(String(id));
  var first;
  if (isImdb) {
    first = fetchTmdbFind(id, mediaType).catch(function () {
      return fetchCinemetaMeta(id, mediaType);
    });
  } else {
    first = fetchTmdbMeta(id, mediaType).catch(function () {
      return fetchCinemetaMeta(id, mediaType);
    });
  }
  return first.then(function (meta) {
    if (meta && meta.names.length) return meta;
    throw new Error('meta isimleri bos: ' + id);
  }).catch(function (err) {
    console.log('[FullHDFilmizlesene][meta] ' + (err && err.message ? err.message : err));
    throw err;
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
        embed: s.parts[p].url, resolved: false, stream: null, subtitles: [], errors: [],
      });
    }
  }
  // .ajax-data[data-id] bloklari: sifreli oynatici HTML'i (bazen scx yerine kullanilir)
  var blocks = allMatches(html, /<[^>]*class=["'][^"']*ajax-data[^"']*["'][^>]*>/gi);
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
      if (!iframeSrc || /youtube\.com|youtu\.be/i.test(iframeSrc)) continue;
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
    var med = allMatches(inner, /["'](https?:[^"'\s]+\.(?:m3u8|mpd|mp4)[^"'\s]*)["']/gi);
    for (var z = 0; z < med.length; z++) {
      var mediaUrl = med[z][1].replace(/\\\//g, '/');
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
  return sources;
}

/** Oynatici sayfasindan m3u8 + altyazilari cikarir. */
function extractStreamFromPlayer(page) {
  var result = { stream: null, subtitles: [], raw: null };
  var isMediaExt = /\.(m3u8|mpd|mp4)(\?|$)/i;
  var scan = function (text) {
    if (!text) return;
    var m;
    var fileRe = /\\?"file\\?"\s*:\s*\\?"((?:[^"\\]|\\.)*?)\\?"/g;
    while ((m = fileRe.exec(text)) !== null) {
      var decoded = decodeHexish(m[1].replace(/\\\//g, '/').replace(/\\\\/g, '\\'));
      decoded = decoded.replace(/\\+$/, '').replace(/^\\+/, '');
      if (!result.stream && /^https?:\/\//i.test(decoded)) {
        result.stream = decoded;
        result.raw = m[1];
      }
    }
    var capRe = /captions"\s*,\s*"file"\s*:\s*"([^"]+)"\s*,\s*"label"\s*:\s*"([^"]+)"/g;
    while ((m = capRe.exec(text)) !== null) {
      var url1 = m[1].replace(/\\\//g, '/');
      if (isMediaExt.test(url1) === false && result.subtitles.some(function (s) { return s.url === url1; }) === false) {
        result.subtitles.push({ url: url1, label: m[2] });
      }
    }
    var altRe = /"label"\s*:\s*"([^"]*)"\s*,\s*"file"\s*:\s*"([^"]+)"/g;
    while ((m = altRe.exec(text)) !== null) {
      var url2 = m[2].replace(/\\\//g, '/');
      if (isMediaExt.test(url2)) continue; // video varyanti altyazi sanilmaz
      var exists = result.subtitles.some(function (s) { return s.url === url2; });
      if (!exists) result.subtitles.push({ url: url2, label: m[1] });
    }
    if (!result.stream) {
      var direct = /"(https?:\\?\/\\?\/[^"'\s]+\.m3u8[^"'\s]*)"/i.exec(text);
      if (direct) {
        result.stream = direct[1].replace(/\\\//g, '/').replace(/\\+$/, '');
      }
    }
  };
  scan(page);
  if (!result.stream) {
    var unpacked = unpackPacked(page);
    if (unpacked) {
      scan(unpacked);
      if (!result.raw) result.raw = 'eval-unpacked';
    }
  }
  return result;
}

/** RapidVid: jeton alir ve embed sayfasindan m3u8 cozer.
 *  Ayni video kimligi farkli yol oneklerinde de durabilir (vx/vod/pt/fl/fastly):
 *  birinci aday 404/engel donerse digerleri sirayla denenir. */
var RAPIDVID_PREFIXES = ['vx', 'vod', 'pt', 'fl', 'fastly'];

function resolveRapidVid(embedUrl, cfg, referer) {
  var out = { provider: 'RapidVid', embed: embedUrl, stream: null, subtitles: [], token: null, errors: [] };
  var tokenParam = (cfg && cfg.p) || 'q7x';
  var bodies = ['rbl', undefined];
  var idx = 0;

  function tryInit() {
    if (!cfg || !cfg.b || idx >= bodies.length) return Promise.resolve(null);
    var body = bodies[idx++];
    return siteGet(cfg.b, {
      method: 'POST',
      body: body,
      extraHeaders: { 'Content-Type': 'text/plain;charset=UTF-8' },
      referer: embedUrl,
    }).then(function (r) {
      var j = null;
      try { j = JSON.parse(r.body); } catch (e) { j = null; }
      if (j && j.ok && j.x) return j.x;
      return tryInit();
    }).catch(function (e) {
      out.errors.push('session-init: ' + (e && e.message ? e.message : e));
      return tryInit();
    });
  }

  // Yol adaylarini kur: orijinal embed + alternatif prefix'ler
  var candidates = [embedUrl];
  var originMatch = /^https?:\/\/[^\/]+/i.exec(embedUrl);
  if (originMatch) {
    var origin = originMatch[0];
    var segs = embedUrl.substring(origin.length).replace(/^\/+/, '').split('/');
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

  function withToken(u, token) {
    return token
      ? u + (u.indexOf('?') !== -1 ? '&' : '?') + tokenParam + '=' + encodeURIComponent(token)
      : u;
  }

  function tryCandidate(ci, token) {
    if (ci >= candidates.length) {
      out.errors.push('RapidVid embed cozulemedi: tum yol adaylari denendi (' + candidates.length + ')');
      return Promise.resolve(out);
    }
    var cand = candidates[ci];
    return siteGet(withToken(cand, token), { referer: referer || BASE_URL + '/' }).then(function (r) {
      var page = String(r.body || '');
      var blocked = r.status !== 200 ||
        /404 Not Found/i.test(page.substring(0, 600)) ||
        /Just a moment|cf_chl|challenge-platform/i.test(page);
      if (blocked) {
        out.errors.push(cand + ' -> ' + r.status + '/engel (jeton/IP)');
        return tryCandidate(ci + 1, token);
      }
      var ex = extractStreamFromPlayer(page);
      if (ex.stream) {
        out.embed = cand;
        out.stream = ex.stream;
        out.subtitles = ex.subtitles;
        return out;
      }
      out.errors.push(cand + ' -> m3u8 bulunamadi');
      return tryCandidate(ci + 1, token);
    }).catch(function (e) {
      out.errors.push(cand + ' -> okunamadi: ' + (e && e.message ? e.message : e));
      return tryCandidate(ci + 1, token);
    });
  }

  return tryInit().then(function (token) {
    if (!token && cfg && cfg.s && cfg.g) {
      token = mintToken(cfg.s, cfg.g, 3600);
      out.errors.push('session-init donmedi; site mantigiyla yerel jeton uretildi');
    }
    out.token = token;
    return tryCandidate(0, token);
  });
}

/** Genel oynatici cozucu (RapidVid olmayan embedler / dogrudan adresler). */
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
      var m = /(https?:\\?\/\\?\/[^"'\\\s]+?\.(?:m3u8|mpd|mp4)[^"'\\\s]*)/i.exec(page);
      if (m) out.stream = m[1].replace(/\\\//g, '/').replace(/\\+$/, '');
    }
    if (!out.stream) out.errors.push('m3u8 bulunamadi');
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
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
          console.log(logPrefix + ' arama bos dondu: ' + q);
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
  else if (/\.(m3u8|mpd|mp4)(\?|$)/i.test(src.embed)) {
    src.resolved = true;
    src.stream = src.embed;
    src.provider = 'Direct';
    task = Promise.resolve(src);
  } else task = resolveGeneric(src.embed, referer);

  return task.then(function (r) {
    if (r && r.provider) src.provider = r.provider;
    src.stream = src.stream || (r && r.stream) || null;
    var subsRaw = (r && r.subtitles) || [];
    if (!src.stream) {
      console.log(logPrefix + ' kaynak ' + src.provider + ' cozulemedi: ' +
        ((r && r.errors) || []).join(' | '));
      return null;
    }
    // m3u8 master ise varyantlar + altyazi izleri cekilir
    if (/\.m3u8(\?|$)/i.test(src.stream)) {
      return fetchPlaylist(src.stream, src.embed).then(function (pl) {
        if (pl.status !== 200) return { src: src, subsRaw: subsRaw, pl: null };
        return { src: src, subsRaw: subsRaw, pl: parseMasterPlaylist(src.stream, pl.text) };
      }).catch(function () {
        return { src: src, subsRaw: subsRaw, pl: null };
      });
    }
    return { src: src, subsRaw: subsRaw, pl: null };
  });
}

/** Film sayfasindaki kaynaklari Nuvio akislarina cevirir. */
function pageToStreams(html, pageUrl, mediaTitle, logPrefix) {
  var cfg = parsePlayerConfig(html);
  var sources = parseEmbeddedSources(html);
  if (!sources.length) {
    console.log(logPrefix + ' oynatici kaynagi bulunamadi: ' + pageUrl);
    return Promise.resolve([]);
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
    var streams = [];
    for (var k = 0; k < list.length; k++) {
      var src = list[k].src;
      var pl = list[k].pl;
      var subsRaw = list[k].subsRaw;
      var quality = 'auto';
      var best = pl ? pickBestVariant(pl.variants) : null;
      if (best && best.height) quality = best.height + 'p';
      else if (pl && pl.isMaster) quality = 'auto';
      else if (/\.mp4(\?|$)/i.test(src.stream)) quality = 'MP4';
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

      var suffix = src.provider +
        (src.kind === 'part' && src.part > 1 ? ' | Kisim ' + src.part : '') +
        ' | HLS | ' + quality;
      streams.push(makeStream(suffix, src.stream, quality, src.embed, subs, mediaTitle));
      console.log(logPrefix + ' akis: ' + src.provider + ' ' + quality + ' ' + src.stream);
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
  },
};

// ==========================================================================================
// FullHDFilmizlesene Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: fullhdfilmizlesene-scraper.js (tek dosya Node CLI scraper) Nuvio sozlesmesine
// birebir JavaScript'e cevirilmistir.
//
// v1.2.0 (site tamamen yenilendi):
//   - Yeni alan adi: fullhdfilmizlesene.now OLU (404); canli site fullhdfilmizlesene.co
//   - Arama: POST /arama/ (action=ajax_search&arama_kelime=...); yedek GET /arama/?s=...
//     Sonuc kartlari: <a class="image" href=".../<slug>-izle"> + <h2> baslik,
//     <span class="orj"> orijinal ad, <span class="box year"> yil
//   - Film sayfasi: h1 itemprop + JSON-LD (name/alternateName), /yil/<yil> linki ve
//     sayfa icinde IMDb kimligi (tt...) — eslesme dogrulamasi icin kullanilir
//   - Oynatici: pdata['prt_<grup><no>'] = '<base64 iframe>'; rvali('BSZtFmcmlGP')
//     ('PGlmcmFtZSB' = "<iframe ") oneki eksige eklenir, iframe src cikarilir.
//     Embedler: BoosterX, PXPlayer, FXPlayer, YouTube (fragman — atlanir).
//   - BoosterX (boosterx.stream/v/<id>): sayfa parklogic router kodu tasir; payload
//     base64 acilir, tarayici parametreleri eklenir ve router'a POST edilir. Donen
//     HTML player sayfasi icinden m3u8 cikarilir; router URL dondururse trafik
//     filtresi uygulanmistir (TR IP'li Nuvio cihazinda player HTML'i beklenir).
//   - PXPlayer/FXPlayer alan adlari su an oluyor (NXDOMAIN); RapidVid/autcomplete
//     JSONP akisi kaldirildi.
//
// NUVIO SOZLESMESI: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//
// HAYATA GERCEK ORTAMDA (Hermes): async/await YOK — tamami Promise zinciri, ES5 tarzidir.
// Buffer/URL/vm yok: saf JS b64/hex/utf8 cozuculer ve bracket tarayici kullanilir
// (HDFilmDelisi/FilmIzyon eklentileriyle ayni altyapi).
// ==========================================================================================

var BASE_URL = 'https://fullhdfilmizlesene.co';
var SITE_HOST = 'fullhdfilmizlesene.co';
var IMG_BASE = 'https://fullhdfilmizlesene.co';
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

/** Film detay meta'sini cikarir (baslik + yil + poster + aciklama + IMDb id). */
function parseDetail(html, url) {
  var ld = findJsonLd(html) || {};
  var h1 = grab(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i);
  var title = stripTags(h1) || ld.name || metaContent(html, 'og:title') || '';
  title = decodeEntities(String(title).replace(/\s*izle\s*$/i, '').trim());
  var orj = stripTags(grab(html, /<span[^>]*class=["'][^"']*\borj\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || '');
  var altTitle = decodeEntities(orj || '') || ld.alternateName || null;

  var ogImageTag = grab(html, /<meta[^>]+property=["']og:image["'][^>]*>/i);
  var poster = (ogImageTag ? attr(ogImageTag, 'content') : null) || ld.image || null;

  var description = stripTags(ld.description) ||
    stripTags(metaContent(html, 'og:description')) || '';

  var year = toInt(grab(html, /yil\/([0-9]{4})/i)) ||
    toInt(stripTags(grab(html, /<span[^>]*class=["'][^"']*\byear\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || '')) ||
    toInt(grab(html, /\b((?:19|20)[0-9]{2}) Filmleri izle/)) || null;

  var imdbId = grab(html, /imdb\.com\/title\/(tt\d+)/i) || grab(html, /\b(tt\d{7,8})\b/);

  return {
    url: url,
    slug: (String(url).replace(/\/+$/, '').match(/\/([^\/?#]+)$/) || [])[1] || null,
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

/** GET /arama/?s=<metin> sonuc sayfasindaki move_k film kartlarini cozer. */
function parseFilmList(html) {
  var films = [];
  var seen = {};
  var re = /<a[^>]*class=["'][^"']*\bimage\b[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var href = decodeEntities(m[1] || '');
    if (!/^https?:\/\//i.test(href)) continue;
    if (!/-izle(\/|$)/i.test(href)) continue;
    var slug = href.replace(/^https?:\/\/[^\/]+\//, '').replace(/\/+$/, '');
    if (!slug || seen[slug]) continue;
    var end = html.indexOf('</a>', m.index);
    if (end < 0) continue;
    var chunk = html.substring(m.index, end + 4);
    var title = decodeEntities(stripTags(grab(chunk, /<h2[^>]*>([\s\S]*?)<\/h2>/i) || ''));
    if (!title) {
      var at = attr(m[0], 'title') || '';
      title = decodeEntities(String(at).replace(/\s*izle\s*$/i, ''));
    }
    var orig = decodeEntities(stripTags(grab(chunk, /<span[^>]*class=["'][^"']*\borj\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || ''));
    var year = toInt(stripTags(grab(chunk, /<span[^>]*class=["'][^"']*\byear\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) || ''));
    var slugHit = (slug.match(/^(.*?)-izle$/) || [])[1];
    seen[slug] = 1;
    films.push({
      title: title,
      originalTitle: (orig && orig !== title) ? orig : null,
      slug: slug,
      url: href,
      year: year || null,
      poster: null,
      kind: slugHit || slug,
    });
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

function parseSearchSuggest(html) {
  // POST /arama/ (ajax_search) cevabi: <li><a title=".." href=".../<slug>">
  var out = [];
  var seen = {};
  var re = /<li>\s*<a[^>]*title=["']([^"']*)["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var title = decodeEntities((m[1] || '').trim());
    var href = decodeEntities((m[2] || '').trim());
    if (!/^https?:\/\//i.test(href)) continue;
    if (!/-izle(\/|$)/i.test(href)) continue; // yalnizca film sayfalari
    var slug = href.replace(/^https?:\/\/[^\/]+\//, '').replace(/\/+$/, '');
    if (!slug || seen[slug]) continue;
    seen[slug] = 1;
    out.push({ title: title, originalTitle: null, slug: slug, url: href, year: null, poster: null, kind: null });
  }
  return out;
}

/** Canli arama: POST /arama/ action=ajax_search (siteJS arama_suggest_ayd ile ayni). */
function searchSite(query) {
  var q = String(query || '').trim();
  if (!q) return Promise.resolve([]);
  return siteGet(BASE_URL + '/arama/', {
    method: 'POST',
    body: 'action=ajax_search&arama_kelime=' + encodeURIComponent(q),
    accept: '*/*',
    extraHeaders: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
    },
    referer: BASE_URL + '/',
  }).then(function (r) {
    var out = [];
    if (r.status === 200) out = parseSearchSuggest(String(r.body || ''));
    if (out.length) return out;
    // Yedek: GET /arama/?s=<metin> (sunucu tarafindan listelenen move_k kartlari)
    return siteGet(BASE_URL + '/arama/?s=' + encodeURIComponent(q), {})
      .then(function (r2) {
        if (r2.status !== 200) return [];
        return parseFilmList(r2.body);
      }).catch(function () { return []; });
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

/** Yeni oynatici yapisindaki partlari cikarir:
 *  pdata['prt_<grup><no>'] = '<base64 iframe kodu>' (rvali 'PGlmcmFtZSB' oneki). */
function parseEmbeddedSources(html) {
  var sources = [];
  var seen = {};
  var re = /pdata\[['"]prt_([A-Za-z0-9_-]+)['"]\]\s*=\s*['"]([A-Za-z0-9+\/=]+)['"]/g;
  var m;
  while ((m = re.exec(html)) !== null) {
    var key = m[1];
    var b64 = m[2];
    // rvali('BSZtFmcmlGP') = 'PGlmcmFtZSB' (<iframe ) — onek eksikse eklenir
    if (b64.substring(0, 11) !== 'PGlmcmFtZSB') b64 = 'PGlmcmFtZSB' + b64;
    var dec = '';
    try { dec = b64DecodeText(b64); } catch (e) { dec = ''; }
    var srcM = /src\s*=\s*["']([^"']+)["']/i.exec(dec);
    if (!srcM) continue;
    var url = decodeEntities(srcM[1]).trim();
    if (!/^https?:\/\//i.test(url) || seen[url]) continue;
    if (/youtube\.com|youtu\.be/i.test(url)) continue; // fragman: Nuvio akisi degil
    seen[url] = 1;
    var group = key.replace(/[0-9]+$/, '') || 'part';
    var provider = 'Embed';
    if (/boosterx/i.test(url)) provider = 'BoosterX';
    else if (/pxplayer/i.test(url)) provider = 'PXPlayer';
    else if (/fxplayer/i.test(url)) provider = 'FXPlayer';
    sources.push({
      provider: provider, providerId: group, kind: 'tek', part: 1,
      embed: url, resolved: false, stream: null, subtitles: [], errors: [],
    });
  }
  return sources;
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
  raw = raw.replace(/^['"]/, '').replace(/['"]$/, '');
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
      if (dec && /^https?:\/\//i.test(dec)) { found = dec; break; }
      if (/^https?:\/\//i.test(shifted)) { found = shifted; break; }
    }
  }
  return found;
}

/** Altyazi dosyasi adresi mi? (vtt/srt/ttml/ass/ssa/sub) - stream sanilmamali. */
function isSubtitleUrl(url) {
  return /\.(vtt|srt|ttml|ass|ssa|sub)(?:$|[?#])/i.test(String(url || ''));
}

/** "ad = { ... }" kalibindan JSON nesnesi cikarir (string literal duyarli). */
function extractJsonAfter(src, key) {
  var text = String(src || '');
  var re = new RegExp('(?:^|[^\\w$.])' + key + '\\s*=\\s*\\{', 'i');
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
  var avCall = /^\s*av\s*\(\s*['"]([^'"]+)['"]\s*\)\s*;?\s*$/.exec(raw);
  if (avCall) raw = avCall[1];
  if (/^\s*(?:eval\s*\(\s*)?function\s*\(/i.test(raw)) {
    var un = unpackPacked(raw);
    if (un) raw = un;
  }
  var cands = [raw, decodeHexish(raw)];
  for (var i = 0; i < cands.length; i++) {
    var s = String(cands[i] || '').replace(/\\\//g, '/').replace(/\\+$/, '').replace(/^\\+/, '');
    if (/^https?:\/\//i.test(s)) return s;
  }
  var blob = decodeAvBlob(raw);
  if (blob) return blob;
  return null;
}

/** Oynatici sayfasindan m3u8 + altyazilari cikarir.
 *  v1.1.0: resolveStreamValue zinciri (av/hex/packed/duz), av() sayfa taramasi,
 *  jwSetup kaynak/altyazi listesi ve isSubtitleUrl filtresi ekildi. */
function extractStreamFromPlayer(page) {
  var result = { stream: null, subtitles: [], raw: null };
  var scan = function (text) {
    if (!text) return;
    var m;
    var fileRe = /\\?"file\\?"\s*:\s*\\?"((?:[^"\\]|\\.)*?)\\?"/g;
    while ((m = fileRe.exec(text)) !== null) {
      var decoded = resolveStreamValue(m[1], page);
      if (!result.stream && decoded && !isSubtitleUrl(decoded)) {
        result.stream = decoded;
        result.raw = m[1];
      }
    }
    var capRe = /captions"\s*,\s*"file"\s*:\s*"([^"]+)"\s*,\s*"label"\s*:\s*"([^"]+)"/g;
    while ((m = capRe.exec(text)) !== null) {
      result.subtitles.push({ url: m[1].replace(/\\\//g, '/'), label: m[2] });
    }
    var altRe = /"label"\s*:\s*"([^"]*)"\s*,\s*"file"\s*:\s*"([^"]+)"/g;
    while ((m = altRe.exec(text)) !== null) {
      var exists = result.subtitles.some(function (s) { return s.url === m[2]; });
      if (!exists) result.subtitles.push({ url: m[2].replace(/\\\//g, '/'), label: m[1] });
    }
    if (!result.stream) {
      var direct = /"(https?:\\?\/\\?\/[^"'\s]+\.m3u8[^"'\s]*)"/i.exec(text);
      if (direct) result.stream = direct[1].replace(/\\\//g, '/').replace(/\\+$/, '');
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
  // av('...') cagrilari (yerel cozucu ile)
  var m2;
  var avRe = /\bav\s*\(\s*['"]([A-Za-z0-9+/=_\-]{8,})['"]\s*\)/g;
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
    var direct2 = /"(https?:\\?\/\\?\/?[^"'\s]+\.m3u8[^"'\s]*)"/i.exec(page);
    if (direct2) result.stream = direct2[1].replace(/\\\//g, '/').replace(/\\+$/, '');
  }
  return result;
}

/** RapidVid yol onekleri: ayni video kimligi farkli prefix'lerde durabilir. */
var RAPIDVID_PREFIXES = ['vx', 'vod', 'pt', 'fl', 'fastly'];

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

  function scanPage(page, cand) {
    var ex = extractStreamFromPlayer(page);
    if (ex.stream) {
      out.embed = cand;
      out.stream = ex.stream;
      out.subtitles = ex.subtitles;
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
        if (/^https?:\/\//i.test(im[1])) inners.push(im[1]);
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
    // 2) Resmi jeton: session-init (POST, govde rbl / bos)
    var bodies = ['rbl', undefined];
    var bi = 0;
    function tryInit() {
      if (!cfg || !cfg.b || bi >= bodies.length || Date.now() > deadline) return Promise.resolve(null);
      var body = bodies[bi++];
      return siteGet(cfg.b, {
        method: 'POST',
        body: body,
        extraHeaders: { 'Content-Type': 'text/plain;charset=UTF-8' },
        referer: embedUrl,
      }).then(function (r) {
        var j = null;
        try { j = JSON.parse(r.body); } catch (e) { j = null; }
        if (j && j.ok && j.x) return j.x;
        if (!j) out.errors.push('session-init JSON donmedi');
        return tryInit();
      }).catch(function (e) {
        out.errors.push('session-init: ' + (e && e.message ? e.message : e));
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

/** Player HTML'inden m3u8 cikarir; ic ice iframe'leri de tarar (3 seviye). */
function resolvePlayerHtml(page, embedUrl, referer, out) {
  var ex = extractStreamFromPlayer(page);
  if (ex.stream) {
    out.stream = ex.stream;
    out.subtitles = ex.subtitles;
    return Promise.resolve(out);
  }
  var inners = [];
  var im;
  var innerRe = /<iframe[^>]*src=["']([^"']+)["'][^>]*>/gi;
  while ((im = innerRe.exec(page)) !== null) {
    if (/^https?:\/\//i.test(im[1]) && !/youtube\.com|youtu\.be/i.test(im[1])) inners.push(im[1]);
    if (inners.length >= 4) break;
  }
  var i = 0;
  function next() {
    if (i >= inners.length) {
      out.errors.push('player HTML icinde m3u8 bulunamadi');
      return Promise.resolve(out);
    }
    var inner = inners[i++];
    return siteGet(inner, { referer: embedUrl, accept: '*/*' }).then(function (ir) {
      if (ir.status !== 200) return next();
      var ex2 = extractStreamFromPlayer(String(ir.body || ''));
      if (ex2.stream) {
        out.stream = ex2.stream;
        out.subtitles = ex2.subtitles;
        out.innerPlayer = inner;
        return out;
      }
      return next();
    }).catch(function () { return next(); });
  }
  return next();
}

/** BoosterX: embed sayfasi parklogic router tasiyabilir.
 *  1) embed sayfasi -> payload (eyJwYXJhbWV0ZXJzIj... b64 JSON) + router URL cikar
 *  2) tarayici parametreleri eklenip router'a POST edilir
 *  3) donen HTML -> player -> m3u8 ; donen URL -> trafik filtresi (basarisiz) */
function resolveBoosterx(embedUrl, referer) {
  var out = { provider: 'BoosterX', embed: embedUrl, stream: null, subtitles: [], errors: [], blocked: false };
  return siteGet(embedUrl, { referer: referer || BASE_URL + '/', accept: '*/*' }).then(function (r) {
    var page = String(r.body || '');
    if (r.status !== 200) {
      out.errors.push('embed ' + r.status + ': ' + embedUrl);
      return out;
    }
    if (/Just a moment|cf_chl|challenge-platform/i.test(page.substring(0, 800))) {
      out.blocked = true;
      out.errors.push('CF engeli (embed)');
      return out;
    }
    var payload = /["'](eyJwYXJhbWV0ZXJzIj[A-Za-z0-9+\/=]+)["']/.exec(page);
    var routerUrl = /["'](https?:\/\/[^"']*router\.[^"']+)["']/.exec(page);
    if (!payload || !routerUrl) {
      // Router yoksa sayfa dogrudan player olabilir
      return resolvePlayerHtml(page, embedUrl, referer, out);
    }
    var params = null;
    try { params = JSON.parse(b64DecodeText(payload[1])); } catch (e) { params = null; }
    if (!params || !params.parameters) {
      out.errors.push('router payload cozulemedi');
      return out;
    }
    var p = params.parameters;
    p.adBlockingDetected = false;
    p.isIframe = true;
    p.refererBrowser = referer || BASE_URL + '/';
    p.timezoneBrowser = 'Europe/Istanbul';
    p.timezoneOffset = -180;
    p.webdriver = false;
    p.gpu = null;
    return siteGet(routerUrl[1], {
      method: 'POST',
      body: JSON.stringify(params),
      accept: '*/*',
      extraHeaders: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'Origin': 'https://boosterx.stream',
      },
      referer: embedUrl,
    }).then(function (rr) {
      var body = String(rr.body || '').trim();
      if (/^https?:\/\//i.test(body)) {
        // Router bu IP/oturumu reklam yonlendirmesine gonderdi; player HTML degil
        out.blocked = true;
        out.errors.push('router trafik filtresi (URL dondu; TR IP gerekiyor)');
        return out;
      }
      if (rr.status !== 200 || !body) {
        out.errors.push('router ' + rr.status);
        return out;
      }
      return resolvePlayerHtml(body, embedUrl, referer, out);
    });
  }).catch(function (e) {
    out.errors.push('okunamadi: ' + (e && e.message ? e.message : e));
    return out;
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
      var imdbOk = !!(meta.imdbId && d.imdbId &&
        d.imdbId.toLowerCase() === String(meta.imdbId).toLowerCase());
      if (imdbOk || (bestScore >= 75 && yearOk)) {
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
  var url = BASE_URL + '/' + slug + '-izle/';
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
    if (String(id || '').indexOf('tt') === 0) meta.imdbId = String(id);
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
  if (/boosterx/i.test(src.embed)) task = resolveBoosterx(src.embed, referer);
  else if (/rapidvid/i.test(src.embed)) task = resolveRapidVid(src.embed, cfg, referer);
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
  },
};

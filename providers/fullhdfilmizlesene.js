// ==========================================================================================
// FullHDFilmizlesene Scraper for Nuvio Local Scrapers — v1.2.0
// ------------------------------------------------------------------------------------------
// Kaynak site: https://www.fullhdfilmizlesene.now  (Laravel + "flex" temasi)
// FullHdFilmIzleseneScraper.kt ile senkronize edildi. Hermes uyumlu ES5: async/await YOK,
// Buffer/vm YOK. Not: Bu dosya kasitli olarak SIFIR ters bolu (backslash) karakteri icerir;
// tum regex kacislari BS = String.fromCharCode(92) sabiti ile calisma aninda kurulur.
//
// v1.2.0 ozet:
//   - siteGet: site 404/403/challenge donerse Google Translate proxy uzerinden yeniden deneme
//   - RapidVid yeni bicim: window._p8 av-token -> URL ya da JSON payload (cm/tm/m/i + ct)
//   - RapidVid host yedegi: rapidvid.org -> rapidvid.net / rapidvid.to
//   - Yeni cozuculer: TurboImgz, TRPlayer (master.txt), VidMoxy (hex / packed)
//   - turbo kaynaklari turbo.imgz.me/play/<id> bicimine normalize edilir
//   - Watch token: 5 strateji + x/token/gate/key taramasi
//   - Site yedegi: /player/client.php -> items -> ajax-data cozumu
//   - Sayfadaki gomulu iframe'ler de kaynak listesine eklenir
//
// NUVIO SOZLESMESI: getStreams(id, mediaType, season, episode)
//   -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
// Site yalnizca FILM icerir; season/episode parametreleri bu saglayicida kullanilmaz.
// ==========================================================================================

var BASE_URL = 'https://www.fullhdfilmizlesene.now';
var SITE_HOST = 'fullhdfilmizlesene.now';
var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';
var BS = String.fromCharCode(92);   // ters bolu (kaynakta hic literal backslash yok)
var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var NL = String.fromCharCode(10);
var CR = String.fromCharCode(13);
var TAB = String.fromCharCode(9);

// ==========================================================================================
// 1) METIN YARDIMCILARI
// ==========================================================================================

function decodeEntities(s) {
  var out = String(s || '');
  var pairs = [
    ['&nbsp;', ' '], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'],
    ['&quot;', DQ], ['&#39;', APOS], ['&#039;', APOS], ['&apos;', APOS],
    ['&rsquo;', String.fromCharCode(8217)], ['&mdash;', String.fromCharCode(8212)],
    ['&ndash;', String.fromCharCode(8211)],
    ['&uuml;', 'u'], ['&ouml;', 'o'], ['&ccedil;', 'c'],
  ];
  for (var i = 0; i < pairs.length; i++) {
    while (out.indexOf(pairs[i][0]) !== -1) out = out.split(pairs[i][0]).join(pairs[i][1]);
  }
  var dec = /&#([0-9]+);/g;
  out = out.replace(dec, function (mm, d) { return String.fromCharCode(parseInt(d, 10)); });
  var hex = /&#x([0-9A-Fa-f]+);/gi;
  out = out.replace(hex, function (mm, h) { return String.fromCharCode(parseInt(h, 16)); });
  return out;
}

function stripTags(html) {
  var t = String(html || '');
  t = t.replace(/<script[^]*?<[ /]script>/gi, ' ');
  t = t.replace(/<style[^]*?<[ /]style>/gi, ' ');
  t = t.replace(/<br[ ]*[/]?>/gi, ' ');
  t = t.replace(/<[^>]+>/g, ' ');
  t = t.replace(/ {2,}/g, ' ');
  return decodeEntities(t).trim();
}

function toInt(v) {
  var n = parseInt(String(v || '').replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function isWs(c) {
  var x = c.charCodeAt(0);
  return x === 32 || (x >= 9 && x <= 13);
}

function splitWords(s) {
  var parts = String(s || '').split(' ');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    if (parts[i]) out.push(parts[i]);
  }
  return out;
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

function filmSlugFromUrl(url) {
  var parts = String(url || '').split('/film/');
  if (parts.length < 2 || !parts[1]) return null;
  return parts[1].split('/')[0] || null;
}

function isHttpUrl(s) {
  var t = String(s || '');
  return t.indexOf('http://') === 0 || t.indexOf('https://') === 0;
}

function endsWithAny(s, list) {
  var t = String(s || '').split('?')[0].split('#')[0].toLowerCase();
  for (var i = 0; i < list.length; i++) {
    var e = list[i];
    if (t.length >= e.length && t.substring(t.length - e.length) === e) return true;
  }
  return false;
}

function stripTrailingBS(s) {
  var t = String(s || '');
  while (t.length > 0 && t.charAt(t.length - 1) === BS) t = t.substring(0, t.length - 1);
  return t;
}

function stripLeadingBS(s) {
  var t = String(s || '');
  while (t.length > 0 && t.charAt(0) === BS) t = t.substring(1);
  return t;
}

/** URL'nin origin kismini dondurur (https://host). */
function originOf(url) {
  var u = String(url || '');
  var se = u.indexOf('://');
  if (se === -1) return '';
  var rest = u.substring(se + 3);
  var end = rest.length;
  var stops = ['/', '?', '#'];
  for (var s = 0; s < stops.length; s++) {
    var p = rest.indexOf(stops[s]);
    if (p !== -1 && p < end) end = p;
  }
  return u.substring(0, se + 3) + rest.substring(0, end);
}

function isYoutubeUrl(u) {
  return u.indexOf('youtube.com') !== -1 || u.indexOf('youtu.be') !== -1;
}

/** HTML etiketinden nitelik degeri okur (indexOf tabanli). */
function attrValue(tag, name) {
  var needle = name + '=';
  var i = tag.indexOf(needle);
  while (i !== -1) {
    var prev = i > 0 ? tag.charAt(i - 1) : ' ';
    if (!/[A-Za-z0-9_$-]/.test(prev)) {
      var j = i + needle.length;
      while (j < tag.length && isWs(tag.charAt(j))) j++;
      var c = tag.charAt(j);
      if (c === DQ || c === APOS) {
        var k = tag.indexOf(c, j + 1);
        if (k !== -1) return decodeEntities(tag.substring(j + 1, k));
        return null;
      }
    }
    i = tag.indexOf(needle, i + 1);
  }
  return null;
}

/** <meta property/name="prop" ... content="..."> degerini okur. */
function metaContent(html, prop) {
  var needle = DQ + prop + DQ;
  var i = html.indexOf(needle);
  while (i !== -1) {
    var tagStart = html.lastIndexOf('<meta', i);
    var tagEnd = html.indexOf('>', i);
    if (tagStart !== -1 && tagEnd !== -1 && tagEnd > tagStart) {
      var c = attrValue(html.substring(tagStart, tagEnd + 1), 'content');
      if (c) return c;
    }
    i = html.indexOf(needle, i + 1);
  }
  return null;
}

/** Etiket listesinde class degeri verilen kelimeyi iceren ilk ogeyi bulur. */
function findTagByClass(html, tagName, className, from) {
  var i = html.indexOf('<' + tagName, from || 0);
  while (i !== -1) {
    var tagEnd = html.indexOf('>', i);
    if (tagEnd === -1) return null;
    var cls = attrValue(html.substring(i, tagEnd + 1), 'class') || '';
    if (splitWords(cls).indexOf(className) !== -1) return { start: i, tagEnd: tagEnd };
    i = html.indexOf('<' + tagName, tagEnd);
  }
  return null;
}

/** <span class="name">icerik</span> icerigini dondurur. */
function spanByClass(scope, className) {
  var i = scope.indexOf('<span');
  while (i !== -1) {
    var tagEnd = scope.indexOf('>', i);
    if (tagEnd === -1) return null;
    var cls = attrValue(scope.substring(i, tagEnd + 1), 'class') || '';
    if (splitWords(cls).indexOf(className) !== -1) {
      var close = scope.indexOf('</span>', tagEnd);
      if (close !== -1) return scope.substring(tagEnd + 1, close);
    }
    i = scope.indexOf('<span', tagEnd);
  }
  return null;
}

/** "ad = { ... }" kalibindan JSON nesnesi cikarir. */
function extractJsonAfter(src, key) {
  var text = String(src || '');
  var i = text.indexOf(key);
  while (i !== -1) {
    var prev = i > 0 ? text.charAt(i - 1) : ' ';
    if (!/[A-Za-z0-9_$.]/.test(prev)) {
      var j = i + key.length;
      while (j < text.length && isWs(text.charAt(j))) j++;
      if (text.charAt(j) === '=') {
        j++;
        while (j < text.length && isWs(text.charAt(j))) j++;
        if (text.charAt(j) === '{') {
          var end = matchBracket(text, j, '{', '}');
          if (end > 0) {
            try { return JSON.parse(text.substring(j, end + 1)); } catch (e) { return null; }
          }
        }
      }
    }
    i = text.indexOf(key, i + 1);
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
      if (ch === BS) { i++; continue; }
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
      if (ch === BS) { cur += src.charAt(i + 1) || ''; i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === DQ || ch === APOS) { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; cur += ch; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur);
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
    if (c !== BS) { out += c; continue; }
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

function extractFirstStringLiteral(s) {
  var t = String(s || '');
  var i = 0;
  while (i < t.length && t.charAt(i) !== DQ && t.charAt(i) !== APOS) i++;
  if (i >= t.length) return null;
  var quote = t.charAt(i);
  var j = i + 1;
  while (j < t.length) {
    if (t.charAt(j) === BS) { j += 2; continue; }
    if (t.charAt(j) === quote) return t.substring(i + 1, j);
    j++;
  }
  return null;
}

/** "= '...'" biciminde tirnakli deger okur. */
function extractQuotedAfter(seg, marker) {
  var i = seg.indexOf(marker);
  if (i === -1) return null;
  var j = i + marker.length;
  while (j < seg.length && isWs(seg.charAt(j))) j++;
  var c = seg.charAt(j);
  if (c !== DQ && c !== APOS) return null;
  var k = seg.indexOf(c, j + 1);
  if (k === -1) return null;
  return seg.substring(j + 1, k);
}

/** Metindeki cift/tek tirnak icindeki http adreslerini tarar. */
function scanQuotedUrls(text, cb) {
  var markers = [DQ + 'http', APOS + 'http'];
  for (var mi = 0; mi < markers.length; mi++) {
    var i = text.indexOf(markers[mi]);
    while (i !== -1) {
      var q = text.charAt(i);
      var k = i + 1;
      var val = '';
      while (k < text.length) {
        var ch = text.charAt(k);
        if (ch === BS) { val += ch + (text.charAt(k + 1) || ''); k += 2; continue; }
        if (ch === q) break;
        val += ch;
        k++;
      }
      cb(val);
      i = text.indexOf(markers[mi], k);
    }
  }
}

/** Metindeki "file": "..." degerlerini tarar (konum ve deger sonuyla). */
function scanFileValues(text, cb) {
  var i = text.indexOf('"file"');
  while (i !== -1) {
    var j = i + 6;
    while (j < text.length && isWs(text.charAt(j))) j++;
    if (text.charAt(j) === ':') {
      j++;
      while (j < text.length && isWs(text.charAt(j))) j++;
      if (text.charAt(j) === DQ) {
        var k = j + 1;
        var val = '';
        while (k < text.length) {
          var ch = text.charAt(k);
          if (ch === BS) { val += ch + (text.charAt(k + 1) || ''); k += 2; continue; }
          if (ch === DQ) break;
          val += ch;
          k++;
        }
        cb(val, i, k + 1);
      }
    }
    i = text.indexOf('"file"', i + 1);
  }
}

// ==========================================================================================
// 2) SAF KOD COZUCULER
// ==========================================================================================

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function () {
  for (var i = 0; i < B64_ALPHABET.length; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
})();

var WS_RE = new RegExp('[' + NL + CR + TAB + ' ]+', 'g');

function b64Decode(str) {
  var s = String(str || '').replace(WS_RE, '').replace(/-/g, '+').replace(/_/g, '/');
  var out = [];
  var bits = 0;
  var acc = 0;
  for (var i = 0; i < s.length; i++) {
    if (s.charAt(i) === '=') break;
    var v = B64_LOOKUP[s.charAt(i)];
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

function utf8Bytes(str) {
  var out = [];
  var s = String(str || '');
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
    else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
  }
  return out;
}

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

/** hex kacisli (xNN) degeri duz metne cevirir. */
function decodeHexish(value) {
  var s = String(value || '').trim();
  if (!s) return '';
  var marker = BS + 'x';
  if (s.indexOf(marker) !== -1) {
    var bytes = [];
    var i = s.indexOf(marker);
    while (i !== -1) {
      var code = parseInt(s.substring(i + 2, i + 4), 16);
      if (Number.isFinite(code)) bytes.push(code);
      i = s.indexOf(marker, i + 2);
    }
    var head = s.split(marker).join('');
    return head + utf8Decode(bytes);
  }
  if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0 && s.length >= 20) {
    return utf8Decode(hexToBytes(s));
  }
  return s;
}

// ==========================================================================================
// 3) SITE SIFRELEME
// ==========================================================================================

/** "v2...." degerini cozer: ters -> base64 -> XOR((hostname|fmx)). */
function decodeDataQ(value, host) {
  var t = String(value || '');
  if (!t) return '';
  var h = String(host || SITE_HOST);
  if (t.indexOf('v2.') !== 0) return b64DecodeText(t);
  var e = reverseString(t.substring(3)).replace(/-/g, '+').replace(/_/g, '/');
  e += '==='.substring((e.length + 3) % 4);
  var raw = b64Decode(e);
  var keyStr = (h.replace('www.', '')) + '|fmx';
  var kb = [];
  for (var i = 0; i < keyStr.length; i++) kb.push(keyStr.charCodeAt(i) & 0xFF);
  var outBytes = [];
  for (var j = 0; j < raw.length; j++) {
    outBytes.push((raw[j] ^ kb[(7 * j + raw.length) % kb.length] ^ (13 * j + 31)) & 255);
  }
  return utf8Decode(outBytes);
}

/** .ajax-data[data-id] bloklarindaki sifreli HTML'i cozer (data-no + "ajax" maskesi). */
function decodeAjaxData(id, no) {
  try {
    var key = String(no) + 'ajax';
    var mask = 255 & (key.charCodeAt(0) ^ key.length);
    // dolgulu base64'te '=' isaretleri terste one gelecegi icin once temizlenir
    var a = reverseString(String(id || '').split('=').join('')).replace(/-/g, '+').replace(/_/g, '/');
    a += '==='.substring((a.length + 3) % 4);
    var bytes = b64Decode(a);
    for (var i = 0; i < bytes.length; i++) bytes[i] = (bytes[i] ^ mask) & 255;
    return utf8Decode(bytes);
  } catch (e) { return ''; }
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

// ==========================================================================================
// 4) PACKED (DEAN EDWARDS) ACICI
// ==========================================================================================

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

function isWordChar(c) {
  return /[A-Za-z0-9_$]/.test(c);
}

/** Kelime siniri denetimiyle token -> kelime degisimi (regex yerine tarama). */
function replaceWord(s, token, word) {
  if (!token) return s;
  var out = '';
  var i = 0;
  while (i < s.length) {
    var idx = s.indexOf(token, i);
    if (idx === -1) { out += s.substring(i); break; }
    var before = idx > 0 ? s.charAt(idx - 1) : ' ';
    var afterIdx = idx + token.length;
    var after = afterIdx < s.length ? s.charAt(afterIdx) : ' ';
    if (!isWordChar(before) && !isWordChar(after)) {
      out += s.substring(i, idx) + word;
    } else {
      out += s.substring(i, afterIdx);
    }
    i = afterIdx;
  }
  return out;
}

/** eval(function(p,a,c,k,e,d)(...) bicimindeki packed kodu eval'siz acar. */
function unpackPacked(code) {
  try {
    var src = String(code || '');
    var fi = src.indexOf('function(');
    if (fi === -1) fi = src.indexOf('function (');
    if (fi === -1) return null;
    var pOpen = src.indexOf('(', fi);
    if (pOpen === -1) return null;
    var pClose = matchBracket(src, pOpen, '(', ')');
    if (pClose === -1) return null;
    var params = src.substring(pOpen + 1, pClose).split(',');
    if (params.length < 6) return null;
    if (params[0].trim() !== 'p') return null;
    var brace = src.indexOf('{', pClose);
    if (brace === -1 || brace > pClose + 60) return null;
    var braceEnd = matchBracket(src, brace, '{', '}');
    if (braceEnd === -1) return null;
    var i = braceEnd + 1;
    while (i < src.length && isWs(src.charAt(i))) i++;
    if (src.charAt(i) !== '(') return null;
    var callEnd = matchBracket(src, i, '(', ')');
    if (callEnd === -1) return null;
    var args = splitTopLevel(src.substring(i + 1, callEnd));
    if (args.length < 4) return null;
    var payload = unquoteJsString(args[0]);
    var a = parseInt(args[1], 10);
    var cCount = parseInt(args[2], 10);
    if (!Number.isFinite(a) || !Number.isFinite(cCount)) return null;
    var kRaw = extractFirstStringLiteral(args[3]);
    if (kRaw === null) {
      var arrSrc = args[3].trim();
      if (arrSrc.charAt(0) === '[') {
        try { kRaw = null; kRaw = JSON.parse(arrSrc.split(APOS).join(DQ)).join('|'); } catch (e2) { kRaw = null; }
      }
    }
    if (kRaw === null) return null;
    var k = kRaw.split('|');
    var flat36 = src.indexOf('c.toString(36)') !== -1;
    for (var c = cCount - 1; c >= 0; c--) {
      var word = k[c];
      if (word) {
        payload = replaceWord(payload, flat36 ? c.toString(36) : baseN(c, a), word);
      }
    }
    return payload;
  } catch (e) { return null; }
}

// ==========================================================================================
// 5) HTTP KATMANI (throttle + backoff + translate proxy yedegi)
// ==========================================================================================

var _lastRequestAt = 0;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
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

function isSiteHostUrl(url) {
  var u = String(url || '');
  var se = u.indexOf('://');
  if (se === -1) return false;
  var rest = u.substring(se + 3);
  var end = rest.length;
  var stops = ['/', '?', '#'];
  for (var s = 0; s < stops.length; s++) {
    var p = rest.indexOf(stops[s]);
    if (p !== -1 && p < end) end = p;
  }
  var host = rest.substring(0, end).toLowerCase();
  if (host.indexOf('www.') === 0) host = host.substring(4);
  var siteHost = SITE_HOST.toLowerCase();
  return host === siteHost || host.indexOf('.' + siteHost) !== -1;
}

/** Site adresini Google Translate proxy adresine cevirir (site 404/403 verirse). */
function translateProxyUrl(url) {
  if (!isSiteHostUrl(url)) return null;
  var u = String(url || '');
  var se = u.indexOf('://');
  if (se === -1) return null;
  var rest = u.substring(se + 3);
  var hostEnd = rest.length;
  var stops = ['/', '?', '#'];
  for (var s = 0; s < stops.length; s++) {
    var p = rest.indexOf(stops[s]);
    if (p !== -1 && p < hostEnd) hostEnd = p;
  }
  var host = rest.substring(0, hostEnd).toLowerCase();
  if (host.indexOf('www.') === 0) host = host.substring(4);
  var path = rest.substring(hostEnd) || '/';
  var trParams = '_x_tr_sl=tr&_x_tr_tl=en&_x_tr_hl=en';
  return 'https://' + host.split('.').join('-') + '.translate.goog' + path +
    (path.indexOf('?') !== -1 ? '&' : '?') + trParams;
}

/** Tum istekler buradan gecer; 429/5xx'te geri cekilme, 404/403/challenge'ta proxy yedegi. */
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
    var pageHead = String(r.body || '').substring(0, 2000);
    var headLower = pageHead.toLowerCase();
    var challenge = headLower.indexOf('just a moment') !== -1 ||
      headLower.indexOf('cf_chl') !== -1 ||
      headLower.indexOf('challenge-platform') !== -1 ||
      headLower.indexOf('cf-browser-verification') !== -1;
    if ((r.status === 404 || r.status === 403 || challenge) && !opts._viaProxy && isSiteHostUrl(url)) {
      var proxied = translateProxyUrl(url);
      if (proxied) {
        console.log('[FullHDFilmizlesene][http] ' + r.status + ' -> translate.goog proxy deneniyor: ' + url);
        var proxyOpts = Object.assign({}, opts, { _viaProxy: true });
        return siteGet(proxied, proxyOpts).then(function (pr) {
          if (pr.status === 200) return pr;
          return r;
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

function getPage(url, options) {
  return siteGet(url, options).then(function (r) {
    if (r.status !== 200) throw new Error('Sayfa ' + r.status + ': ' + url);
    return r.body;
  });
}

// ==========================================================================================
// 6) ARAMA + META COZUMLEME (TMDB / Cinemeta)
// ==========================================================================================

function searchSite(query) {
  var q = encodeURIComponent(String(query || '').trim());
  var url = BASE_URL + '/autocomplete/q.php?q=' + q + '&callback=x';
  return siteGet(url, { accept: '*/*' }).then(function (r) {
    var out = [];
    if (r.status === 200) {
      var text = String(r.body || '').trim();
      var p1 = text.indexOf('(');
      var p2 = text.lastIndexOf(')');
      if (p1 !== -1 && p2 > p1) {
        try {
          var arr = JSON.parse(text.substring(p1 + 1, p2));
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
            });
          }
        } catch (e) { /* JSONP bozuk; yedege dusulur */ }
      }
    }
    if (!out.length) {
      var words = splitWords(String(query || ''));
      return siteGet(BASE_URL + '/arama/' + encodeURIComponent(words.join('+')))
        .then(function (r2) {
          if (r2.status !== 200) return [];
          return parseFilmList(r2.body);
        }).catch(function () { return []; });
    }
    return out;
  }).catch(function () { return []; });
}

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
    return { names: names, year: toInt(String(date).substring(0, 4)) };
  });
}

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
    return { names: names, year: toInt(String(date).substring(0, 4)) };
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
      };
    });
  }
  return tryType();
}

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
// 7) DETAY + LISTE PARSE
// ==========================================================================================

function jsonLdBlocks(html) {
  var out = [];
  var marker = 'application/ld+json';
  var i = html.indexOf(marker);
  while (i !== -1) {
    var open = html.indexOf('>', i);
    var close = html.indexOf('</script>', open);
    if (open !== -1 && close !== -1) {
      try { out.push(JSON.parse(decodeEntities(html.substring(open + 1, close).trim()))); }
      catch (e) { /* bozuk blok atlanir */ }
      i = html.indexOf(marker, close);
    } else {
      break;
    }
  }
  return out;
}

/** JSON-LD'den yil (dateCreated/datePublished, @graph dahil). */
function ldYear(html) {
  var blocks = jsonLdBlocks(html);
  for (var i = 0; i < blocks.length; i++) {
    var b = blocks[i];
    var cands = [b];
    if (b['@graph'] && typeof b['@graph'].length === 'number') cands = b['@graph'].concat(cands);
    for (var j = 0; j < cands.length; j++) {
      var y = toInt(String(cands[j].dateCreated || cands[j].datePublished || '').substring(0, 4));
      if (y) return y;
    }
  }
  return null;
}

function imdbIdFromHtml(html) {
  var marker = 'imdb.com/title/tt';
  var i = html.indexOf(marker);
  if (i === -1) return null;
  var id = 'tt';
  var j = i + marker.length;
  while (j < html.length && html.charAt(j) >= '0' && html.charAt(j) <= '9') {
    id += html.charAt(j);
    j++;
  }
  return id.length > 2 ? id : null;
}

/** Film detay meta'sini cikarir (baslik + yil + poster + aciklama). */
function parseDetail(html, url) {
  var blocks = jsonLdBlocks(html);
  var ld = {};
  for (var i = 0; i < blocks.length; i++) {
    if (blocks[i].name || blocks[i].description) { ld = blocks[i]; break; }
  }
  var h1 = '';
  var h1i = html.indexOf('<h1');
  if (h1i !== -1) {
    var h1Open = html.indexOf('>', h1i);
    var h1Close = html.indexOf('</h1>', h1Open);
    if (h1Open !== -1 && h1Close !== -1) h1 = stripTags(html.substring(h1Open + 1, h1Close));
  }
  var h2 = '';
  var iz = html.indexOf('izle-titles');
  if (iz !== -1) {
    var h2i = html.indexOf('<h2', iz);
    if (h2i !== -1) {
      var h2Open = html.indexOf('>', h2i);
      var h2Close = html.indexOf('</h2>', h2Open);
      if (h2Open !== -1 && h2Close !== -1) h2 = stripTags(html.substring(h2Open + 1, h2Close));
    }
  }
  var title = h1 || ld.name || metaContent(html, 'og:title') || '';
  var altTitle = h2 || ld.alternateName || null;

  var poster = null;
  var afis = findTagByClass(html, 'img', 'ic-afis');
  if (afis) poster = attrValue(html.substring(afis.start, afis.tagEnd + 1), 'src');
  if (!poster) poster = ld.image || metaContent(html, 'og:image');

  var description = '';
  var oz = html.indexOf('ozet-ic');
  if (oz !== -1) {
    var ozOpen = html.indexOf('>', oz);
    var ozClose = html.indexOf('</div>', ozOpen);
    if (ozOpen !== -1 && ozClose !== -1) description = stripTags(html.substring(ozOpen + 1, ozClose));
  }
  if (!description) description = stripTags(ld.description || '');

  return {
    url: url,
    slug: filmSlugFromUrl(url),
    title: title,
    originalTitle: (altTitle && altTitle !== title) ? altTitle : null,
    description: description,
    year: ldYear(html),
    poster: poster || null,
    imdbId: imdbIdFromHtml(html),
  };
}

/** /arama/<metin> yedek arama sayfasindaki film kartlarini cozer. */
function parseFilmList(html) {
  var films = [];
  var i = html.indexOf('<li');
  while (i !== -1) {
    var liTagEnd = html.indexOf('>', i);
    var liClose = html.indexOf('</li>', liTagEnd);
    if (liTagEnd === -1 || liClose === -1) break;
    var liCls = attrValue(html.substring(i, liTagEnd + 1), 'class') || '';
    if (splitWords(liCls).indexOf('film') !== -1) {
      var li = html.substring(liTagEnd + 1, liClose);
      var aOpen = li.indexOf('<a');
      if (aOpen !== -1) {
        var aTagEnd = li.indexOf('>', aOpen);
        var aClose = li.indexOf('</a>', aTagEnd);
        if (aTagEnd !== -1 && aClose !== -1) {
          var aTag = li.substring(aOpen, aTagEnd + 1);
          if (splitWords(attrValue(aTag, 'class') || '').indexOf('tt') !== -1) {
            var href = decodeEntities(attrValue(aTag, 'href') || '');
            var slug = filmSlugFromUrl(href);
            var title = stripTags(spanByClass(li, 'film-title')) || stripTags(li.substring(aTagEnd + 1, aClose));
            var kt = stripTags(spanByClass(li, 'kt') || '');
            var year = toInt(stripTags(spanByClass(li, 'film-yil') || ''));
            var poster = null;
            var afis = findTagByClass(li, 'img', 'afis');
            if (afis) {
              var imgTag = li.substring(afis.start, afis.tagEnd + 1);
              poster = attrValue(imgTag, 'data-src') || attrValue(imgTag, 'data-srcset') || attrValue(imgTag, 'src') || null;
              if (poster && poster.indexOf(',') !== -1) poster = poster.split(',')[0].trim().split(' ')[0];
            }
            if (!poster) {
              var srcSet = attrValue(li, 'srcset');
              if (srcSet) poster = srcSet.split(',')[0].trim().split(' ')[0];
            }
            if (slug && title) {
              films.push({
                title: title,
                originalTitle: kt || null,
                slug: slug,
                url: isHttpUrl(href) ? href : BASE_URL + '/film/' + slug + '/',
                year: year || null,
                poster: poster || null,
              });
            }
          }
        }
      }
    }
    i = html.indexOf('<li', liClose);
  }
  return films;
}

// ==========================================================================================
// 8) OYNATICI COZUMLEME
// ==========================================================================================

/** Sayfadaki <script data-q> oynatici config'ini cozer. */
function parsePlayerConfig(html) {
  var i = html.indexOf('data-q=');
  if (i === -1) return null;
  var tagStart = html.lastIndexOf('<script', i);
  var tagEnd = html.indexOf('>', i);
  if (tagStart === -1 || tagEnd === -1) return null;
  var qv = attrValue(html.substring(tagStart, tagEnd + 1), 'data-q');
  if (!qv) return null;
  var raw = decodeDataQ(qv, SITE_HOST);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

/** Sayfadaki var scx = {...} blogunu cozer. */
function parseScxRaw(html) {
  var i = html.indexOf('var scx');
  if (i === -1) return null;
  var b = html.indexOf('{', i);
  if (b === -1) return null;
  var e = matchBracket(html, b, '{', '}');
  if (e === -1) return null;
  try { return JSON.parse(html.substring(b, e + 1)); } catch (e2) { return null; }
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
  out.sort(function (a, b) {
    var oa = a.order === null ? 9999 : Number(a.order);
    var ob = b.order === null ? 9999 : Number(b.order);
    return oa - ob;
  });
  return out;
}

/** "turbo" kaynaklarinin adresi turbo.imgz.me/play/<id> bicimine cevrilir. */
function normalizeTurboEmbed(sourceName, url) {
  if (String(sourceName || '').toLowerCase().indexOf('turbo') === -1) return url;
  var u = String(url || '');
  var lower = u.toLowerCase();
  var marker = null;
  if (lower.indexOf('movie/') !== -1) marker = 'movie/';
  else if (lower.indexOf('watch/') !== -1) marker = 'watch/';
  if (!marker) return url;
  var i = lower.indexOf(marker) + marker.length;
  var rest = u.substring(i);
  var end = rest.length;
  var stops = ['/', '?', '#'];
  for (var s = 0; s < stops.length; s++) {
    var p = rest.indexOf(stops[s]);
    if (p !== -1 && p < end) end = p;
  }
  var id = rest.substring(0, end);
  return id ? 'https://turbo.imgz.me/play/' + id : url;
}

/** Sayfadaki gomulu kaynaklari (embed) cikarir: scx + ajax-data bloklari + iframe'ler. */
function parseEmbeddedSources(html) {
  var sources = [];
  function pushSource(provider, providerId, kind, part, embed) {
    for (var d = 0; d < sources.length; d++) {
      if (sources[d].embed === embed) return;
    }
    sources.push({
      provider: provider, providerId: providerId, kind: kind, part: part,
      embed: embed, resolved: false, stream: null, subtitles: [], errors: [],
    });
  }
  var decoded = decodeScx(parseScxRaw(html));
  for (var i = 0; i < decoded.length; i++) {
    var s = decoded[i];
    for (var p = 0; p < s.parts.length; p++) {
      pushSource(s.name, s.id, s.parts[p].kind, s.parts[p].index, normalizeTurboEmbed(s.name, s.parts[p].url));
    }
  }
  // .ajax-data[data-id] bloklari: sifreli oynatici HTML'i (bazen scx yerine kullanilir)
  var ax = html.indexOf('ajax-data');
  while (ax !== -1) {
    var tagStart = html.lastIndexOf('<', ax);
    var tagEnd = html.indexOf('>', ax);
    if (tagStart !== -1 && tagEnd !== -1) {
      var blockTag = html.substring(tagStart, tagEnd + 1);
      var bId = attrValue(blockTag, 'data-id');
      var bNo = attrValue(blockTag, 'data-no');
      if (bId && bNo) {
        var inner = decodeAjaxData(bId, bNo);
        if (inner) {
          var ifi = inner.indexOf('<iframe');
          while (ifi !== -1) {
            var ife = inner.indexOf('>', ifi);
            if (ife === -1) break;
            var isrc = decodeEntities(attrValue(inner.substring(ifi, ife + 1), 'src') || '');
            if (isHttpUrl(isrc) && !isYoutubeUrl(isrc)) {
              pushSource('Ajax', 'ajax', 'tek', 1, isrc);
            }
            ifi = inner.indexOf('<iframe', ife);
          }
          scanQuotedUrls(inner, function (val) {
            var u2 = val.split(BS + '/').join('/');
            if (endsWithAny(u2, ['.m3u8', '.mpd', '.mp4'])) {
              pushSource('Ajax', 'ajax', 'tek', 1, u2);
            }
          });
        }
      }
    }
    ax = html.indexOf('ajax-data', tagEnd);
  }
  // Sayfadaki gomulu iframe'ler (src / data-src)
  var pf = html.indexOf('<iframe');
  while (pf !== -1) {
    var pfEnd = html.indexOf('>', pf);
    if (pfEnd === -1) break;
    var pfTag = html.substring(pf, pfEnd + 1);
    var pvSrc = decodeEntities(attrValue(pfTag, 'src') || attrValue(pfTag, 'data-src') || '').trim();
    if (pvSrc && isHttpUrl(pvSrc) && !isYoutubeUrl(pvSrc)) {
      pushSource('Iframe', 'iframe', 'tek', 1, pvSrc);
    }
    pf = html.indexOf('<iframe', pfEnd);
  }
  return sources;
}

// ==========================================================================================
// 9) RAPIDVID / AV COZUCULERI
// ==========================================================================================

function shiftChars(text, key, sign) {
  var k = String(key || 'K9L');
  var out = '';
  for (var i = 0; i < text.length; i++) {
    var off = (k.charCodeAt(i % 3) % 5) + 1;
    out += String.fromCharCode((text.charCodeAt(i) + sign * off) & 255);
  }
  return out;
}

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
 * RapidVid "av()" sifrelemesi: ters -> base64 -> "K9L" kaydirma -> base64.
 * Sonuc dogrudan URL ya da JSON payload (window._p8) olabilir.
 */
function decodeAvBlob(blob, key) {
  var raw = String(blob || '').trim();
  if (raw.length > 1 && (raw.charAt(0) === DQ || raw.charAt(0) === APOS) && raw.charAt(raw.length - 1) === raw.charAt(0)) {
    raw = raw.substring(1, raw.length - 1).trim();
  }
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
      if (dec && (isHttpUrl(dec) || dec.charAt(0) === '{' || dec.charAt(0) === '[')) { found = dec; break; }
      if (isHttpUrl(shifted) || shifted.charAt(0) === '{' || shifted.charAt(0) === '[') { found = shifted; break; }
    }
  }
  return found;
}

function isSubtitleUrl(url) {
  return endsWithAny(url, ['.vtt', '.srt', '.ttml', '.ass', '.ssa', '.sub']);
}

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
    if (typeof u === 'string' && isHttpUrl(u) && out.streams.indexOf(u) === -1) {
      out.streams.push(u);
    }
  }
  var ct = (j.ct && typeof j.ct.length === 'number') ? j.ct : [];
  for (var c = 0; c < ct.length; c++) {
    var tr = ct[c];
    if (!tr) continue;
    var f = String(tr.file || '').split(BS + '/').join('/');
    if (isHttpUrl(f)) out.subtitles.push({ url: f, label: tr.label || 'Türkçe' });
  }
  return out;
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
    out.sources.push({ file: f, label: s.label || s.name || '', type: s.type || '', lang: s.language || s.lang || '' });
  }
  var tracks = list(js.tracks);
  for (i = 0; i < tracks.length; i++) {
    var t = tracks[i];
    if (!t) continue;
    var f2 = t.file || t.url || t.src || '';
    out.tracks.push({ file: f2, label: t.label || t.name || '', lang: t.language || t.lang || '' });
  }
  return out;
}

/**
 * Tek bir "file" degerini m3u8 adresine cevirir.
 * Bicimler: duz URL, hex kacisli, duz hex, av() sifreli, packed.
 */
function resolveStreamValue(value, page) {
  var raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  // av('...') sarmalayicisini soy
  if (raw.substring(0, 3) === 'av(' && raw.charAt(raw.length - 1) === ')') {
    var inner = raw.substring(3, raw.length - 1).trim();
    if ((inner.charAt(0) === DQ || inner.charAt(0) === APOS) && inner.charAt(inner.length - 1) === inner.charAt(0)) {
      raw = inner.substring(1, inner.length - 1);
    }
  }
  var head = raw.toLowerCase();
  if (head.indexOf('function(') === 0 || head.indexOf('function (') === 0 ||
    (head.indexOf('eval(') === 0 && head.indexOf('function') !== -1)) {
    var un = unpackPacked(raw);
    if (un) raw = un;
  }
  var cands = [raw, decodeHexish(raw)];
  for (var i = 0; i < cands.length; i++) {
    var s = stripTrailingBS(stripLeadingBS(String(cands[i] || '').split(BS + '/').join('/')));
    if (isHttpUrl(s)) return s;
  }
  var blob = decodeAvBlob(raw);
  // JSON payload (window._p8) stream olarak donmemeli; yalnizca URL kabul edilir
  if (blob && isHttpUrl(blob)) return blob;
  return null;
}

/** JSON benzeri metinden "alan": deger okur. */
function extractJsonField(raw, name) {
  var needle = DQ + name + DQ;
  var i = String(raw || '').indexOf(needle);
  if (i === -1) return null;
  var j = i + needle.length;
  while (j < raw.length && isWs(raw.charAt(j))) j++;
  if (raw.charAt(j) !== ':') return null;
  j++;
  while (j < raw.length && isWs(raw.charAt(j))) j++;
  var q = raw.charAt(j);
  if (q === DQ || q === APOS) {
    var k = raw.indexOf(q, j + 1);
    if (k === -1) return null;
    return raw.substring(j + 1, k);
  }
  var end = j;
  while (end < raw.length && raw.charAt(end) !== ',' && raw.charAt(end) !== '}') end++;
  return raw.substring(j, end).trim();
}

/** Oynatici sayfasindan m3u8 + altyazilari cikarir (_p8 / av / jwSetup / packed dahil). */
function extractStreamFromPlayer(page) {
  var result = { stream: null, subtitles: [], raw: null, alternates: [] };
  var scan = function (text) {
    if (!text) return;
    var m;
    // 1) "file" degerleri (stream ve captions/label ciftleri)
    scanFileValues(text, function (val, pos, after) {
      if (!result.stream) {
        var decoded = resolveStreamValue(val, page);
        if (decoded && !isSubtitleUrl(decoded)) {
          result.stream = decoded;
          result.raw = val;
        }
      }
      // altyazilar: 'captions' baglamindaki ve "label":"...","file":"..." ciftleri
      var before = text.substring(Math.max(0, pos - 80), pos);
      var label = null;
      if (before.indexOf('captions') !== -1 || before.indexOf(DQ + 'label' + DQ) !== -1) {
        var afterSeg = text.substring(after, after + 300);
        if (afterSeg.indexOf(DQ + 'label' + DQ) !== -1) {
          var li = afterSeg.indexOf(DQ + 'label' + DQ);
          label = extractQuotedAfter(afterSeg.substring(li), ':');
        } else if (before.indexOf(DQ + 'label' + DQ) !== -1) {
          var lb = before.lastIndexOf(DQ + 'label' + DQ);
          label = extractQuotedAfter(before.substring(lb), ':');
        }
        var u2 = val.split(BS + '/').join('/');
        if (isHttpUrl(u2) && u2 !== result.stream) {
          var exists = false;
          for (var s = 0; s < result.subtitles.length; s++) {
            if (result.subtitles[s].url === u2) { exists = true; break; }
          }
          if (!exists) result.subtitles.push({ url: u2, label: label || 'Altyazi' });
        }
      }
    });
    if (!result.stream) {
      scanQuotedUrls(text, function (val) {
        if (result.stream) return;
        var u2 = stripTrailingBS(val.split(BS + '/').join('/'));
        if (endsWithAny(u2, ['.m3u8'])) result.stream = u2;
      });
    }
  };
  scan(page);
  // RapidVid yeni bicimi: window._p8 = '<av-token>' -> URL ya da JSON payload (v1.2.0)
  if (!result.stream) {
    var pi8 = page.indexOf('window._p8');
    if (pi8 !== -1) {
      var segEnd = page.indexOf(';', pi8);
      var seg = page.substring(pi8, segEnd === -1 ? pi8 + 500 : segEnd);
      var tok = extractQuotedAfter(seg, '=') || attrValue(seg, '_p8');
      var p8json = tok ? decodeAvBlob(tok, 'K9L') : null;
      if (p8json && isHttpUrl(p8json)) {
        result.stream = p8json;
        result.raw = 'window._p8';
      } else if (p8json) {
        var p8 = parseRapidVidPayload(p8json);
        if (p8.streams.length) {
          result.stream = p8.streams[0];
          result.raw = 'window._p8';
          result.alternates = p8.streams.slice(1);
        }
        for (var pj = 0; pj < p8.subtitles.length; pj++) {
          var ps = p8.subtitles[pj];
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
  if (!result.stream) {
    var ai = page.indexOf('av(');
    while (ai !== -1 && !result.stream) {
      var segClose = page.indexOf(')', ai);
      if (segClose === -1 || segClose - ai > 600) break;
      var tok2 = extractQuotedAfter(page.substring(ai, segClose + 1), '(');
      if (tok2 && tok2.length >= 8) {
        var avUrl = resolveStreamValue(tok2, page);
        if (avUrl) {
          result.stream = avUrl;
          result.raw = 'av(' + tok2.slice(0, 24) + '...)';
        }
      }
      ai = page.indexOf('av(', ai + 3);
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
    var tExists = false;
    for (var tq = 0; tq < result.subtitles.length; tq++) {
      if (result.subtitles[tq].url === tu) { tExists = true; break; }
    }
    if (!tExists) result.subtitles.push({ url: tu, label: js.tracks[ji].label || js.tracks[ji].lang || 'sub' });
  }
  return result;
}

// ==========================================================================================
// 10) EMBED COZUCULER
// ==========================================================================================

var RAPIDVID_PREFIXES = ['vx', 'vod', 'pt', 'fl', 'fastly'];

/** Yanit JSON'undan jeton (x/token/gate/key) alanini cikarir. */
function extractTokenText(body) {
  var t = String(body || '').trim();
  if (t.charAt(0) !== '{') return null;
  var j = null;
  try { j = JSON.parse(t); } catch (e) { return null; }
  if (!j || typeof j !== 'object') return null;
  var keys = ['x', 'token', 'gate', 'key'];
  for (var i = 0; i < keys.length; i++) {
    var v = j[keys[i]];
    if (typeof v === 'string' && v && v !== '1' && v.toLowerCase().indexOf('error') === -1) return v;
  }
  return null;
}

/** Embed sayfasini ceker; {status, body} doner. */
function embedGet(embedUrl, referer) {
  return siteGet(embedUrl, { referer: referer || BASE_URL + '/' }).then(function (r) {
    return { status: r.status, body: String(r.body || '') };
  });
}

/** RapidVid: jeton alir ve embed sayfasindan m3u8 cozer. */
function resolveRapidVid(embedUrl, cfg, referer) {
  var out = { provider: 'RapidVid', embed: embedUrl, stream: null, subtitles: [], token: null, errors: [], blocked: false, alternates: [] };
  var tokenParam = (cfg && cfg.p) || 'q7x';
  var deadline = Date.now() + 60000;

  var candidates = [embedUrl];
  var origin = originOf(embedUrl);
  if (origin) {
    var path = embedUrl.substring(origin.length);
    while (path.length > 0 && path.charAt(0) === '/') path = path.substring(1);
    var segs = path.split('/');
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
  // Ayni video kimligi diger RapidVid hostlarinda da durabilir (v1.2.0)
  if (embedUrl.toLowerCase().indexOf('rapidvid.org') !== -1) {
    var altHosts = ['rapidvid.net', 'rapidvid.to'];
    for (var h = 0; h < altHosts.length; h++) {
      var altUrl = embedUrl.split('rapidvid.org').join(altHosts[h]);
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
      var pageLower = page.substring(0, 600).toLowerCase();
      var blocked = r.status !== 200 ||
        pageLower.indexOf('404 not found') !== -1 ||
        pageLower.indexOf('just a moment') !== -1 ||
        pageLower.indexOf('cf_chl') !== -1 ||
        pageLower.indexOf('challenge-platform') !== -1;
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
      var pf = page.indexOf('<iframe');
      while (pf !== -1 && inners.length < 4) {
        var pfEnd = page.indexOf('>', pf);
        if (pfEnd === -1) break;
        var src = attrValue(page.substring(pf, pfEnd + 1), 'src');
        if (src && isHttpUrl(src)) inners.push(src);
        pf = page.indexOf('<iframe', pfEnd);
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

  // 1) JETONSUZ dene; 2) resmi jeton (5 strateji); 3) yerel jeton
  return tryCandidate(0, null).then(function (hit) {
    if (hit) return out;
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

/** TurboImgz: sayfadaki file: "..." degeri dogrudan m3u8 adresidir. */
function resolveTurboImgz(embedUrl, referer) {
  var out = { provider: 'TurboImgz', embed: embedUrl, stream: null, subtitles: [], errors: [] };
  return embedGet(embedUrl, referer).then(function (p) {
    if (p.status !== 200) { out.errors.push('embed ' + p.status + ': ' + embedUrl); return out; }
    var fi = p.body.indexOf('file:');
    if (fi === -1) { out.errors.push('file alani bulunamadi'); return out; }
    var raw = extractQuotedAfter(p.body.substring(fi, fi + 600), ':');
    if (!raw) { out.errors.push('file degeri okunamadi'); return out; }
    var url = raw.split(BS + '/').join('/');
    if (!isHttpUrl(url)) { out.errors.push('file URL degil'); return out; }
    out.stream = url;
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
  });
}

/** JSON benzeri metinden "alan": deger okur (uid/md5/id icin). */
function extractJsonField(raw, name) {
  var needle = DQ + name + DQ;
  var i = String(raw || '').indexOf(needle);
  if (i === -1) return null;
  var j = i + needle.length;
  while (j < raw.length && isWs(raw.charAt(j))) j++;
  if (raw.charAt(j) !== ':') return null;
  j++;
  while (j < raw.length && isWs(raw.charAt(j))) j++;
  var q = raw.charAt(j);
  if (q === DQ || q === APOS) {
    var k = raw.indexOf(q, j + 1);
    if (k === -1) return null;
    return raw.substring(j + 1, k);
  }
  var end = j;
  while (end < raw.length && raw.charAt(end) !== ',' && raw.charAt(end) !== '}') end++;
  return raw.substring(j, end).trim();
}

/** TRPlayer: var video = {uid,md5,id} -> <origin>/m3u8/<uid>/<md5>/master.txt */
function resolveTurkeyPlayer(embedUrl, referer) {
  var out = { provider: 'TRPlayer', embed: embedUrl, stream: null, subtitles: [], errors: [] };
  return embedGet(embedUrl, referer).then(function (p) {
    if (p.status !== 200) { out.errors.push('embed ' + p.status + ': ' + embedUrl); return out; }
    var body = p.body;
    var vi = body.indexOf('var video');
    if (vi === -1) {
      var vIdx = body.indexOf('var');
      while (vIdx !== -1) {
        var k2 = vIdx + 3;
        while (k2 < body.length && isWs(body.charAt(k2))) k2++;
        if (body.substring(k2, k2 + 5) === 'video') { vi = vIdx; break; }
        vIdx = body.indexOf('var', vIdx + 1);
      }
    }
    if (vi === -1) { out.errors.push('var video bulunamadi'); return out; }
    var brace = body.indexOf('{', vi);
    if (brace === -1) { out.errors.push('var video bulunamadi'); return out; }
    var braceEnd = matchBracket(body, brace, '{', '}');
    if (braceEnd === -1) { out.errors.push('var video bulunamadi'); return out; }
    var raw = body.substring(brace, braceEnd + 1);
    var uid = extractJsonField(raw, 'uid');
    var md5v = extractJsonField(raw, 'md5');
    var id = extractJsonField(raw, 'id');
    if (!uid || !md5v || !id) { out.errors.push('uid/md5/id eksik'); return out; }
    var org = originOf(embedUrl);
    out.stream = org + '/m3u8/' + uid + '/' + md5v + '/master.txt?s=1&id=' + id + '&cache=1';
    out.streamReferer = org + '/';
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
  });
}

/** VidMoxy bicimi: hex karakter ciftlerinden metin uretir. */
function vidmoxyHexToString(value) {
  var cleaned = String(value || '').split(BS + 'x').join('').split(BS).join('').split(' ').join('');
  var out = '';
  for (var i = 0; i + 1 < cleaned.length; i += 2) {
    var code = parseInt(cleaned.substring(i, i + 2), 16);
    if (!Number.isFinite(code)) break;
    out += String.fromCharCode(code);
  }
  return out;
}

/** VidMoxy: dogrudan "file" (hex sifreli) ya da Dean Edwards packer (cift katman). */
function resolveVidMoxy(embedUrl, referer) {
  var out = { provider: 'VidMoxy', embed: embedUrl, stream: null, subtitles: [], errors: [] };
  return embedGet(embedUrl, referer).then(function (p) {
    if (p.status !== 200) { out.errors.push('embed ' + p.status + ': ' + embedUrl); return out; }
    var page = p.body;
    var m3u8 = null;
    scanFileValues(page, function (val) {
      if (m3u8) return;
      if (val.indexOf(BS + 'x') !== -1) {
        var dec = vidmoxyHexToString(val);
        if (isHttpUrl(dec)) m3u8 = dec;
      } else if (isHttpUrl(stripTrailingBS(val.split(BS + '/').join('/')))) {
        m3u8 = stripTrailingBS(val.split(BS + '/').join('/'));
      }
    });
    if (!m3u8) {
      var ei = page.indexOf('eval(function');
      if (ei !== -1) {
        var stop = page.indexOf('var played', ei);
        var seg = page.substring(ei, stop === -1 ? ei + 20000 : stop);
        var un = unpackPacked(seg) || '';
        var twice = un ? (unpackPacked(un) || un) : '';
        scanFileValues(twice, function (val) {
          if (m3u8) return;
          var dec = vidmoxyHexToString(val);
          if (isHttpUrl(dec)) m3u8 = dec;
        });
      }
    }
    if (!m3u8 || !isHttpUrl(m3u8)) { out.errors.push('m3u8 bulunamadi'); return out; }
    out.stream = m3u8;
    var org = originOf(embedUrl);
    out.streamReferer = org + '/';
    var js = parseJwSetup(page);
    for (var i = 0; i < js.tracks.length; i++) {
      var tu = js.tracks[i].file;
      if (tu && isHttpUrl(tu)) {
        out.subtitles.push({ url: tu, label: js.tracks[i].label || js.tracks[i].lang || 'Türkçe' });
      }
    }
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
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
      scanQuotedUrls(page, function (val) {
        if (out.stream) return;
        var u2 = stripTrailingBS(val.split(BS + '/').join('/'));
        if (endsWithAny(u2, ['.m3u8', '.mpd', '.mp4'])) out.stream = u2;
      });
    }
    if (!out.stream) out.errors.push('m3u8 bulunamadi');
    return out;
  }).catch(function (e) {
    out.errors.push((e && e.message ? e.message : e));
    return out;
  });
}

/** Site yedegi: /player/client.php -> {items:[{id,no}]} -> ajax-data cozumu (v1.2.0). */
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
      var ifi = inner.indexOf('<iframe');
      while (ifi !== -1) {
        var ife = inner.indexOf('>', ifi);
        if (ife === -1) break;
        var src2 = decodeEntities(attrValue(inner.substring(ifi, ife + 1), 'src') || '');
        if (isHttpUrl(src2) && !isYoutubeUrl(src2)) {
          sources.push({ provider: 'Fallback', providerId: 'fallback', kind: 'tek', part: 1,
            embed: src2, resolved: false, stream: null, subtitles: [], errors: [] });
        }
        ifi = inner.indexOf('<iframe', ife);
      }
      scanQuotedUrls(inner, function (val) {
        var u2 = val.split(BS + '/').join('/');
        if (endsWithAny(u2, ['.m3u8', '.mpd', '.mp4'])) {
          sources.push({ provider: 'Fallback', providerId: 'fallback', kind: 'tek', part: 1,
            embed: u2, resolved: false, stream: null, subtitles: [], errors: [] });
        }
      });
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

// ==========================================================================================
// 11) MASTER PLAYLIST
// ==========================================================================================

function parseAttributeList(str) {
  var out = {};
  var i = 0;
  while (i < str.length) {
    var eq = str.indexOf('=', i);
    if (eq === -1) break;
    var key = str.substring(i, eq).trim();
    var j = eq + 1;
    var val = '';
    if (str.charAt(j) === DQ) {
      var close = str.indexOf(DQ, j + 1);
      if (close === -1) break;
      val = str.substring(j + 1, close);
      i = close + 2;
    } else {
      var comma = str.indexOf(',', j);
      if (comma === -1) comma = str.length;
      val = str.substring(j, comma);
      i = comma + 1;
    }
    out[key] = val;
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
    if ((v.codecs || '').toLowerCase().indexOf('avc1') !== -1) s += 100000;
    if ((v.codecs || '').toLowerCase().indexOf('av01') !== -1) s -= 1000;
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
// 12) SITE KARTI ESLESTIRME (TMDB/IMDB id -> film sayfasi)
// ==========================================================================================

function tryCandidates(candidates, meta, logPrefix) {
  var idx = 0;
  function next() {
    if (idx >= candidates.length) return Promise.resolve(null);
    var c = candidates[idx++];
    return getPage(c.url, {}).then(function (html) {
      var d = parseDetail(html, c.url);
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
// 13) NUVIO CIKTI + getStreams ANA GIRISI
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
  var embedLower = src.embed.toLowerCase();
  var task;
  if (embedLower.indexOf('rapidvid') !== -1) task = resolveRapidVid(src.embed, cfg, referer);
  else if (embedLower.indexOf('turbo.imgz.me') !== -1 || embedLower.indexOf('/play/') !== -1) task = resolveTurboImgz(src.embed, referer);
  else if (embedLower.indexOf('trplayer') !== -1 || embedLower.indexOf('turkeyplayer') !== -1 || embedLower.indexOf('trstx') !== -1) task = resolveTurkeyPlayer(src.embed, referer);
  else if (embedLower.indexOf('vidmoxy') !== -1) task = resolveVidMoxy(src.embed, referer);
  else if (endsWithAny(src.embed, ['.m3u8', '.mpd', '.mp4'])) {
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
    if (endsWithAny(src.stream, ['.m3u8'])) {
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
    else if (endsWithAny(src.stream, ['.mp4'])) quality = 'MP4';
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
    filmSlugFromUrl: filmSlugFromUrl,
    parsePlayerConfig: parsePlayerConfig,
    parseScxRaw: parseScxRaw,
    parseEmbeddedSources: parseEmbeddedSources,
    extractStreamFromPlayer: extractStreamFromPlayer,
    unpackPacked: unpackPacked,
    replaceWord: replaceWord,
    resolveStreamValue: resolveStreamValue,
    decodeAvBlob: decodeAvBlob,
    parseJwSetup: parseJwSetup,
    extractJsonAfter: extractJsonAfter,
    decodeHexish: decodeHexish,
    decodeAjaxData: decodeAjaxData,
    parseRapidVidPayload: parseRapidVidPayload,
    extractTokenText: extractTokenText,
    translateProxyUrl: translateProxyUrl,
    isSiteHostUrl: isSiteHostUrl,
    resolveRapidVid: resolveRapidVid,
    resolveTurboImgz: resolveTurboImgz,
    resolveTurkeyPlayer: resolveTurkeyPlayer,
    resolveVidMoxy: resolveVidMoxy,
    resolveFallbackStreams: resolveFallbackStreams,
    searchSite: searchSite,
    parseFilmList: parseFilmList,
    parseDetail: parseDetail,
    rankCandidates: rankCandidates,
    resolveMeta: resolveMeta,
    parseMasterPlaylist: parseMasterPlaylist,
    pickBestVariant: pickBestVariant,
  },
};

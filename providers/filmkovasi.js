// ==========================================================================================
// filmkovasi Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Nuvio ortak motoru (engine/nuvio-engine.js) ile engine/sites/filmkovasi.config.js
// birlestirilerek uretilmistir (node engine/build.js filmkovasi). Elle DUZENLEMEYIN;
// degisikligi config dosyasinda veya motorda yapip yeniden uretin.
// NUVIO SOZLESMESI: module.exports = { getStreams }
// ==========================================================================================

var SITE_CONFIG = {
  id: 'filmkovasi',
  name: 'Filmkovasi',
  streamPrefix: 'Filmkovasi',
  baseUrl: 'https://filmkovasi.co',
  supportedTypes: ['movie'],
  contentLanguage: ['tr'],
  formats: ['m3u8', 'mp4'],

  search: {
    type: 'wp',
    path: '/?s=',
    // arama sonuc linkleri: https://filmkovasi.co/<slug>-izle[-N]/ (sonrasinda ?utm... olabilir;
    // kapanis tirnagi beklenmez, sorgu parametreli baglantilar da yakalanir)
    linkRe: 'href="(https:\\/\\/filmkovasi\\.co\\/[a-z0-9-]+-izle(?:-\\d+)?\\/)',
    maxCandidates: 4,
  },

  detail: {
    titleRe: '<title>([^<]+)</title>',
    // "A\u015fk Tuza\u011f\u0131 (2025) \u0130zle" -> ad+yil; motor (YYYY) ve | kesmelerini yapiyor
    stripSuffixes: ['\u0130zle', 'izle'],
  },

  embeds: {
    b64json: true,
    iframe: true,
    directMedia: true,
  },

  resolvers: ['okru', 'xpass', 'vidsrc'],
};

// ==========================================================================================
// Nuvio Ortak Scraper Motoru (Nuvio Common Engine)
// ------------------------------------------------------------------------------------------
// Amac: bir video sitesinin siteye ozel kismi SADECE SITE_CONFIG ile tanimlanir; motor
// arama -> detay dogrulama -> embed cikarma -> kaynak cozme -> akis listesi akisini yonetir.
// BigBullApp tarzi "tek motor + site config" mimarisi. engine/build.js bu dosyayi config ile
// birlestirip providers/<id>.js tek dosya uretir (Nuvio tek dosya yukler).
//
// MOTOR YETENEKLERI
//   - HTTP katmani: 250ms kisitlama; ag/5xx hatasinda 2 yeniden deneme (800/1600ms);
//     429'da uzun geri cekilmeli 3 deneme (2500/5000/9000ms); 403'te tek deneme (1200ms).
//     Tarayici UA + Accept + Accept-Language basliklari (bos UA 403 hatalarini onler).
//   - Isim/yil: TMDB (tr-TR) -> Cinemeta yedegi. Turkce harf normallestirme + dice
//     benzerligi + yil kapisi (fark > 1 elenir, yil eksikse benzerlik yeter).
//   - Arama: WordPress tipi /?s= sayfasi (link desenli) veya JSON API (config secer).
//   - Embed cikarma: base64 JSON dizisi (atob), iframe src/data-src/data-litespeed-src,
//     dogrudan m3u8/mp4 regex. Config ek desen ekleyebilir.
//   - Kaynak cozuculer: OK.ru (odnoklassniki), XPASS (play.xpass.top; sayfada AES-256-GCM ile
//     sifrelenmis 24 yedek HLS kaynagi - motor icinde SAF ES5 SHA-256 + AES-256-GCM uygulanir,
//     her yedek master.m3u8 fetch ile dogrulanir), vidsrc tarzi /embed/{movie|tv}/<tmdb> embed
//    'leri ayni XPASS zincirine yonlendirilir, dogrudan HLS/MP4. Config ekstra cozucu
//     ekleyebilir (resolveExtra hook).
//
// ES5/HERMES: async/await, ok fonksiyonlari, sablon dizeleri, Map/Set, Buffer, URL, for..of
// YOKTUR. Kod ve dize icerikleri ASCII'dir (Turkce karakterler \uXXXX kacislariyledir).
// ==========================================================================================

var NuvioEngine = (function () {

  // --- SITE_CONFIG kontrolleri ------------------------------------------------------------
  var CFG = typeof SITE_CONFIG !== 'undefined' ? SITE_CONFIG : null;
  if (!CFG || !CFG.id || !CFG.baseUrl) {
    throw new Error('NuvioEngine: SITE_CONFIG eksik (id/baseUrl zorunlu)');
  }
  var BASE_URL = String(CFG.baseUrl).replace(/\/+$/, '');
  var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
  var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
  var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';
  var MAX_EMBEDS = 6;

  // --- yardimcilar -------------------------------------------------------------------------

  function decodeEntities(s) {
    var out = String(s || '');
    var pairs = [
      ['&nbsp;', ' '], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'],
      ['&quot;', '"'], ['&#39;', "'"], ['&#039;', "'"], ['&#8217;', "'"],
      ['&rsquo;', "'"], ['&ndash;', '-'], ['&mdash;', '-'],
    ];
    for (var i = 0; i < pairs.length; i++) {
      while (out.indexOf(pairs[i][0]) !== -1) out = out.split(pairs[i][0]).join(pairs[i][1]);
    }
    out = out.replace(new RegExp('&#([0-9]+);', 'g'), function (m, d) { return String.fromCharCode(parseInt(d, 10)); });
    out = out.replace(new RegExp('&#x([0-9A-Fa-f]+);', 'gi'), function (m, h) { return String.fromCharCode(parseInt(h, 16)); });
    return out;
  }

  function stripTags(html) {
    var t = String(html || '');
    t = t.replace(new RegExp('<script[^]*?</script>', 'gi'), ' ');
    t = t.replace(new RegExp('<style[^]*?</style>', 'gi'), ' ');
    t = t.replace(new RegExp('<[^>]+>', 'g'), ' ');
    return decodeEntities(t.replace(/\s+/g, ' ')).trim();
  }

  // --- saf base64 cozucu (Buffer/atob yok) -------------------------------------------------
  var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function b64ToString(str) {
    var s = String(str || '').replace(/[^A-Za-z0-9+/=]/g, '');
    var out = '', buf = 0, bits = 0;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '=') break;
      var v = B64_ALPHABET.indexOf(ch);
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out += String.fromCharCode((buf >> bits) & 0xFF);
      }
    }
    // latin1 baytlari UTF-8 olarak yorumla (base64 icerigi UTF-8 metindir)
    var bytes = [];
    for (var j = 0; j < out.length; j++) bytes.push(out.charCodeAt(j) & 0xFF);
    return utf8Decode(bytes);
  }

  function utf8Decode(bytes) {
    var out = '', i = 0;
    while (i < bytes.length) {
      var b = bytes[i];
      if (b < 0x80) { out += String.fromCharCode(b); i += 1; }
      else if (b < 0xE0) { out += String.fromCharCode(((b & 0x1F) << 6) | ((bytes[i + 1] || 0) & 0x3F)); i += 2; }
      else if (b < 0xF0) {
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

  // --- ASCII / bayt yardimcilari ------------------------------------------------------------

  function asciiBytes(s) {
    var out = [];
    for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 0xFF);
    return out;
  }

  // URL-safe base64 (base64url) -> bayt dizisi. '-','_' karakterleri standart alfabeye cevrilir.
  function b64ToBytes(str) {
    var s = String(str || '').replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/=]/g, '');
    var out = [], buf = 0, bits = 0;
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '=') break;
      var v = B64_ALPHABET.indexOf(ch);
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) { bits -= 8; out.push((buf >> bits) & 0xFF); }
    }
    return out;
  }

  // --- SHA-256 (saf ES5, NIST FIPS 180-4) ---------------------------------------------------
  // Hermes'te crypto modulu yoktur; anahtar turetimi icin burada gomulu uygulanir.

  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  function sha256Ror(x, n) { return ((x >>> n) | (x << (32 - n))) | 0; }

  function sha256Bytes(msgBytes) {
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var data = [];
    for (var b0 = 0; b0 < msgBytes.length; b0++) data.push(msgBytes[b0] & 255);
    var l = data.length;
    data.push(0x80);
    while (data.length % 64 !== 56) data.push(0);
    // 64-bit bit uzunlugu (payload kucuk, ust kelime pratikte 0)
    var hi = Math.floor(l / 536870912), lo = (l * 8) % 4294967296;
    data.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
    data.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    var w = new Array(64);
    for (var off = 0; off < data.length; off += 64) {
      var t;
      for (t = 0; t < 16; t++) {
        w[t] = ((data[off + 4 * t] << 24) | (data[off + 4 * t + 1] << 16) | (data[off + 4 * t + 2] << 8) | data[off + 4 * t + 3]) | 0;
      }
      var t2;
      for (t2 = 16; t2 < 64; t2++) {
        var x15 = w[t2 - 15], x2 = w[t2 - 2];
        var s0 = sha256Ror(x15, 7) ^ sha256Ror(x15, 18) ^ (x15 >>> 3);
        var s1 = sha256Ror(x2, 17) ^ sha256Ror(x2, 19) ^ (x2 >>> 10);
        w[t2] = (w[t2 - 16] + s0 + w[t2 - 7] + s1) | 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      var t3;
      for (t3 = 0; t3 < 64; t3++) {
        var S1 = sha256Ror(e, 6) ^ sha256Ror(e, 11) ^ sha256Ror(e, 25);
        var ch = (e & f) ^ (~e & g);
        var temp1 = (h + S1 + ch + SHA256_K[t3] + w[t3]) | 0;
        var S0 = sha256Ror(a, 2) ^ sha256Ror(a, 13) ^ sha256Ror(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + temp1) | 0;
        d = c; c = b; b = a; a = (temp1 + temp2) | 0;
      }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    var out = [];
    for (var i = 0; i < 8; i++) out.push((H[i] >>> 24) & 255, (H[i] >>> 16) & 255, (H[i] >>> 8) & 255, H[i] & 255);
    return out;
  }

  // --- AES-256 (saf ES5, yalnizca sifreleme yonu; GCM CTR cozumu icin yeterli) ---------------

  var AES_SBOX = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
  ];

  function aesXtime(x) {
    x = (x << 1) & 0x1FF;
    if (x & 0x100) x ^= 0x11B;
    return x & 255;
  }

  function aes256KeyExpansion(key) {
    var Nk = 8, Nr = 14, total = 4 * (Nr + 1);
    var w = new Array(total);
    var i;
    for (i = 0; i < Nk; i++) {
      w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) | 0;
    }
    var rcon = 1;
    for (i = Nk; i < total; i++) {
      var temp = w[i - 1];
      if (i % Nk === 0) {
        temp = ((temp << 8) | (temp >>> 24)) | 0; // RotWord
        temp = ((AES_SBOX[(temp >>> 24) & 255] << 24) | (AES_SBOX[(temp >>> 16) & 255] << 16) |
          (AES_SBOX[(temp >>> 8) & 255] << 8) | AES_SBOX[temp & 255]) | 0;
        temp = (temp ^ ((rcon << 24) & -0x1000000)) | 0; // rcon ilk bayta
        rcon = ((rcon << 1) ^ ((rcon & 0x80) ? 0x11B : 0)) & 255;
      } else if (i % Nk === 4) {
        temp = ((AES_SBOX[(temp >>> 24) & 255] << 24) | (AES_SBOX[(temp >>> 16) & 255] << 16) |
          (AES_SBOX[(temp >>> 8) & 255] << 8) | AES_SBOX[temp & 255]) | 0;
      }
      w[i] = (w[i - Nk] ^ temp) | 0;
    }
    return w;
  }

  function aesAddRoundKey(st, w, rnd) {
    for (var c = 0; c < 4; c++) {
      var k = w[rnd * 4 + c];
      st[4 * c] ^= (k >>> 24) & 255;
      st[4 * c + 1] ^= (k >>> 16) & 255;
      st[4 * c + 2] ^= (k >>> 8) & 255;
      st[4 * c + 3] ^= k & 255;
    }
  }

  function aesSubBytes(st) {
    for (var i = 0; i < 16; i++) st[i] = AES_SBOX[st[i]];
  }

  function aesShiftRows(st) {
    var t;
    // satir 1: 1 sola
    t = st[1]; st[1] = st[5]; st[5] = st[9]; st[9] = st[13]; st[13] = t;
    // satir 2: 2 sola
    t = st[2]; st[2] = st[10]; st[10] = t; t = st[6]; st[6] = st[14]; st[14] = t;
    // satir 3: 3 sola (= 1 saga)
    t = st[3]; st[3] = st[15]; st[15] = st[11]; st[11] = st[7]; st[7] = t;
  }

  function aesMixColumns(st) {
    for (var c = 0; c < 4; c++) {
      var i = 4 * c;
      var a = st[i], b = st[i + 1], d = st[i + 2], e = st[i + 3];
      var h = a ^ b ^ d ^ e;
      st[i] ^= h ^ aesXtime(a ^ b);
      st[i + 1] ^= h ^ aesXtime(b ^ d);
      st[i + 2] ^= h ^ aesXtime(d ^ e);
      st[i + 3] ^= h ^ aesXtime(e ^ a);
    }
  }

  function aes256EncryptBlock(w, block) {
    var st = [];
    for (var b = 0; b < 16; b++) st.push(block[b] & 255);
    aesAddRoundKey(st, w, 0);
    for (var r = 1; r < 14; r++) {
      aesSubBytes(st);
      aesShiftRows(st);
      aesMixColumns(st);
      aesAddRoundKey(st, w, r);
    }
    aesSubBytes(st);
    aesShiftRows(st);
    aesAddRoundKey(st, w, 14);
    return st;
  }

  // --- AES-256-GCM cozme (saf ES5) ------------------------------------------------------------
  // NIST SP 800-38D: 96-bit IV, CTR baslangici inc32(J0). Etiket (son 16 bayt) dogrulanmaz;
  // cozulen icerik JSON oldugu icin JSON.parse fiili dogrulama yapar.

  function aesGcmDecrypt(keyBytes, ivBytes, dataBytes) {
    var w = aes256KeyExpansion(keyBytes);
    var ctLen = dataBytes.length - 16; // 16 bayt etiket atilir
    if (ctLen <= 0) return [];
    var ctr = [];
    for (var b = 0; b < 12; b++) ctr.push(ivBytes[b] & 255);
    ctr = ctr.concat([0, 0, 0, 1]); // J0
    var out = [];
    var pos = 0;
    while (pos < ctLen) {
      // inc32
      for (var k = 15; k >= 12; k--) {
        ctr[k] = (ctr[k] + 1) & 255;
        if (ctr[k] !== 0) break;
      }
      var ks = aes256EncryptBlock(w, ctr);
      for (var j = 0; j < 16 && pos + j < ctLen; j++) {
        out.push(dataBytes[pos + j] ^ ks[j]);
      }
      pos += 16;
    }
    return out;
  }

  // --- metin eslestirme --------------------------------------------------------------------
  // Turkce harf esleme tablosu: kod ASCII kalmali, kacisler \uXXXX.
  //  \u0131=i  \u0130=I(i)  \u015F=s  \u011F=g  \u00E7=c  \u00F6=o  \u00FC=u
  function norm(s) {
    var t = String(s || '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/[\u0131\u0130I]/g, 'i')
      .replace(/[\u015F\u015E]/g, 's')
      .replace(/[\u011F\u011E]/g, 'g')
      .replace(/[\u00E7\u00C7]/g, 'c')
      .replace(/[\u00F6\u00D6]/g, 'o')
      .replace(/[\u00FC\u00DC]/g, 'u')
      .toLowerCase()
      .replace(/\b(?:izle|film|full|hd|online|turkce|dublaj|altyazili)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .replace(/\s+/g, ' ');
    return t.replace(/^(?:the|a|an)\s+/, '');
  }

  function normKey(s) {
    return norm(s).replace(/[^a-z0-9]/g, '');
  }

  function diceSimilarity(a, b) {
    var s1 = norm(a), s2 = norm(b);
    if (s1 === s2) return 100;
    if (s1.length < 2 || s2.length < 2) return 0;
    var bigrams = {}, count1 = 0, hits = 0;
    for (var i = 0; i < s1.length - 1; i++) {
      var g = s1.substring(i, i + 2);
      bigrams[g] = (bigrams[g] || 0) + 1;
      count1++;
    }
    var count2 = 0;
    for (var j = 0; j < s2.length - 1; j++) {
      count2++;
      var g2 = s2.substring(j, j + 2);
      if (bigrams[g2]) { hits++; bigrams[g2]--; }
    }
    return Math.round((2 * hits / (count1 + count2)) * 100);
  }

  // son N harfe gore es (uzun adlarda kismi eslesmeyi yakalar)
  function tailOk(candidate, want) {
    var c = normKey(candidate), w = normKey(want);
    if (!c || !w) return false;
    if (c === w) return true;
    var n = Math.min(10, w.length);
    return c.length >= Math.max(4, w.length - 4) && c.substring(c.length - n) === w.substring(w.length - n);
  }

  // --- HTTP katmani ------------------------------------------------------------------------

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
      'Referer': referer || BASE_URL + '/',
    };
  }

  /**
   * Tum site/embed istekleri buradan gecer.
   * Yeniden deneme politikasi: ag hatasi -> 2 deneme (800,1600ms); 5xx -> 2 deneme;
   * 429 -> 3 deneme (2500,5000,9000ms); 403 -> 1 deneme (1200ms).
   */
  function httpGet(url, options, attemptNo) {
    var opts = options || {};
    var n = attemptNo || 0;
    return throttle().then(function () {
      return fetch(url, {
        method: 'GET',
        headers: Object.assign(baseHeaders(opts.referer, opts.accept), opts.headers || {}),
      }).then(function (res) {
        return res.text().then(function (body) {
          return { status: res.status, body: body };
        });
      });
    }).then(function (r) {
      if (r.status === 429 && n < 3) {
        var backoffs = [2500, 5000, 9000];
        return sleep(backoffs[Math.min(n, 2)]).then(function () { return httpGet(url, opts, n + 1); });
      }
      if (r.status === 403 && n < 1) {
        return sleep(1200).then(function () { return httpGet(url, opts, n + 1); });
      }
      if (r.status >= 500 && n < 2) {
        return sleep(800 * (n + 1)).then(function () { return httpGet(url, opts, n + 1); });
      }
      return r;
    }).catch(function (err) {
      if (n < 2) return sleep(800 * (n + 1)).then(function () { return httpGet(url, opts, n + 1); });
      throw err;
    });
  }

  function fetchText(url, options) {
    return httpGet(url, options).then(function (r) {
      if (r.status !== 200) throw new Error('HTTP ' + r.status + ': ' + url);
      return r.body;
    });
  }

  // --- isim/yil cozumu (TMDB -> Cinemeta) ---------------------------------------------------

  function titleOf(tmdbId, mediaType) {
    var kind = mediaType === 'tv' ? 'tv' : 'movie';
    var raw = String(tmdbId || '').trim();
    var tmdbUrl = TMDB_BASE_URL + '/' + kind + '/' + encodeURIComponent(raw) +
      '?api_key=' + TMDB_API_KEY + '&language=tr-TR';
    return fetchText(tmdbUrl, { accept: 'application/json' }).then(function (body) {
      var j = JSON.parse(body);
      var name = String(j.title || j.name || '').trim();
      var date = String(j.release_date || j.first_air_date || '');
      return { name: name, year: date.substring(0, 4) };
    }).catch(function () {
      return fetchText(CINEMETA_URL + kind + '/' + encodeURIComponent(raw) + '.json', { accept: 'application/json' }).then(function (body2) {
        var j2 = JSON.parse(body2).meta || {};
        var name2 = String(j2.name || '').trim();
        var year2 = String(j2.releaseInfo || j2.year || '').substring(0, 4);
        return { name: name2, year: year2 };
      }).catch(function () {
        return { name: '', year: '' };
      });
    });
  }

  // --- aday eslestirme ----------------------------------------------------------------------

  function matchScore(candTitle, candYear, meta) {
    var want = norm(meta.name);
    if (!want) return 0;
    var t1 = norm(candTitle);
    var score = diceSimilarity(t1, want);
    if (t1 === want) score = 100;
    else if (tailOk(candTitle, want) && score < 80) score = Math.max(score, 80);
    // yil kapisi: iki tarafin yili da biliniyorsa fark > 1 ele
    if (candYear && meta.year) {
      var diff = Math.abs(parseInt(candYear, 10) - parseInt(meta.year, 10));
      if (!isNaN(diff) && diff > 1) return 0;
      if (diff === 0 && score < 100) score = Math.min(100, score + 5);
    }
    return score;
  }

  // --- arama (config yonetimli) -------------------------------------------------------------

  function searchCandidates(meta) {
    var sc = CFG.search || {};
    var query = meta.name;
    if (!query) return Promise.resolve([]);
    if (sc.type === 'wp' || !sc.type) {
      var url = BASE_URL + (sc.path || '/?s=') + encodeURIComponent(query);
      return fetchText(url).then(function (html) {
        var re = new RegExp(sc.linkRe || 'href="(' + BASE_URL.replace(/\./g, '\\.') + '[^"]+)"', 'g');
        var seen = {}, out = [], m;
        while ((m = re.exec(html)) !== null) {
          var href = m[1];
          if (href.indexOf('http') !== 0) href = BASE_URL + (href.charAt(0) === '/' ? '' : '/') + href;
          if (seen[href]) continue;
          seen[href] = 1;
          out.push(href);
        }
        var limit = sc.maxCandidates || 4;
        return out.slice(0, limit);
      }).catch(function () { return []; });
    }
    // JSON API tipi: {type:'json', path:'/api/search?q=', listPath:'results', fields:{...}}
    var apiUrl = BASE_URL + (sc.path || '/api/search?q=') + encodeURIComponent(query);
    return fetchText(apiUrl, { accept: 'application/json' }).then(function (body) {
      var j = JSON.parse(body);
      var list = sc.listPath ? j[sc.listPath] : (j.results || j.data || []);
      var fields = sc.fields || { url: 'url', title: 'title', year: 'year' };
      var out = [];
      for (var i = 0; i < (list || []).length && out.length < (sc.maxCandidates || 4); i++) {
        var row = list[i];
        if (!row) continue;
        var u = String(row[fields.url] || '');
        if (!u) continue;
        if (u.indexOf('http') !== 0) u = BASE_URL + (u.charAt(0) === '/' ? '' : '/') + u;
        out.push({ url: u, title: String(row[fields.title] || ''), year: String(row[fields.year] || '') });
      }
      return out;
    }).catch(function () { return []; });
  }

  // --- detay sayfasi dogrulama ---------------------------------------------------------------

  function parseDetailTitle(html) {
    var dc = CFG.detail || {};
    var m = null;
    if (dc.titleRe) m = new RegExp(dc.titleRe, 'i').exec(html);
    if (!m) m = new RegExp('<title>([^<]+)</title>', 'i').exec(html);
    if (!m) return null;
    var raw = decodeEntities(m[1]).trim();
    // "Ad (2025) Izle | Site" -> {name:'Ad', year:'2025'}
    var year = '';
    var ym = /\((\d{4})\)/.exec(raw);
    if (ym) year = ym[1];
    var name = raw;
    var cut = year ? name.indexOf('(' + year + ')') : -1;
    if (cut > 0) name = name.substring(0, cut);
    name = name.split('|')[0].split('\u2022')[0]; // | ve bullet sonrasi atilir
    name = name.replace(/\s*[-\u2013]\s*$/, '').trim();
    if (dc.stripSuffixes) {
      for (var i = 0; i < dc.stripSuffixes.length; i++) {
        name = name.replace(new RegExp('\\s+' + dc.stripSuffixes[i] + '\\s*$', 'i'), '');
      }
    }
    return { name: name, year: year };
  }

  function verifyCandidate(cand, meta) {
    var url = typeof cand === 'string' ? cand : cand.url;
    var preTitle = typeof cand === 'object' ? cand.title : '';
    var preYear = typeof cand === 'object' ? cand.year : '';
    if (preTitle && matchScore(preTitle, preYear, meta) >= 75) {
      return Promise.resolve({ url: url, name: preTitle, year: preYear, score: matchScore(preTitle, preYear, meta) });
    }
    return fetchText(url).then(function (html) {
      var dt = parseDetailTitle(html) || {};
      var score = matchScore(dt.name || '', dt.year || '', meta);
      return { url: url, name: dt.name || '', year: dt.year || '', score: score, html: html };
    }).catch(function () {
      return { url: url, name: '', year: '', score: 0, html: null };
    });
  }

  function findPage(meta) {
    return searchCandidates(meta).then(function (cands) {
      var chain = Promise.resolve(null);
      for (var i = 0; i < cands.length; i++) {
        (function (cand) {
          chain = chain.then(function (best) {
            if (best && best.score >= 95) return best; // tam es bulundu, arama durur
            return verifyCandidate(cand, meta).then(function (r) {
              if (!best || r.score > best.score) return r;
              return best;
            });
          });
        })(cands[i]);
      }
      return chain.then(function (best) {
        // saglamlastirma: dogrulama tutmadiysa ama tek aday sayfa geldiysa YALNIZCA baslik
        // ve/veya yil kismen de olsa eslesiyorsa (score >= 30) dene; tamamen ilgisiz sayfalar
        // (yanlis film oynatma hatasinin kaynagi) kabul edilmez.
        if (!best || best.score < 75) {
          if (cands.length === 1 && best && best.html && best.score >= 30) return best;
          return null;
        }
        return best;
      });
    });
  }

  // --- embed cikarma -------------------------------------------------------------------------

  function extractEmbeds(html, pageUrl) {
    var out = [], seen = {};
    function add(u) {
      if (!u) return;
      u = u.replace(/\\\//g, '/').trim();
      if (u.indexOf('//') === 0) u = 'https:' + u;
      if (!/^https?:\/\//i.test(u)) return;
      if (seen[u]) return;
      seen[u] = 1;
      out.push(u);
    }
    var ec = CFG.embeds || {};
    // 1) base64 JSON dizisi: atob("...") -> ["https://..."]
    if (ec.b64json !== false) {
      var re = /atob\("([A-Za-z0-9+/=]{16,})"\)/g, m;
      while ((m = re.exec(html)) !== null) {
        try {
          var arr = JSON.parse(b64ToString(m[1]));
          if (Object.prototype.toString.call(arr) === '[object Array]') {
            for (var i = 0; i < arr.length; i++) add(String(arr[i]));
          } else if (typeof arr === 'string') {
            add(arr);
          }
        } catch (e) { /* bozuk payload atlanir */ }
      }
    }
    // 2) iframe kaynaklari (lazy-load nitelikleri dahil)
    if (ec.iframe !== false) {
      var re2 = /<iframe[^>]+(?:src|data-src|data-litespeed-src|data-src-lazy)=["']([^"']+)["']/gi, m2;
      while ((m2 = re2.exec(html)) !== null) add(m2[1]);
    }
    // 3) dogrudan medya linkleri
    if (ec.directMedia !== false) {
      var re3 = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?/gi, m3;
      while ((m3 = re3.exec(html)) !== null) add(m3[0]);
    }
    // 4) config ek desenleri (yakalama grubu 1 = URL)
    if (ec.patterns) {
      for (var p = 0; p < ec.patterns.length; p++) {
        var re4 = new RegExp(ec.patterns[p], 'g'), m4;
        while ((m4 = re4.exec(html)) !== null) add(m4[1]);
      }
    }
    // reklam/fragman/sosyal medya eleme
    var filtered = [];
    for (var k = 0; k < out.length; k++) {
      if (/(?:fragman|trailer|teaser|tanitim|reklam|preroll|facebook|youtube|instagram|twitter)/i.test(out[k])) continue;
      filtered.push(out[k]);
    }
    return filtered.slice(0, MAX_EMBEDS);
  }

  // --- cozuculer ------------------------------------------------------------------------------

  function guessQualityLabel(okName, url) {
    var map = { lowest: '240p', mobile: '360p', low: '480p', medium: '720p', high: '1080p', full: '2160p', sd: '480p', hd: '720p' };
    if (map[okName]) return map[okName];
    var num = /^(\d{3,4})$/.exec(String(okName || ''));
    if (num) return num[1] + 'p';
    if (/\.m3u8/i.test(String(url || ''))) return 'HLS';
    return 'auto';
  }

  function resolveOkru(embedUrl) {
    var m = embedUrl.match(/(?:videoembed|video)\/(\d+)/);
    if (!m) return Promise.resolve([]);
    var target = 'https://ok.ru/videoembed/' + m[1];
    return fetchText(target, { referer: embedUrl, accept: 'text/html,*/*' }).then(function (html) {
      var dm = new RegExp('data-options="([^"]+)"').exec(html);
      if (!dm) return [];
      var raw = decodeEntities(dm[1]);
      var opts;
      try { opts = JSON.parse(raw); } catch (e) { return []; }
      var fv = opts.flashvars || {};
      var meta = fv.metadata;
      if (typeof meta === 'string') {
        try { meta = JSON.parse(meta); } catch (e2) { return []; }
      }
      if (!meta) return [];
      var out = [];
      var hls = meta.hlsManifestUrl;
      if (hls) {
        out.push({ label: 'HLS', url: String(hls), kind: 'm3u8' });
      }
      var vids = meta.videos || [];
      for (var i = 0; i < vids.length; i++) {
        var v = vids[i];
        if (!v || !v.url || v.disallowed) continue;
        out.push({ label: guessQualityLabel(v.name, v.url), url: String(v.url), kind: 'mp4' });
      }
      return out;
    }).catch(function () { return []; });
  }

  // --- XPASS cozucusu (AES-256-GCM ile sifreli yedek kaynak listesi) --------------------------
  // Akis: https://play.xpass.top/e/{movie|tv}/<tmdb>[/<s>/<e>]
  //   -> sayfada var dataUrl="/data/<...>?token=<jwt>"
  //   -> dataUrl.govdesi = base64url(IV | CIPHERTEXT | TAG)
  //   -> anahtar = SHA-256("spv3-data-response|spv3-build-...|<path>|<token>")
  //   -> duz metin = JSON dizi [{name, url}, ...] (24 yedek kaynak)
  //   -> her kaynaktan JSON -> playlist[0].sources[0].file = master.m3u8
  //   -> master fetch ile #EXT-X-STREAM-INF/#EXTINF dogrulanir; oynaticiya gidecek isteklerde
  //      Referer: https://play.xpass.top/ zorunludur.

  var XPASS_BUILD = 'spv3-data-response|spv3-build-1787821613-50e5fc97c9dce367';
  var XPASS_BASE = 'https://play.xpass.top/';
  var XPASS_MAX_STREAMS = 4;   // en fazla kac dogrulanmis master listeye girsin
  var XPASS_MAX_TRIES = 10;    // en fazla kac yedek kaynak denensin

  function xpassDecryptBackups(blobText, path, token) {
    var msg = asciiBytes(XPASS_BUILD + '|' + path + '|' + token);
    var key = sha256Bytes(msg);
    var raw = b64ToBytes(blobText);
    if (raw.length < 13 + 16) return null; // 12 IV + veri + 16 etiket
    var iv = raw.slice(0, 12);
    var plain = aesGcmDecrypt(key, iv, raw.slice(12)); // IV on eki ayrilir
    if (!plain.length) return null;
    try { return JSON.parse(utf8Decode(plain)); } catch (e) { return null; }
  }

  function xpassParseMaster(body) {
    var start = body.indexOf('{');
    if (start < 0) return null;
    var j;
    try { j = JSON.parse(body.substring(start)); } catch (e) { return null; }
    var srcs = (j.playlist && j.playlist[0] && j.playlist[0].sources) || j.sources || [];
    return srcs[0] && srcs[0].file ? String(srcs[0].file) : null;
  }

  function xpassVerifyChain(backups, embedPage, idx, out) {
    if (idx >= backups.length || idx >= XPASS_MAX_TRIES || out.length >= XPASS_MAX_STREAMS) {
      return Promise.resolve(out);
    }
    var b = backups[idx] || {};
    var bu = String(b.url || '');
    if (!bu) return xpassVerifyChain(backups, embedPage, idx + 1, out);
    if (bu.charAt(0) === '/') bu = XPASS_BASE.replace(/\/$/, '') + bu;
    var label = String(b.name || 'XPASS ' + (out.length + 1));
    return fetchText(bu, { referer: embedPage, accept: 'application/json,*/*' }).then(function (body) {
      var master = xpassParseMaster(body);
      if (!master) return xpassVerifyChain(backups, embedPage, idx + 1, out);
      return fetchText(master, { referer: XPASS_BASE, accept: '*/*' }).then(function (m3u8) {
        if (/#EXT-X-STREAM-INF|#EXTINF/.test(m3u8)) {
          out.push({ label: label, url: master, kind: 'm3u8', referer: XPASS_BASE });
        }
        return xpassVerifyChain(backups, embedPage, idx + 1, out);
      }).catch(function () {
        return xpassVerifyChain(backups, embedPage, idx + 1, out);
      });
    }).catch(function () {
      return xpassVerifyChain(backups, embedPage, idx + 1, out);
    });
  }

  function resolveXpass(embedUrl) {
    // hem dogrudan xpass embed'i hem vidsrc tarzi /embed/{movie|tv}/<id> desenleri desteklenir
    var m = /xpass\.top\/e\/(movie|tv)\/(\d+)(?:\/(\d+)\/(\d+))?/i.exec(embedUrl);
    if (!m) {
      m = /\/embed\/(movie|tv)\/(\d+)(?:\/(\d+)(?:[\/-](\d+))?)?/i.exec(embedUrl);
    }
    if (!m) return Promise.resolve([]);
    var kind = m[1].toLowerCase();
    var id = m[2];
    var path = '/e/' + kind + '/' + id;
    if (kind === 'tv' && m[3] && m[4]) path += '/' + parseInt(m[3], 10) + '/' + parseInt(m[4], 10);
    var embedPage = XPASS_BASE.replace(/\/$/, '') + path;
    var tryFetch = function (attempt) {
      return fetchText(embedPage, { referer: BASE_URL + '/', accept: 'text/html,*/*' }).then(function (html) {
        var dm = /var dataUrl="([^"]+)"/.exec(html);
        if (!dm) throw new Error('dataUrl yok');
        var dataUrl = dm[1];
        if (dataUrl.charAt(0) === '/') dataUrl = XPASS_BASE.replace(/\/$/, '') + dataUrl;
        var dPath = dataUrl.split('?')[0].replace(XPASS_BASE.replace(/\/$/, ''), '');
        var tm = /token=([^&]+)/.exec(dataUrl);
        if (!tm) throw new Error('token yok');
        return fetchText(dataUrl, { referer: embedPage, accept: 'application/json,*/*' }).then(function (blob) {
          var backups = xpassDecryptBackups(blob, dPath, tm[1]);
          if (!backups || !backups.length) throw new Error('sifre cozulemedi');
          return xpassVerifyChain(backups, embedPage, 0, []);
        });
      }).catch(function (err) {
        // sayfa bazen 'Just a moment' tarzi engel dondurur; kisa bekleme ile 2 yeniden deneme
        if (attempt < 2) {
          return sleep(1500 * (attempt + 1)).then(function () { return tryFetch(attempt + 1); });
        }
        console.log('[NuvioEngine:' + CFG.id + '] xpass cozulmedi: ' + (err && err.message));
        return [];
      });
    };
    return tryFetch(0);
  }

  function resolveEmbed(embedUrl, pageUrl) {
    var host = String(embedUrl).replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
    var resolvers = CFG.resolvers || ['okru'];
    var referer = pageUrl || BASE_URL + '/';
    // dogrudan medya
    if (/\.m3u8(\?|$)/i.test(embedUrl) || /\.mp4(\?|$)/i.test(embedUrl)) {
      return Promise.resolve([{ label: /\.m3u8/i.test(embedUrl) ? 'HLS' : 'MP4', url: embedUrl, kind: 'direct', referer: referer }]);
    }
    if (/(^|\.)ok\.ru$|odnoklassniki\.ru/.test(host) && resolvers.indexOf('okru') !== -1) {
      return resolveOkru(embedUrl).then(function (list) {
        for (var i = 0; i < list.length; i++) {
          if (!list[i].referer) list[i].referer = embedUrl;
        }
        return list;
      });
    }
    // XPASS (dogrudan veya vidsrc embed'inden TMDB id ile)
    if (resolvers.indexOf('xpass') !== -1 && /xpass\.top\/e\//i.test(embedUrl)) {
      return resolveXpass(embedUrl);
    }
    if (resolvers.indexOf('vidsrc') !== -1 && /vidsrc\./i.test(host) && /\/embed\/(movie|tv)\/\d+/i.test(embedUrl)) {
      return resolveXpass(embedUrl);
    }
    // config ozel cozucu (yalnizca config bir fonksiyon tasiyorsa; uretim icinde dize gomulur)
    if (CFG.resolveExtra && typeof CFG.resolveExtra === 'function') {
      return Promise.resolve().then(function () {
        return CFG.resolveExtra(embedUrl, pageUrl, { fetchText: fetchText, referer: referer });
      }).then(function (list) {
        for (var i = 0; i < (list || []).length; i++) {
          if (!list[i].referer) list[i].referer = referer;
        }
        return list || [];
      }).catch(function () { return []; });
    }
    return Promise.resolve([]);
  }

  // --- akis listesi ----------------------------------------------------------------------------

  function getStreams(tmdbId, mediaType, season, episode) {
    var results = [];
    var seenUrl = {};
    return titleOf(tmdbId, mediaType).then(function (meta) {
      if (!meta.name) return null;
      return findPage(meta).then(function (hit) {
        if (!hit) return null;
        var html = hit.html;
        if (html) return { hit: hit, html: html };
        return fetchText(hit.url).then(function (h2) { return { hit: hit, html: h2 }; });
      });
    }).then(function (data) {
      if (!data) return [];
      var embeds = extractEmbeds(data.html, data.hit.url);
      console.log('[NuvioEngine:' + CFG.id + '] ' + data.hit.url + ' -> ' + embeds.length + ' embed');
      var jobs = [];
      for (var i = 0; i < embeds.length; i++) {
        (function (embed) {
          jobs.push(resolveEmbed(embed, data.hit.url).then(function (list) {
            for (var j = 0; j < (list || []).length; j++) {
              var src = list[j];
              if (!src.url || seenUrl[src.url]) return;
              seenUrl[src.url] = 1;
              var kind = src.kind || (/\.m3u8(\?|$)/i.test(src.url) ? 'm3u8' : 'mp4');
              results.push({
                name: (CFG.streamPrefix ? '\u231C ' + CFG.streamPrefix + ' \u231D | ' : '') + kind.toUpperCase(),
                title: CFG.name + ' | ' + (src.label || 'auto'),
                url: src.url,
                quality: src.label || 'auto',
                size: 'Unknown',
                headers: { Referer: src.referer || data.hit.url, 'User-Agent': USER_AGENT },
                subtitles: [],
              });
            }
          }).catch(function () { }));
        })(embeds[i]);
      }
      return Promise.all(jobs).then(function () {
        return results;
      });
    }).catch(function (e) {
      console.log('[NuvioEngine:' + CFG.id + '] hata: ' + (e && e.message));
      return [];
    });
  }

  return {
    getStreams: getStreams,
    _internals: {
      config: CFG,
      titleOf: titleOf,
      norm: norm,
      diceSimilarity: diceSimilarity,
      matchScore: matchScore,
      searchCandidates: searchCandidates,
      verifyCandidate: verifyCandidate,
      findPage: findPage,
      extractEmbeds: extractEmbeds,
      resolveOkru: resolveOkru,
      resolveXpass: resolveXpass,
      xpassDecryptBackups: xpassDecryptBackups,
      resolveEmbed: resolveEmbed,
      httpGet: httpGet,
      b64ToString: b64ToString,
      b64ToBytes: b64ToBytes,
      sha256Bytes: sha256Bytes,
      aesGcmDecrypt: aesGcmDecrypt,
      parseDetailTitle: parseDetailTitle,
    },
  };
})();

module.exports = { getStreams: NuvioEngine.getStreams, _internals: NuvioEngine._internals };

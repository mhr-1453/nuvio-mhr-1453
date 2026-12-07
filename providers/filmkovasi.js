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
//   - Kaynak cozuculer: OK.ru (odnoklassniki), VIDLINK (vidsrc tarzi TMDB-id embed'lerden
//     vidlink.pro /api/b/... ; token = XSalsa20-Poly1305 secretbox, motor icinde SAF ES5
//     SHA/Salsa/Poly1305; Cloudflare'sizdir, her fetch ile calisir), XPASS (play.xpass.top;
//     AES-256-GCM sifreli yedek listesi — CF TLS engeline takilirsa vidlink devreye kalir),
//     dogrudan HLS/MP4. Config ekstra cozucu ekleyebilir (resolveExtra hook).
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

  // --- VIDLINK cozucusu (XSalsa20-Poly1305 token) ----------------------------------------------
  // Akis: embed'ten TMDB id -> vidlink.pro/api/b/{movie|tv}/<token>[/<s>/<e>]
  //   token = b64url(24 sifir bayti || secretbox(msg, nonce=24x00, key))
  //   msg   = ASCII(tmdbId) || u64BE(unix saniye)
  //   secretbox = libsodium crypto_secretbox_easy (XSalsa20-Poly1305) -> MAC(16) || cipher
  //   Yanit: {sourceId, stream:{qualities:{'480':{url,type,headers}}, captions:[{url,language}]}}
  //   Hermes'te WASM yok; secretbox burada SAF ES5 olarak uygulanir.
  //
  // SAF ES5 Salsa20 / HSalsa20 / Poly1305 / secretbox uretimi (birsay MAC dogrulamasi gerekmez,
  // uretim tarafi; JSON.parse fiili dogrulamadir).

  var SALSA_SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];

  function u8to32(b, i) { return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0; }
  function salsa20Rotl(x, n) { return ((x << n) | (x >>> (32 - n))) | 0; }

  // Salsa20 quarter-round: b ^= (a+d)<<<7; c ^= (b+a)<<<9; d ^= (c+b)<<<13; a ^= (d+c)<<<18
  function salsa20QR(x, a, b, c, d) {
    x[b] = (x[b] ^ salsa20Rotl((x[a] + x[d]) | 0, 7)) | 0;
    x[c] = (x[c] ^ salsa20Rotl((x[b] + x[a]) | 0, 9)) | 0;
    x[d] = (x[d] ^ salsa20Rotl((x[c] + x[b]) | 0, 13)) | 0;
    x[a] = (x[a] ^ salsa20Rotl((x[d] + x[c]) | 0, 18)) | 0;
  }

  function salsa20Rounds(x) {
    for (var r = 0; r < 10; r++) {
      salsa20QR(x, 0, 4, 8, 12);   // kolonlar
      salsa20QR(x, 5, 9, 13, 1);
      salsa20QR(x, 10, 14, 2, 6);
      salsa20QR(x, 15, 3, 7, 11);
      salsa20QR(x, 0, 1, 2, 3);    // satirlar
      salsa20QR(x, 5, 6, 7, 4);
      salsa20QR(x, 10, 11, 8, 9);
      salsa20QR(x, 15, 12, 13, 14);
    }
    return x;
  }

  function keyToWords(key) {
    var w = [];
    for (var i = 0; i < 8; i++) w.push(u8to32(key, i * 4) | 0);
    return w;
  }

  function wordsToBytes(words) {
    var out = [];
    for (var i = 0; i < words.length; i++) {
      var w = words[i] >>> 0;
      out.push(w & 255, (w >>> 8) & 255, (w >>> 16) & 255, (w >>> 24) & 255);
    }
    return out;
  }

  // Salsa20 blok (tweetnacl core_salsa20 yerlesimi): x0=sig0, x1-4=k0-3, x5=sig1,
  // x6-7=girdi ilk 8 bayt, x8-9=sayaç LE, x10=sig2, x11-14=k4-7, x15=sig3
  function salsa20BlockOutput(key32, n0, n1, ctrLo, ctrHi) {
    var kw = keyToWords(key32);
    var st = [SALSA_SIGMA[0] | 0, kw[0], kw[1], kw[2], kw[3],
              SALSA_SIGMA[1] | 0, n0 | 0, n1 | 0, ctrLo | 0, ctrHi | 0,
              SALSA_SIGMA[2] | 0, kw[4], kw[5], kw[6], kw[7], SALSA_SIGMA[3] | 0];
    var x = salsa20Rounds(st.slice());
    var out = [];
    for (var i = 0; i < 16; i++) out.push((x[i] + st[i]) >>> 0);
    return out;
  }

  // HSalsa20: 16 baytlik girdiden 32 baytlik alt anahtar (final ekleme YOK, sozcuk 1-5, 11-15)
  function hsalsa20(key32, m16) {
    var kw = keyToWords(key32);
    var st = [SALSA_SIGMA[0] | 0, kw[0], kw[1], kw[2], kw[3],
              SALSA_SIGMA[1] | 0, u8to32(m16, 0) | 0, u8to32(m16, 4) | 0, u8to32(m16, 8) | 0, u8to32(m16, 12) | 0,
              SALSA_SIGMA[2] | 0, kw[4], kw[5], kw[6], kw[7], SALSA_SIGMA[3] | 0];
    var x = salsa20Rounds(st.slice());
    // kanonik HSalsa20 cikisi: z0, z5, z10, z15, z6, z7, z8, z9
    return [x[0], x[5], x[10], x[15], x[6], x[7], x[8], x[9]];
  }

  // XSalsa20 keystream: 24 baytlik nonce, counter 0'dan baslar (salsa20 genisletmesi)
  function xsalsa20Stream(key32, nonce24, length) {
    var sub = hsalsa20(key32, nonce24.slice(0, 16)); // 10 sozcuk = 32 bayt (son 2 sozcuk = 0 pad)
    while (sub.length < 8) sub.push(0);
    var subKey32 = wordsToBytes(sub.slice(0, 8));
    var inner = nonce24.slice(16, 24); // 8 bayt ic nonce
    var out = [];
    var ctr = 0;
    while (out.length < length) {
      var n16 = inner.slice();
      // counter 64-bit LE: 8 bayt; pratikte ust 4 bayt 0
      n16.push(ctr & 255, (ctr >>> 8) & 255, (ctr >>> 16) & 255, (ctr >>> 24) & 255, 0, 0, 0, 0);
      var w = salsa20BlockOutput(subKey32, u8to32(n16, 0) | 0, u8to32(n16, 4) | 0, ctr, 0);
      out = out.concat(wordsToBytes(w));
      ctr++;
    }
    return out.slice(0, length);
  }

  // Poly1305: Poly1305-donna-16'nin kanitlanmis JS portu (tweetnacl-js'den uyarlandi,
  // public domain — https://github.com/floodyberry/poly1305-donna). JS Number guvenligi
  // icin 13-bit uzuvlar kullanir; Hermes/ES5 uyumludur.
  function Poly1305(key) {
    this.buffer = new Uint8Array(16);
    this.r = new Uint16Array(10);
    this.h = new Uint16Array(10);
    this.pad = new Uint16Array(8);
    this.leftover = 0;
    this.fin = 0;

    var t0, t1, t2, t3, t4, t5, t6, t7;

    t0 = key[0] & 0xff | (key[1] & 0xff) << 8; this.r[0] = (t0) & 0x1fff;
    t1 = key[2] & 0xff | (key[3] & 0xff) << 8; this.r[1] = ((t0 >>> 13) | (t1 << 3)) & 0x1fff;
    t2 = key[4] & 0xff | (key[5] & 0xff) << 8; this.r[2] = ((t1 >>> 10) | (t2 << 6)) & 0x1f03;
    t3 = key[6] & 0xff | (key[7] & 0xff) << 8; this.r[3] = ((t2 >>> 7) | (t3 << 9)) & 0x1fff;
    t4 = key[8] & 0xff | (key[9] & 0xff) << 8; this.r[4] = ((t3 >>> 4) | (t4 << 12)) & 0x00ff;
    this.r[5] = ((t4 >>> 1)) & 0x1ffe;
    t5 = key[10] & 0xff | (key[11] & 0xff) << 8; this.r[6] = ((t4 >>> 14) | (t5 << 2)) & 0x1fff;
    t6 = key[12] & 0xff | (key[13] & 0xff) << 8; this.r[7] = ((t5 >>> 11) | (t6 << 5)) & 0x1f81;
    t7 = key[14] & 0xff | (key[15] & 0xff) << 8; this.r[8] = ((t6 >>> 8) | (t7 << 8)) & 0x1fff;
    this.r[9] = ((t7 >>> 5)) & 0x007f;

    this.pad[0] = key[16] & 0xff | (key[17] & 0xff) << 8;
    this.pad[1] = key[18] & 0xff | (key[19] & 0xff) << 8;
    this.pad[2] = key[20] & 0xff | (key[21] & 0xff) << 8;
    this.pad[3] = key[22] & 0xff | (key[23] & 0xff) << 8;
    this.pad[4] = key[24] & 0xff | (key[25] & 0xff) << 8;
    this.pad[5] = key[26] & 0xff | (key[27] & 0xff) << 8;
    this.pad[6] = key[28] & 0xff | (key[29] & 0xff) << 8;
    this.pad[7] = key[30] & 0xff | (key[31] & 0xff) << 8;
  }

  Poly1305.prototype.blocks = function (m, mpos, bytes) {
    var hibit = this.fin ? 0 : (1 << 11);
    var t0, t1, t2, t3, t4, t5, t6, t7, c;
    var d0, d1, d2, d3, d4, d5, d6, d7, d8, d9;

    var h0 = this.h[0], h1 = this.h[1], h2 = this.h[2], h3 = this.h[3], h4 = this.h[4],
        h5 = this.h[5], h6 = this.h[6], h7 = this.h[7], h8 = this.h[8], h9 = this.h[9];

    var r0 = this.r[0], r1 = this.r[1], r2 = this.r[2], r3 = this.r[3], r4 = this.r[4],
        r5 = this.r[5], r6 = this.r[6], r7 = this.r[7], r8 = this.r[8], r9 = this.r[9];

    while (bytes >= 16) {
      t0 = m[mpos + 0] & 0xff | (m[mpos + 1] & 0xff) << 8; h0 += (t0) & 0x1fff;
      t1 = m[mpos + 2] & 0xff | (m[mpos + 3] & 0xff) << 8; h1 += ((t0 >>> 13) | (t1 << 3)) & 0x1fff;
      t2 = m[mpos + 4] & 0xff | (m[mpos + 5] & 0xff) << 8; h2 += ((t1 >>> 10) | (t2 << 6)) & 0x1fff;
      t3 = m[mpos + 6] & 0xff | (m[mpos + 7] & 0xff) << 8; h3 += ((t2 >>> 7) | (t3 << 9)) & 0x1fff;
      t4 = m[mpos + 8] & 0xff | (m[mpos + 9] & 0xff) << 8; h4 += ((t3 >>> 4) | (t4 << 12)) & 0x1fff;
      h5 += ((t4 >>> 1)) & 0x1fff;
      t5 = m[mpos + 10] & 0xff | (m[mpos + 11] & 0xff) << 8; h6 += ((t4 >>> 14) | (t5 << 2)) & 0x1fff;
      t6 = m[mpos + 12] & 0xff | (m[mpos + 13] & 0xff) << 8; h7 += ((t5 >>> 11) | (t6 << 5)) & 0x1fff;
      t7 = m[mpos + 14] & 0xff | (m[mpos + 15] & 0xff) << 8; h8 += ((t6 >>> 8) | (t7 << 8)) & 0x1fff;
      h9 += ((t7 >>> 5)) | hibit;

      c = 0;

      d0 = c;
      d0 += h0 * r0;
      d0 += h1 * (5 * r9);
      d0 += h2 * (5 * r8);
      d0 += h3 * (5 * r7);
      d0 += h4 * (5 * r6);
      c = (d0 >>> 13); d0 &= 0x1fff;
      d0 += h5 * (5 * r5);
      d0 += h6 * (5 * r4);
      d0 += h7 * (5 * r3);
      d0 += h8 * (5 * r2);
      d0 += h9 * (5 * r1);
      c += (d0 >>> 13); d0 &= 0x1fff;

      d1 = c;
      d1 += h0 * r1;
      d1 += h1 * r0;
      d1 += h2 * (5 * r9);
      d1 += h3 * (5 * r8);
      d1 += h4 * (5 * r7);
      c = (d1 >>> 13); d1 &= 0x1fff;
      d1 += h5 * (5 * r6);
      d1 += h6 * (5 * r5);
      d1 += h7 * (5 * r4);
      d1 += h8 * (5 * r3);
      d1 += h9 * (5 * r2);
      c += (d1 >>> 13); d1 &= 0x1fff;

      d2 = c;
      d2 += h0 * r2;
      d2 += h1 * r1;
      d2 += h2 * r0;
      d2 += h3 * (5 * r9);
      d2 += h4 * (5 * r8);
      c = (d2 >>> 13); d2 &= 0x1fff;
      d2 += h5 * (5 * r7);
      d2 += h6 * (5 * r6);
      d2 += h7 * (5 * r5);
      d2 += h8 * (5 * r4);
      d2 += h9 * (5 * r3);
      c += (d2 >>> 13); d2 &= 0x1fff;

      d3 = c;
      d3 += h0 * r3;
      d3 += h1 * r2;
      d3 += h2 * r1;
      d3 += h3 * r0;
      d3 += h4 * (5 * r9);
      c = (d3 >>> 13); d3 &= 0x1fff;
      d3 += h5 * (5 * r8);
      d3 += h6 * (5 * r7);
      d3 += h7 * (5 * r6);
      d3 += h8 * (5 * r5);
      d3 += h9 * (5 * r4);
      c += (d3 >>> 13); d3 &= 0x1fff;

      d4 = c;
      d4 += h0 * r4;
      d4 += h1 * r3;
      d4 += h2 * r2;
      d4 += h3 * r1;
      d4 += h4 * r0;
      c = (d4 >>> 13); d4 &= 0x1fff;
      d4 += h5 * (5 * r9);
      d4 += h6 * (5 * r8);
      d4 += h7 * (5 * r7);
      d4 += h8 * (5 * r6);
      d4 += h9 * (5 * r5);
      c += (d4 >>> 13); d4 &= 0x1fff;

      d5 = c;
      d5 += h0 * r5;
      d5 += h1 * r4;
      d5 += h2 * r3;
      d5 += h3 * r2;
      d5 += h4 * r1;
      c = (d5 >>> 13); d5 &= 0x1fff;
      d5 += h5 * r0;
      d5 += h6 * (5 * r9);
      d5 += h7 * (5 * r8);
      d5 += h8 * (5 * r7);
      d5 += h9 * (5 * r6);
      c += (d5 >>> 13); d5 &= 0x1fff;

      d6 = c;
      d6 += h0 * r6;
      d6 += h1 * r5;
      d6 += h2 * r4;
      d6 += h3 * r3;
      d6 += h4 * r2;
      c = (d6 >>> 13); d6 &= 0x1fff;
      d6 += h5 * r1;
      d6 += h6 * r0;
      d6 += h7 * (5 * r9);
      d6 += h8 * (5 * r8);
      d6 += h9 * (5 * r7);
      c += (d6 >>> 13); d6 &= 0x1fff;

      d7 = c;
      d7 += h0 * r7;
      d7 += h1 * r6;
      d7 += h2 * r5;
      d7 += h3 * r4;
      d7 += h4 * r3;
      c = (d7 >>> 13); d7 &= 0x1fff;
      d7 += h5 * r2;
      d7 += h6 * r1;
      d7 += h7 * r0;
      d7 += h8 * (5 * r9);
      d7 += h9 * (5 * r8);
      c += (d7 >>> 13); d7 &= 0x1fff;

      d8 = c;
      d8 += h0 * r8;
      d8 += h1 * r7;
      d8 += h2 * r6;
      d8 += h3 * r5;
      d8 += h4 * r4;
      c = (d8 >>> 13); d8 &= 0x1fff;
      d8 += h5 * r3;
      d8 += h6 * r2;
      d8 += h7 * r1;
      d8 += h8 * r0;
      d8 += h9 * (5 * r9);
      c += (d8 >>> 13); d8 &= 0x1fff;

      d9 = c;
      d9 += h0 * r9;
      d9 += h1 * r8;
      d9 += h2 * r7;
      d9 += h3 * r6;
      d9 += h4 * r5;
      c = (d9 >>> 13); d9 &= 0x1fff;
      d9 += h5 * r4;
      d9 += h6 * r3;
      d9 += h7 * r2;
      d9 += h8 * r1;
      d9 += h9 * r0;
      c += (d9 >>> 13); d9 &= 0x1fff;

      c = (((c << 2) + c)) | 0;
      c = (c + d0) | 0;
      d0 = c & 0x1fff;
      c = (c >>> 13);
      d1 += c;

      h0 = d0; h1 = d1; h2 = d2; h3 = d3; h4 = d4;
      h5 = d5; h6 = d6; h7 = d7; h8 = d8; h9 = d9;

      mpos += 16;
      bytes -= 16;
    }
    this.h[0] = h0; this.h[1] = h1; this.h[2] = h2; this.h[3] = h3; this.h[4] = h4;
    this.h[5] = h5; this.h[6] = h6; this.h[7] = h7; this.h[8] = h8; this.h[9] = h9;
  };

  Poly1305.prototype.finish = function (mac, macpos) {
    var g = new Uint16Array(10);
    var c, mask, f, i;

    if (this.leftover) {
      i = this.leftover;
      this.buffer[i++] = 1;
      for (; i < 16; i++) this.buffer[i] = 0;
      this.fin = 1;
      this.blocks(this.buffer, 0, 16);
    }

    c = this.h[1] >>> 13;
    this.h[1] &= 0x1fff;
    for (i = 2; i < 10; i++) {
      this.h[i] += c;
      c = this.h[i] >>> 13;
      this.h[i] &= 0x1fff;
    }
    this.h[0] += (c * 5);
    c = this.h[0] >>> 13;
    this.h[0] &= 0x1fff;
    this.h[1] += c;
    c = this.h[1] >>> 13;
    this.h[1] &= 0x1fff;
    this.h[2] += c;

    g[0] = this.h[0] + 5;
    c = g[0] >>> 13;
    g[0] &= 0x1fff;
    for (i = 1; i < 10; i++) {
      g[i] = this.h[i] + c;
      c = g[i] >>> 13;
      g[i] &= 0x1fff;
    }
    g[9] -= (1 << 13);

    mask = (c ^ 1) - 1;
    for (i = 0; i < 10; i++) g[i] &= mask;
    mask = ~mask;
    for (i = 0; i < 10; i++) this.h[i] = (this.h[i] & mask) | g[i];

    this.h[0] = ((this.h[0]) | (this.h[1] << 13)) & 0xffff;
    this.h[1] = ((this.h[1] >>> 3) | (this.h[2] << 10)) & 0xffff;
    this.h[2] = ((this.h[2] >>> 6) | (this.h[3] << 7)) & 0xffff;
    this.h[3] = ((this.h[3] >>> 9) | (this.h[4] << 4)) & 0xffff;
    this.h[4] = ((this.h[4] >>> 12) | (this.h[5] << 1) | (this.h[6] << 14)) & 0xffff;
    this.h[5] = ((this.h[6] >>> 2) | (this.h[7] << 11)) & 0xffff;
    this.h[6] = ((this.h[7] >>> 5) | (this.h[8] << 8)) & 0xffff;
    this.h[7] = ((this.h[8] >>> 8) | (this.h[9] << 5)) & 0xffff;

    f = this.h[0] + this.pad[0];
    this.h[0] = f & 0xffff;
    for (i = 1; i < 8; i++) {
      f = (((this.h[i] + this.pad[i]) | 0) + (f >>> 16)) | 0;
      this.h[i] = f & 0xffff;
    }

    mac[macpos + 0] = (this.h[0] >>> 0) & 0xff;
    mac[macpos + 1] = (this.h[0] >>> 8) & 0xff;
    mac[macpos + 2] = (this.h[1] >>> 0) & 0xff;
    mac[macpos + 3] = (this.h[1] >>> 8) & 0xff;
    mac[macpos + 4] = (this.h[2] >>> 0) & 0xff;
    mac[macpos + 5] = (this.h[2] >>> 8) & 0xff;
    mac[macpos + 6] = (this.h[3] >>> 0) & 0xff;
    mac[macpos + 7] = (this.h[3] >>> 8) & 0xff;
    mac[macpos + 8] = (this.h[4] >>> 0) & 0xff;
    mac[macpos + 9] = (this.h[4] >>> 8) & 0xff;
    mac[macpos + 10] = (this.h[5] >>> 0) & 0xff;
    mac[macpos + 11] = (this.h[5] >>> 8) & 0xff;
    mac[macpos + 12] = (this.h[6] >>> 0) & 0xff;
    mac[macpos + 13] = (this.h[6] >>> 8) & 0xff;
    mac[macpos + 14] = (this.h[7] >>> 0) & 0xff;
    mac[macpos + 15] = (this.h[7] >>> 8) & 0xff;
  };

  Poly1305.prototype.update = function (m, mpos, bytes) {
    var i, want;

    if (this.leftover) {
      want = (16 - this.leftover);
      if (want > bytes) want = bytes;
      for (i = 0; i < want; i++) this.buffer[this.leftover + i] = m[mpos + i];
      bytes -= want;
      mpos += want;
      this.leftover += want;
      if (this.leftover < 16) return;
      this.blocks(this.buffer, 0, 16);
      this.leftover = 0;
    }

    if (bytes >= 16) {
      want = bytes - (bytes % 16);
      this.blocks(m, mpos, want);
      mpos += want;
      bytes -= want;
    }

    if (bytes) {
      for (i = 0; i < bytes; i++) this.buffer[this.leftover + i] = m[mpos + i];
      this.leftover += bytes;
    }
  };

  function poly1305Mac(key16, msg) {
    var p = new Poly1305(key16);
    p.update(msg, 0, msg.length);
    var mac = new Uint8Array(16);
    p.finish(mac, 0);
    var out = [];
    for (var i = 0; i < 16; i++) out.push(mac[i] & 255);
    return out;
  }

  // libsodium crypto_secretbox_easy ile birebir (crypto_secretbox_detached):
  // Poly1305 anahtari = keystream'in ilk 32 bayti (block0[0:32]; r=ilk16, s=son16),
  // MAC girdisi = cipher'in kendisi (16 sifir on eki YOK), mesaj XOR'u counter 1'den baslar.
  function cryptoSecretboxEasy(msg, nonce24, key32) {
    var stream = xsalsa20Stream(key32, nonce24, 32 + msg.length);
    var macKeyBytes = stream.slice(0, 32);
    var cipher = [];
    for (var i = 0; i < msg.length; i++) cipher.push(msg[i] ^ stream[32 + i]);
    var tag = poly1305Mac(macKeyBytes, cipher);
    return tag.concat(cipher);
  }

  // URL-safe base64 kodlama (padding yok)
  function b64UrlEncode(bytes) {
    var B = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
      out += B.charAt(b0 >> 2);
      out += B.charAt(((b0 & 3) << 4) | ((b1 === undefined ? 0 : b1) >> 4));
      if (b1 === undefined) break;
      out += B.charAt(((b1 & 15) << 2) | ((b2 === undefined ? 0 : b2) >> 6));
      if (b2 === undefined) break;
      out += B.charAt(b2 & 63);
    }
    return out;
  }

  var VIDLINK_KEY = [
    0xc7, 0x51, 0x36, 0xc5, 0x66, 0x8b, 0xbf, 0xe6, 0x5a, 0x7e, 0xca, 0xd4, 0x31, 0xa7, 0x45, 0xdb,
    0x68, 0xb5, 0xf3, 0x81, 0x55, 0x5b, 0x38, 0xd8, 0xf6, 0xc6, 0x99, 0x44, 0x9c, 0xf1, 0x1f, 0xcd,
  ];
  var VIDLINK_ZERO_NONCE = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

  function vidlinkToken(tmdbId, timestampSec) {
    var msg = asciiBytes(String(tmdbId));
    var ts = typeof timestampSec === 'number' ? timestampSec : Math.floor(Date.now() / 1000);
    msg.push(0, 0, 0, 0, (ts >>> 24) & 255, (ts >>> 16) & 255, (ts >>> 8) & 255, ts & 255);
    var box = cryptoSecretboxEasy(msg, VIDLINK_ZERO_NONCE, VIDLINK_KEY);
    return b64UrlEncode(VIDLINK_ZERO_NONCE.concat(box));
  }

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

  function resolveVidlink(embedUrl) {
    // vidsrc tarzi embed: /embed/{movie|tv}/<tmdb>[/<s>/<e>] (vidlink.pro dogrudan da olur)
    var m = /(?:movie|tv)\/(\d+)(?:\/(\d+)\/(\d+))?/i.exec(String(embedUrl).replace(/^https?:\/\/[^\/]+/, ''));
    if (!m) return Promise.resolve([]);
    var isTv = /\/tv\//i.test(embedUrl);
    var id = m[1], s = m[2] || 1, e = m[3] || 1;
    var ref = 'https://vidlink.pro/' + (isTv ? 'tv/' + id + '/' + s + '/' + e : 'movie/' + id);
    var reqHeaders = { 'Referer': ref, 'Origin': 'https://vidlink.pro', 'Accept': '*/*' };
    // Token (id + unix saniye) sunucu saatine cok yakin olmalidir; cihaz saati kaymissa
    // (sandbox/test ortamlarinda goruldu: ~2 dk sapma) ofsetlerle yeniden denenir.
    var offsets = [0, 60, 120, 180, 240, -60, -120];
    function tryOffset(idx) {
      if (idx >= offsets.length) return Promise.resolve([]);
      var tok = vidlinkToken(id, Math.floor(Date.now() / 1000) + offsets[idx]);
      var apiPath = isTv
        ? '/api/b/tv/' + tok + '/' + parseInt(s, 10) + '/' + parseInt(e, 10) + '?multiLang=0'
        : '/api/b/movie/' + tok + '?multiLang=0';
      return new Promise(function (res) { setTimeout(res, idx === 0 ? 0 : 600); }).then(function () {
        return httpGet('https://vidlink.pro' + apiPath, reqHeaders);
      }).then(function (res) {
        var body = res && res.body;
        if (res && res.status !== 200) {
          console.log('[NuvioEngine:' + CFG.id + '] vidlink (ofset ' + offsets[idx] + 's) HTTP ' + res.status);
          return tryOffset(idx + 1);
        }
        var j;
        try { j = JSON.parse(body); } catch (e2) {
          console.log('[NuvioEngine:' + CFG.id + '] vidlink (ofset ' + offsets[idx] + 's) JSON degil: ' + (body || '').length + ' bayt');
          return tryOffset(idx + 1);
        }
        if (!j || !j.stream) {
          console.log('[NuvioEngine:' + CFG.id + '] vidlink (ofset ' + offsets[idx] + 's) bos yanit (saat kaymasi/limit)');
          return tryOffset(idx + 1);
        }
        return parseVidlinkResponse(j, isTv, id, reqHeaders);
      }).catch(function (err) {
        console.log('[NuvioEngine:' + CFG.id + '] vidlink (ofset ' + offsets[idx] + 's) hatasi: ' + (err && err.message));
        return tryOffset(idx + 1);
      });
    }
    return tryOffset(0);
  }

  function parseVidlinkResponse(j, isTv, id, reqHeaders) {
    var st = (j && j.stream) || {};
    var quals = st.qualities || {};
    var out = [];
    var subs = [];
    var caps = st.captions || [];
    for (var ci = 0; ci < caps.length; ci++) {
      var c = caps[ci];
      if (c && c.url) subs.push({ url: c.url, lang: String(c.language || c.lang || '').substring(0, 24), label: String(c.language || c.lang || 'altyazi') });
    }
    for (var q in quals) {
      var v = quals[q];
      if (!v || !v.url) continue;
      out.push({
        label: (/^\d+$/.test(q) ? q + 'p' : q),
        url: v.url,
        kind: 'vidlink',
        headers: v.headers || {},
        subs: subs,
      });
    }
    if (st.playlist) out.push({ label: 'HLS', url: st.playlist, kind: 'vidlink', headers: reqHeaders, subs: subs });
    console.log('[NuvioEngine:' + CFG.id + '] vidlink ' + (isTv ? 'tv' : 'movie') + '/' + id + ' -> ' + out.length + ' kaynak (kaynak: ' + (j.sourceId || '?') + ')');
    return out;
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
    // vidsrc tarzi TMDB-id embed'leri: once vidlink (Cloudflare'siz, her JS fetch calismasinda
    // gecer), sonuc yoksa XPASS zinciri denenir (cihazdaki yerel TLS bu hostu gecebilir).
    if (resolvers.indexOf('vidsrc') !== -1 && /vidsrc\.|vidlink\.pro/i.test(host) && /(?:embed\/)?(?:movie|tv)\/\d+/i.test(embedUrl)) {
      return resolveVidlink(embedUrl).then(function (list) {
        if (list.length) return list;
        return resolveXpass(embedUrl).catch(function () { return []; });
      });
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
                headers: src.headers
                  ? {
                      Referer: src.headers.referer || src.headers.Referer || src.referer || data.hit.url,
                      Origin: src.headers.origin || src.headers.Origin || undefined,
                      'User-Agent': USER_AGENT,
                    }
                  : { Referer: src.referer || data.hit.url, 'User-Agent': USER_AGENT },
                subtitles: (src.subs || []).map(function (sb) {
                  return { url: sb.url, lang: sb.lang || 'tr', label: sb.label || 'Turkce' };
                }),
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
      resolveVidlink: resolveVidlink,
      vidlinkToken: vidlinkToken,
      cryptoSecretboxEasy: cryptoSecretboxEasy,
      poly1305Mac: poly1305Mac,
      xsalsa20Stream: xsalsa20Stream,
      hsalsa20: hsalsa20,
      salsa20BlockOutput: salsa20BlockOutput,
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

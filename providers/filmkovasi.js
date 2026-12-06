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

  resolvers: ['okru'],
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
//   - Kaynak cozuculer: OK.ru (odnoklassniki), dogrudan HLS/MP4. Config ekstra cozucu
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
        // saglamlastirma: dogrulama tutmadiysa ama tek aday sayfa geldiysa yine dene
        if (!best || best.score < 75) {
          if (cands.length === 1 && best && best.html) return best;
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
      resolveEmbed: resolveEmbed,
      httpGet: httpGet,
      b64ToString: b64ToString,
      parseDetailTitle: parseDetailTitle,
    },
  };
})();

module.exports = { getStreams: NuvioEngine.getStreams, _internals: NuvioEngine._internals };

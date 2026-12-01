// ==========================================================================================
// FullHDFilm Scraper for Nuvio Local Scrapers
// ------------------------------------------------------------------------------------------
// Kaynak: fullhdfilmizle-scraper.js (tek dosya Node scraper) birebir JavaScript'e cevirilmistir.
//
// Site : https://www.fullhdfilmizle.fit  (WordPress + filmplus temasi)
//
// URL YAPISI
//   Film     : /<slug>/                    (orn. /moana-izle-1/)
//   Seri-film: /seri-film/<slug>/          (film serisi; bolumler ayri post)
//   Arama    : /?s=<terim>                 (movie-box kartlari doner)
//
// VIDEO ZINCIRI (JS ile yuklenir, statik HTML'de YOKTUR)
//   1. Sayfada window.videoAjax = { ajaxurl: '.../wp-admin/admin-ajax.php', nonce: '...' }
//      Kaynak sekmeleri: onclick="Change_Source('<postPart>','<playerAdi>','<partKey>')"
//   2. POST admin-ajax.php  action=get_video_url -> { data: { url: '<embed>' } }
//      (orn. setplay.sbs/player/?t=...)
//      SURUM 1.0.4 DUZELTMESI: kaynak sekmeleri artik uc argumanli —
//        Change_Source('<postPart>','<player>','<partKey>')
//      partKey ('turkcedublaj' / 'turkcealtyazi') admin-ajax isteginde
//      part_key alanina yazilir; bos gonderilirse sunucu
//      {"success":false,"data":{"message":"Video not found"}} doner
//      (kullanicida 404 olarak gorundu). Ayri dil sekmeleri ayri akislardir.
//   3. Embed HTML'i (surum 1.0.5 dogrulamasi): SetPlay oynaticisi kendi
//      sayfasinda (/player/?t=...) yasior. window.STP = { stream:
//      'manifest.php?t=...', title, tracks: [...] } GORELI yoldur ve
//      OYNATICI SAYFASININ DIZININE gore istenir:
//        https://setplay.sbs/player/manifest.php?t=...
//      (Surum 1.0.3'un 404 hatasi buydu: goreli yolu origin kokune
//      https://setplay.sbs/manifest.php?t=... olarak cozuyorduk; nginx
//      kokte manifest.php sunmuyor, /player/ dizininde sunuyor.)
//      window.SPG_A = { acik, hedef, sp, spT } aynen durur; SPG kutuphanesi
//      ayni origin XHR/fetch isteklerine X-Sp ekler (n = spT + gecen saniye,
//      her istekte YENI r). Eski yedek zincir (SPG.cerceve XOR ->
//      fastplay.mom + window.FSP) destegi korunur.
//   4. (yedek zincir) fastplay oynatici sayfasi: window.FSP = { stream: ... }
//   5. Manifest = M3U8 (HLS master). SU BASLIKLARI ZORUNLUDUR:
//        Referer / Origin : embed origin'i (https://setplay.sbs/)
//        X-Sp : <spT>.<rnd36>.<fnv1a(sp + '|' + n + '|' + r)>
//          sp & spT degerleri sayfadaki window.SPG_A = { sp, spT } icerisindedir.
//          n = spT de kabul ediliyor (canli dogrulandi); X-Sp olmadan 404!
//      Segmentler MPEG-TS icerigi ama .jpg/.png maskeli (CDN maskesi,
//      s5.gaziemir.cfd / srv.*.cfd) ve MUTLAK URL'dir; segment sunuculari
//      X-Sp'siz bile acik (canli dogrulandi, surum 1.0.5).
//   6a. X-SP TEK KULLANIMLIK (canli dogrulandi): ayni X-Sp basligiyla IKINCI
//      playlist istegi KALICI olarak 404 doner (dakikalar sonra da denendi):
//        master(X-Sp1) -> varyant(X-Sp1) = 404;  varyant(X-Sp2 taze) = 200;
//        ayni varyanti X-Sp1 ile tekrar okumak = 404; X-Sp'siz okuma = 404
//        (isitilmis token bile kanit ister).
//      Bu yuzden oynaticiya MASTER URL verilemez: oynatici master'i
//      okuduktan sonra varyanti ayni X-Sp ile ister ve 404 yer (surum
//      1.0.3'un oynatici 404'u bu yuzdendi). DOGRU AKIS: her varyant
//      (medya playlist) URL'si scraper tarafindan TAZE X-Sp ile bir
//      kez dogrulanir ve oynaticiya kendi X-Sp'siyle sunulur. Oynatici
//      medya playlist'ini bir kez okur, segmentler (X-Sp'siz acik)
//      sorunsuz akar. Kanit yakan oynatici durumlarina karsi her varyant
//      ayrica "(yedek)" girdiyle kendi taze X-Sp'siyle sunulur (1.0.6).
//   6b. SES YAPISI: SetPlay varyantlarinin TS segmentleri MUXED (H.264 +
//      AAC, ffprobe dogrulandı) — varyant akisi seslidir. Master'da AUDIO
//      grubu olan (fastplay) akislarda varyant sessiz olabilir; bu durumda
//      master URL + taze X-Sp verilir (en iyi cabalar modu).
//   6c. N TAZEZLIK PENCERESI (1.0.6, aralikli 404'un kok nedeni — canli
//      olcum 2026-12): sunucu n degerini ISTEK ANINDA kontrol eder:
//        n = simdi - 15 -> 200;  n = simdi - 20 -> 404;
//        n = simdi + 20 -> 200;  n = simdi + 25 -> 404.
//      Yani gecerli aralik yaklasik [simdi - 15, simdi + 20]. Tarayicida
//      SPG kutuphanesi her istekte n'i yeniden hesapladigi icin tarayici
//      hep gecerlidir; oynatici ise SABIT baslik gonderir. 1.0.2-1.0.5'te
//      n=spT baglanip kaliyordu: scrape ile oynatma arasindaki gecikme
//      pencereyi astiginda oynatici 404 aliyordu. 1.0.6'da oynatici
//      icin n, sunum anindan XSP_PLAYER_MARGIN (15 sn) ileri tarihlenir
//      -> sabit X-Sp getStreams sonrasi ~35 sn gecerli. Daha gec
//      oynatmalarda akis listesi yeniden yuklenmelidir.
//   6. VERIFY TOKEN OMRU: master.txt URL'sindeki verify=<epoch>- parametresi
//      ~11 saat gecerlidir; suresi dolan token 404/410 dondurur. Scraper her
//      getStreams cagrisinda zinciri taze cozer; ayrica bayat token (404/410)
//      algilanirsa ajax -> embed -> fastplay zinciri bir kez daha tazelenip
//      yeni tokenla yeniden denenir (surum 1.0.1, --server proxy mantigi).
//
// ESLESME KORUMASI (kaynak karisikligi):
//   - Arama sonucu ilk kart yerine EN IYI aday secilir.
//   - Kart yili ile hedef yil farki 1 yildan fazlaysa aday tamamen elenir.
//   - Yil farki tam 1 olan adaylarda yalnizca birebir ad eslesmesi kabul edilir.
//   - Uzun ortak on ek yalnizca birebir yil eslesmesinde kabul edilir.
//   - Hicbir aday emin sekilde eslesmezse null doner (akis vermemek iyidir).
//
// Nuvio sozlesmesi: module.exports = { getStreams }
//   getStreams(id, mediaType, season, episode) -> Promise<[{name,title,url,quality,size,headers,subtitles}]>
//   id: TMDB id (sayi) veya IMDB id ("tt1234567") | mediaType: "movie" | "tv"
//
// NOTLAR
//   - Tum regex desenleri new RegExp('...') string biciminde kurulur; nokta [.] ve rakam
//     [0-9] biciminde yazilir. Boylece kaynak dosya icerisinde backslash karakteri yoktur.
//   - Hermes ortaminda Buffer/atob garanti degildir; base64 cozumu saf JS ile yazilmistir.
//   - async/await YOK — tamami Promise zinciridir (Hermes uyumu icin).
// ==========================================================================================
'use strict';

var SITE = 'https://www.fullhdfilmizle.fit';

var USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

var TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
var TMDB_BASE_URL = 'https://api.themoviedb.org/3';
var CINEMETA_URL = 'https://v3-cinemeta.strem.io/meta/';

// Yardimci karakter sabitleri (kacis kullanimini onlemek icin)
var DQ = String.fromCharCode(34);   // cift tirnak
var APOS = String.fromCharCode(39); // tek tirnak
var NL = String.fromCharCode(10);   // satir sonu
var CR = String.fromCharCode(13);   // satir basi
var TAB = String.fromCharCode(9);   // tab
var WS = ' ' + NL + CR + TAB;       // bosluk sinifi icerigi
var WSCLASS = '[' + WS + ']';       // regex bosluk sinifi

// ==========================================================================================
// 0) Metin yardimcilari
// ==========================================================================================

function decodeEntities(s) {
  var out = String(s || '');
  var pairs = [
    ['&nbsp;', ' '], ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'],
    ['&quot;', DQ], ['&#39;', APOS], ['&#039;', APOS],
    ['&rsquo;', String.fromCharCode(8217)], ['&lsquo;', String.fromCharCode(8216)],
    ['&mdash;', String.fromCharCode(8212)], ['&ndash;', String.fromCharCode(8211)],
    ['&hellip;', String.fromCharCode(8230)],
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
  var brRe = new RegExp('<br[^>]*>', 'gi');
  t = t.replace(brRe, ' ');
  var blockRe = new RegExp('</(p|div|li|h[1-6]|tr)>', 'gi');
  t = t.replace(blockRe, ' ');
  var tagRe = new RegExp('<[^>]+>', 'g');
  t = t.replace(tagRe, ' ');
  return decodeEntities(t.replace(new RegExp('[' + WS + ']+', 'g'), ' ')).trim();
}

function clean(s) {
  return stripTags(s).replace(new RegExp('[' + WS + ']+', 'g'), ' ').trim();
}

function toInt(v) {
  var n = parseInt(String(v || '').replace(/[^0-9-]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

/** Iki bayt dizisini donguksel XOR ile birlestirip latin1 metin doner. */
function xorBytes(a, b) {
  var out = '';
  for (var i = 0; i < a.length; i++) {
    out += String.fromCharCode(a[i] ^ (b.length ? b[i % b.length] : 0));
  }
  return out;
}

// ==========================================================================================
// 1) Saf base64 cozucu (Hermes icin Buffer/atob yerine)
// ==========================================================================================

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = {};
(function () {
  for (var i = 0; i < B64_ALPHABET.length; i++) B64_LOOKUP[B64_ALPHABET.charAt(i)] = i;
})();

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

/** SPG.cerceve(A, B) cozumu: base64(A) XOR base64(B) -> '|'- ile ayrilmis URL listesi. */
function spgXor(a64, b64) {
  var A = b64Decode(a64);
  var B = b64Decode(b64);
  var s = xorBytes(A, B);
  var parts = s.split('|');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    if (parts[i]) out.push(parts[i]);
  }
  return out;
}

// ==========================================================================================
// 2) X-Sp kanit header'i (SPG scriptindeki formulun birebir aynisi)
// ==========================================================================================

function fnv1a(str) {
  var h = 0x811c9dc5; // 2166136261
  for (var i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0; // 16777619
  }
  return h.toString(16);
}

/**
 * X-Sp kanit basligi (surum 1.0.6):
 *   X-Sp = <n>.<rastgele36>.<fnv1a(sp + '|' + n + '|' + r)>
 * n = spT + (embed sayfasi indirilinceye kadar gecen saniye) + ileri tarih payi.
 * Sunucu n'i ISTEK ANINDA tazelik penceresine sokar (2026-12 canli olcum:
 * gecmis ~15 sn, gelecek ~20 sn; pencere disinda 404). SPG kutuphanesi
 * tarayicida her istekte n'i yeniden hesapladigi icin tarayici hep gecerlidir;
 * oynatici ise sabit baslik gonderir. Bu yuzden oynatici icin n, akisin
 * oynaticiya sunuldugu andan XSP_PLAYER_MARGIN sn ileri tarihlenir: boylece
 * sabit X-Sp, getStreams sonrasi ~35 sn boyunca gecerli kalir.
 * (1.0.2-1.0.5'te n=spT baglanip kalirdi; scrape ile oynatma arasindaki
 * gecikmede n bayatlar ve oynatici 404 alirdi — aralikli 404'un kok nedeni.)
 */
var XSP_PLAYER_MARGIN = 15;

function makeXSp(sp, nStr) {
  var r = Math.floor(Math.random() * 2176782336).toString(36);
  return nStr + '.' + r + '.' + fnv1a(sp + '|' + nStr + '|' + r);
}

/** Istek anindaki n degeri: spT + embed'den bu yana gecen saniye + ileri tarih payi. */
function xspN(spg, marginSec) {
  var elapsed = (spg && spg.embedAt) ? Math.floor((Date.now() - spg.embedAt) / 1000) : 0;
  var base = (spg && spg.spT) ? spg.spT : 0;
  return String(base + elapsed + (marginSec || 0));
}

// ==========================================================================================
// 3) Ag katmani (throttle + yeniden deneme)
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

function siteGet(url, options, attemptNo) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    return fetch(url, {
      method: opts.method || 'GET',
      headers: Object.assign({
        'User-Agent': USER_AGENT,
        'Accept': opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Referer': opts.referer || SITE + '/',
      }, opts.extraHeaders || {}),
      body: opts.body,
    }).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body, url: url };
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

/** admin-ajax POST cagrisi (form-urlencoded, X-Requested-With zorunlu). */
function postAjax(ajaxUrl, payload, referer) {
  var parts = [];
  for (var k in payload) {
    if (typeof payload[k] !== 'undefined' && payload[k] !== null) {
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(payload[k])));
    }
  }
  return siteGet(ajaxUrl, {
    method: 'POST',
    accept: 'application/json, text/javascript, */*; q=0.01',
    extraHeaders: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: parts.join('&'),
    referer: referer,
  }).then(function (r) {
    try {
      return JSON.parse(r.body);
    } catch (e) {
      return { success: false, raw: r.body };
    }
  });
}

// ==========================================================================================
// 4) HTML cozumleme: arama kartlari + videoAjax + kaynak sekmeleri
// ==========================================================================================

/** Listeleme/arama sayfalarindaki film kartlarini (movie-box) cozer. */
function parseMovieBoxes(html, pageUrl) {
  var boxes = [];
  var openRe = new RegExp('<div[^>]*class[=][ ]*[' + DQ + '][^' + DQ + ']*movie-box[^' + DQ + ']*[' + DQ + '][^>]*>', 'gi');
  var starts = [];
  var m;
  while ((m = openRe.exec(html)) !== null) {
    starts.push({ start: m.index + m[0].length, tag: m[0] });
  }
  for (var i = 0; i < starts.length; i++) {
    var end = i + 1 < starts.length ? starts[i + 1].start - starts[i + 1].tag.length : html.length;
    var chunk = html.substring(starts[i].start, end).substring(0, 2500);

    var urlM = (new RegExp('href[=][' + DQ + '](https?[:][/][/][^' + DQ + ']+)[' + DQ + ']', 'i')).exec(chunk);
    var titleM = (new RegExp('class[=][' + DQ + ']film-ismi[' + DQ + '][^]*?<a[^>]*>([^<]+)<', 'i')).exec(chunk)
              || (new RegExp('alt[=][' + DQ + ']([^' + DQ + ']+)[' + DQ + ']', 'i')).exec(chunk);
    var yearM = (new RegExp('fa-calendar-alt[' + DQ + ']></i>[ ]*([0-9]{4})', 'i')).exec(chunk);
    var imdbM = (new RegExp('fa-star[' + DQ + ']></i>[ ]*([0-9][.][0-9])', 'i')).exec(chunk);
    var posterM = (new RegExp('data-src[=][' + DQ + ']([^' + DQ + ']+)[' + DQ + ']', 'i')).exec(chunk)
               || (new RegExp('src[=][' + DQ + '](https?[^' + DQ + ']+[.](?:jpe?g|png|webp))[' + DQ + ']', 'i')).exec(chunk);
    var epM = (new RegExp('class[=][' + DQ + ']bolum-ismi[' + DQ + '][^>]*>[ ]*([^<]+)', 'i')).exec(chunk);

    if (!urlM && !titleM) continue;
    boxes.push({
      title: titleM ? decodeEntities(titleM[1]) : null,
      url: urlM ? decodeEntities(urlM[1]) : null,
      year: yearM ? parseInt(yearM[1], 10) : null,
      imdbRating: imdbM ? parseFloat(imdbM[1]) : null,
      poster: posterM ? posterM[1] : null,
      originalTitle: epM ? decodeEntities(epM[1]) : null,
      isEpisode: chunk.indexOf('inepisode') !== -1,
      fromList: pageUrl || null,
    });
  }
  return boxes;
}

/** Sayfadan window.videoAjax ayarlarini (ajaxurl + nonce) ceker. */
function extractVideoAjax(html) {
  var ajaxRe = new RegExp('window[.]videoAjax[' + WS + ']*[=][' + WS + ']*[{][^}]*ajaxurl:[ ' + WS + APOS + ']*[' + APOS + ']([^' + APOS + ']+)[' + APOS + ']', 'i');
  var nonceRe = new RegExp('nonce:[ ' + WS + APOS + ']*[' + APOS + ']([^' + APOS + ']+)[' + APOS + ']', 'i');
  var a = ajaxRe.exec(html);
  var n = nonceRe.exec(html);
  return {
    ajaxurl: a ? decodeEntities(a[1]) : null,
    nonce: n ? n[1] : null,
  };
}

/** Sayfadan kaynak sekmelerini cozer: onclick="Change_Source('<postPart>','<player>','<partKey>')".
 *  Surum 1.0.4: ucuncu arguman (partKey / dil secimi) artik zorunlu veri; ayni
 *  postPart+player cifti farkli partKey'lerle birden fazla kez gelebilir
 *  (turkcedublaj + turkcealtyazi) — her biri ayri kaynak olarak tutulur. */
function parsePlayerTabs(html) {
  var tabs = [];
  var seen = {};
  var re = new RegExp('Change_Source[(' + '][' + APOS + ']([0-9]+)[' + APOS + '][,][' + WS + ']*[' + APOS + ']([^' + APOS + ']*)[' + APOS + ']([' + WS + ']*[,][' + WS + ']*[' + APOS + ']([^' + APOS + ']*)[' + APOS + '])?', 'g');
  var m;
  while ((m = re.exec(html)) !== null) {
    var partKey = m[4] || '';
    var key = m[1] + '::' + m[2] + '::' + partKey;
    if (seen[key]) continue;
    seen[key] = true;
    tabs.push({ postPart: parseInt(m[1], 10), player: m[2], partKey: partKey });
  }
  if (!tabs.length) {
    // yedek: data-part bloklari + dilv sekmeleri
    var partRe = new RegExp('<div class[=][' + DQ + ']sources[' + DQ + '] data-part[=][' + DQ + ']([0-9]+)[' + DQ + ']', 'g');
    var pm = partRe.exec(html);
    if (pm) {
      var nameRe = new RegExp('<span class[=][' + DQ + ']dilv[^' + DQ + ']*[' + DQ + '][^>]*title[=][' + DQ + ']([^' + DQ + ']+)[' + DQ + ']', 'g');
      var nm;
      while ((nm = nameRe.exec(html)) !== null) {
        var k2 = pm[1] + '::' + nm[1];
        if (!seen[k2]) { seen[k2] = true; tabs.push({ postPart: parseInt(pm[1], 10), player: nm[1] }); }
      }
    }
  }
  return tabs;
}

// ==========================================================================================
// 5) Video zinciri: admin-ajax -> embed -> SPG XOR -> FSP -> HLS manifest
// ==========================================================================================

/** 2. adim: admin-ajax uzerinden embed URL'si.
 *  Surum 1.0.4: part_key artik sekmenin partKey degeri (turkcedublaj vb.);
 *  bos part_key sunucuda "Video not found" dondurur. */
function getEmbedUrl(ajax, tab, referer) {
  return postAjax(ajax.ajaxurl, {
    action: 'get_video_url',
    nonce: ajax.nonce,
    post_id: tab.postPart,
    player_name: tab.player,
    part_key: tab.partKey || '',
  }, referer).then(function (j) {
    if (j && j.success && j.data && j.data.url) return { embedUrl: j.data.url };
    return { error: 'ajax basarisiz' };
  }).catch(function (e) {
    return { error: (e && e.message) ? e.message : String(e) };
  });
}

function parseFspConfig(html) {
  // Surum 1.0.4: SetPlay artik oynatici sayfasini kendisi barindiriyor —
  // window.FSP yerine window.STP blogu (stream: 'manifest.php?t=...', goreli yol,
  // setplay origin'i uzerinden cozulur; type alan YOK, tracks dizi ayni bicim).
  // Eski FSP blogu da desteklenmeye devam eder (fastplay.mom yedek zinciri).
  // FSP/STP blogu '\n};' ile kapanir; blok icindeki yorumlar { } icerdiginden
  // tembel eslesme ilk } 'de kesilir (surum 1.0.2: kapanis '\n};' zorunlu).
  var re = new RegExp('window[.](?:FSP|STP)[' + WS + ']*[=][' + WS + ']*([{][^]*?[' + NL + '][}])', 'i');
  var m = re.exec(html);
  if (!m) return null;
  var raw = m[1];
  var cfg = { stream: null, type: null, tracks: [] };
  var streamRe = new RegExp('stream:[ ' + WS + DQ + ']*[' + DQ + ']([^' + DQ + ']*)[' + DQ + ']', 'i');
  var typeRe = new RegExp('type:[ ' + WS + DQ + ']*[' + DQ + ']([^' + DQ + ']*)[' + DQ + ']', 'i');
  // tracks dizisi duz nesnelerden olusur; ilk ']' + ',' + yeni satir dizinin sonudur.
  // DIKKAT: literal [ ve ] karakterleri '[[]' / '[^]*?' biciminde KULLANILMAZ —
  // '[[^]*?]' JS tarafindan '[ ve ^ karakterlerinden olusan sinif *? ]' olarak
  // yanlis parse edilir (surum 1.0.2: kanitlanmis \\[\\s\\S]*?\\] deseni kullanilir).
  var tracksRe = new RegExp('tracks\\s*:\\s*(\\[[\\s\\S]*?\\])\\s*,\\s*\\n', 'i');
  var sm = streamRe.exec(raw);
  var tm = typeRe.exec(raw);
  if (sm) cfg.stream = sm[1];
  if (tm) cfg.type = tm[1];
  var trm = tracksRe.exec(raw);
  if (trm) {
    try {
      var arr = JSON.parse(trm[1]);
      if (arr && typeof arr.length === 'number') cfg.tracks = arr;
    } catch (e) { /* tracks opsiyonel */ }
  }
  return cfg;
}

function extractSpgFrames(html) {
  var frames = [];
  var re = new RegExp('SPG[.]cerceve[(' + '][' + WS + ']*[' + DQ + '][^' + DQ + ']*[' + DQ + '][' + WS + ']*[,][' + WS + ']*[' + DQ + ']([^' + DQ + ']+)[' + DQ + '][' + WS + ']*[,][' + WS + ']*[' + DQ + ']([^' + DQ + ']+)[' + DQ + '][' + WS + ']*[)]', 'g');
  var m;
  while ((m = re.exec(html)) !== null) {
    try {
      var urls = spgXor(m[1], m[2]);
      for (var i = 0; i < urls.length; i++) frames.push(urls[i]);
    } catch (e) { /* bozuk frame atlanir */ }
  }
  return frames;
}

function extractSpgConfig(html) {
  var re = new RegExp('window[.]SPG_A[' + WS + ']*[=][' + WS + ']*([{][^}]*})', 'i');
  var m = re.exec(html);
  if (!m) return null;
  try {
    var cfg = JSON.parse(m[1]);
    // embedAt: n tazelik hesabi icin sayfanin indirildigi an (surum 1.0.6)
    return { sp: cfg.sp || null, spT: cfg.spT || null, embedAt: Date.now() };
  } catch (e) {
    return null;
  }
}

/**
 * verify=<epoch>- tokeninin kalan omrunu hesaplar.
 * FASTPLAY KURALI: manifest URL'sindeki verify tokeni ~11 saat gecerli; suresi
 * dolan token 404/410 dondurur. Bu bilgiyle bayat token tazeleme tetiklenir.
 */
function verifyTokenInfo(manifestUrl) {
  var m = /verify=(\d+)-/.exec(String(manifestUrl || ''));
  if (!m) return null;
  var exp = parseInt(m[1], 10);
  if (!exp) return null;
  var now = Math.floor(Date.now() / 1000);
  return { expiresEpoch: exp, secondsLeft: exp - now, expired: (exp - now) < 0 };
}

/** Manifest'i X-Sp kanit basligi ile ceker ve master playlist olarak cozumler. */
function fetchManifest(manifestUrl, refererUrl, spg) {
  // yeni scraper dogrulamasi: master icin Referer fastplay kok dizini, Origin ayni origin
  var origin = refererUrl ? refererUrl.split('/').slice(0, 3).join('/') : 'https://fastplay.mom';
  var headers = {
    'Referer': origin + '/',
    'Origin': origin,
  };
  if (spg && spg.sp) headers['X-Sp'] = makeXSp(spg.sp, xspN(spg, 0));
  return siteGet(manifestUrl, {
    accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
    referer: origin + '/',
    extraHeaders: headers,
  }).then(function (r) {
    var out = { url: manifestUrl, status: r.status, variants: [], subtitles: [], audio: [], isMaster: false, isMedia: false };
    out.verify = verifyTokenInfo(manifestUrl);
    if (r.status !== 200) {
      out.error = 'Manifest HTTP ' + r.status;
      return out;
    }
    var text = String(r.body || '');
    if (text.indexOf('#EXTM3U') === -1) {
      out.error = 'Manifest icerigi HLS degil';
      out.preview = text.substring(0, 120);
      return out;
    }
    out.isMedia = text.indexOf('#EXTINF') !== -1;
    var parsed = parseMasterPlaylist(manifestUrl, text);
    parsed.verify = out.verify;
    parsed.isMedia = out.isMedia;
    return parsed;
  });
}

/**
 * Surum 1.0.5: Playlist'i TAZE X-Sp ile ceker ve turunu belirler.
 * X-Sp tek kullanimlik oldugu icin her cagri kendi yeni r degerini uretir;
 * oynaticiya verilecek medya playlist URL'si burada bir kez dogrulanir.
 */
function fetchPlaylistKind(url, refererOrigin, spg) {
  var headers = {
    'Referer': refererOrigin + '/',
    'Origin': refererOrigin,
  };
  if (spg && spg.sp) headers['X-Sp'] = makeXSp(spg.sp, xspN(spg, 0));
  return siteGet(url, {
    accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*',
    referer: refererOrigin + '/',
    extraHeaders: headers,
  }).then(function (r) {
    var text = String(r.body || '');
    return {
      url: url,
      status: r.status,
      text: text,
      isMedia: text.indexOf('#EXTINF') !== -1,
      isMaster: text.indexOf('#EXT-X-STREAM-INF') !== -1,
    };
  });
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

function parseMasterPlaylist(url, text) {
  var result = { url: url, status: 200, isMaster: false, variants: [], subtitles: [], audio: [] };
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
        url: a.URI || null,
      };
      if (track.type === 'SUBTITLES' || track.type === 'CLOSED-CAPTIONS') result.subtitles.push(track);
      else if (track.type === 'AUDIO') result.audio.push(track);
      continue;
    }
    if (line.charAt(0) === '#') continue;
    if (pending) {
      var resParts = pending.RESOLUTION ? pending.RESOLUTION.split('x') : [];
      result.variants.push({
        url: line,
        bandwidth: toInt(pending.BANDWIDTH),
        resolution: pending.RESOLUTION || null,
        height: resParts[1] ? toInt(resParts[1]) : null,
      });
      pending = null;
    }
  }
  result.isMaster = result.variants.length > 0;
  result.variants.sort(function (x, y) { return (y.height || 0) - (x.height || 0); });
  return result;
}

/**
 * 3-5. adim: embed sayfasini (ve gerekiyorsa gizli iframe'leri) cozumler.
 * Dondurur: { videoPage, fsp, spg, manifest }
 */
function resolveEmbed(embedUrl, referer, depth) {
  var d = depth || 0;
  return getPage(embedUrl, { referer: referer || SITE + '/' }).then(function (html) {
    var fsp = parseFspConfig(html);
    var spg = extractSpgConfig(html);

    if (fsp && fsp.stream) {
      var manifestUrl = (fsp.stream.indexOf('http://') === 0 || fsp.stream.indexOf('https://') === 0) ? fsp.stream : null;
      if (!manifestUrl) {
        // Surum 1.0.5: goreli yol EMBED SAYFASININ DIZININE gore cozulur.
        // SetPlay oynaticisi /player/?t=... adresinde; STP.stream =
        // 'manifest.php?t=...' oynatici tarafindan sayfa dizinine gore
        // istenir -> https://setplay.sbs/player/manifest.php?t=...
        // (Origin kokune cozum 404 verir: nginx manifest.php'yi kokte
        // sunmuyor, /player/ dizininde sunuyor — surum 1.0.3'in hatasi.)
        try {
          if (fsp.stream.charAt(0) === '/') {
            manifestUrl = embedUrl.split('/').slice(0, 3).join('/') + fsp.stream;
          } else {
            manifestUrl = embedUrl.substring(0, embedUrl.lastIndexOf('/') + 1) + fsp.stream;
          }
        } catch (e) { manifestUrl = null; }
      }
      return fetchManifest(manifestUrl, embedUrl, spg).then(function (manifest) {
        return { embedUrl: embedUrl, videoPage: embedUrl, fsp: fsp, spg: spg, manifest: manifest };
      });
    }

    // setplay gibi sarmalayicilar: gizli iframe -> gercek oynatici sayfasi
    var frames = extractSpgFrames(html);
    if (frames.length && d < 3) {
      var attempt = function (idx) {
        if (idx >= Math.min(frames.length, 2)) {
          return { embedUrl: embedUrl, videoPage: null, fsp: null, spg: spg, manifest: null, error: 'FSP config bulunamadi' };
        }
        var frame = frames[idx];
        if (frame.indexOf('http') !== 0) return attempt(idx + 1);
        return resolveEmbed(frame, embedUrl, d + 1).then(function (inner) {
          if (inner.fsp && inner.fsp.stream) return inner;
          return attempt(idx + 1);
        });
      };
      return attempt(0);
    }

    return { embedUrl: embedUrl, videoPage: null, fsp: null, spg: spg, manifest: null, error: 'FSP config ve gizli iframe bulunamadi' };
  }).catch(function (e) {
    return { embedUrl: embedUrl, videoPage: null, fsp: null, spg: null, manifest: null, error: (e && e.message) ? e.message : String(e) };
  });
}

// ==========================================================================================
// 6) TMDB / Cinemeta meta cozumleme
// ==========================================================================================

function fetchTmdbMeta(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/' + type + '/' + id + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&append_to_response=external_ids';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB HTTP ' + r.status + ': ' + id);
    var j = JSON.parse(r.body);
    var names = [j.name || j.title];
    if (j.original_name) names.push(j.original_name);
    if (j.original_title) names.push(j.original_title);
    var date = j.first_air_date || j.release_date || '';
    return {
      name: j.name || j.title || '',
      names: names,
      year: parseInt(String(date).substring(0, 4), 10) || null,
      imdbId: (j.external_ids && j.external_ids.imdb_id) || null,
      type: type,
    };
  });
}

/** IMDb id'yi TMDB find uci ile TMDB kimligine cevirir (Cinemeta kaydi yoksa yedek). */
function fetchTmdbMetaByImdb(imdbId, mediaType) {
  var url = TMDB_BASE_URL + '/find/' + imdbId + '?api_key=' + TMDB_API_KEY + '&external_source=imdb_id';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) throw new Error('TMDB find HTTP ' + r.status + ': ' + imdbId);
    var j = JSON.parse(r.body);
    var hit = (j.movie_results && j.movie_results[0]) || (j.tv_results && j.tv_results[0]) || null;
    if (!hit) throw new Error('TMDB find bos: ' + imdbId);
    return fetchTmdbMeta(hit.id, mediaType);
  });
}

function fetchCinemetaMeta(id, mediaType) {
  var types = mediaType === 'movie' ? ['movie', 'series'] : ['series', 'movie'];
  var idx = 0;
  function tryType() {
    if (idx >= types.length) return fetchTmdbMetaByImdb(id, mediaType);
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
        name: meta.name || '',
        names: names,
        year: meta.releaseInfo ? parseInt(String(meta.releaseInfo).substring(0, 4), 10) || null : null,
        imdbId: id,
        type: types[0] === 'movie' ? 'movie' : 'tv',
      };
    });
  }
  return tryType();
}

// ==========================================================================================
// 7) Eslesme (kaynak karisikligi korumali)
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

function commonPrefixLen(a, b) {
  var n = Math.min(a.length, b.length);
  var p = 0;
  while (p < n && a.charAt(p) === b.charAt(p)) p++;
  return p;
}

/**
 * Arama kartlari icinden en iyi eslesmeyi secer (yil kapili).
 *  - Yil farki > 1 olan aday tamamen elenir.
 *  - Yil farki tam 1 olan adaylarda yalnizca birebir ad eslesmesi kabul edilir.
 *  - >= 10 karakter ortak on ek yalnizca birebir yil eslesmesinde kabul edilir.
 *  - Emin eslesme yoksa null doner (yanlis icrik oynatmaktan iyidir).
 */
/** Kart URL'sindeki slug'i normalize eder: /moana-izle-1/ -> 'moana'; /mad-max-fury-road/ -> 'madmaxfuryroad'. */
function slugOfCard(url) {
  var s = String(url || '').replace(/^https?:\/\/[^/]+/, '');
  var tokens = s.split(/[^a-z0-9]+/);
  var kept = [];
  var stopWords = ['izle', 'full', 'hd', 'tek', 'parca', 'izle1', 'film', 'online', 'hdizle'];
  for (var i = 0; i < tokens.length; i++) {
    var t = tokens[i];
    if (!t) continue;
    if (stopWords.indexOf(t) !== -1) continue;
    if (/^(19|20)[0-9]{2}$/.test(t)) continue; // yil token'i
    if (/^[0-9]+$/.test(t)) continue;          // sira numarasi token'i
    kept.push(t);
  }
  return kept.join('');
}

function pickBestCard(cards, names, year) {
  var best = null;
  var bestScore = 0;
  for (var i = 0; i < (cards || []).length; i++) {
    var card = cards[i];
    if (!card || !card.title || !card.url) continue;

    var cardYear = parseInt(card.year, 10);
    var yearKnown = !isNaN(cardYear) && !!year;
    if (yearKnown && Math.abs(cardYear - year) > 1) continue; // yil farki > 1: elenir

    var nameScore = 0;
    var cardNorm = normalizeForCompare(card.title);
    // bolum kartlarinda orijinal ad da kontrol edilir
    var extraNorms = [];
    if (card.originalTitle && card.originalTitle !== card.title) {
      extraNorms.push(normalizeForCompare(card.originalTitle));
    }
    // URL slug'i ayri bir kimlik sinyalidir (Turkce ceviri basliklardan bagimsiz)
    var slugNorm = slugOfCard(card.url);
    if (slugNorm && slugNorm !== cardNorm) extraNorms.push(slugNorm);
    for (var j = 0; j < names.length; j++) {
      if (!names[j]) continue;
      var nb = normalizeForCompare(names[j]);
      var targets = [cardNorm].concat(extraNorms);
      for (var t = 0; t < targets.length; t++) {
        var itNorm = targets[t];
        if (!itNorm) continue;
        var eq = itNorm === nb;
        var pfxOk = commonPrefixLen(itNorm, nb) >= 10 && (!yearKnown || cardYear === year);
        // yil farki tam 1 ise gevsek (dice) eslesme kullanilmaz
        var sim = (yearKnown && cardYear !== year) ? 0 : diceSimilarity(card.title, names[j]);
        var cand;
        if (eq) cand = 85;
        else if (pfxOk) cand = Math.max(75, sim * 0.85);
        else cand = sim * 0.85;
        // slug birebir eslesmesi: bagimsiz kimlik sinyali (Turkce baslik cevirilerinden etkilenmez)
        if (itNorm === slugNorm) cand = Math.max(cand, 85);
        if (cand > nameScore) nameScore = cand;
      }
    }

    var score = nameScore;
    if (yearKnown) score += (cardYear === year) ? 20 : 10; // +-1 yalnizca birebir ad eslesmesinde buraya gelir

    if (score > bestScore) {
      bestScore = score;
      best = card;
    }
  }
  return bestScore >= 60 ? best : null;
}

/** Site aramasi: /?s=<terim> (movie-box kartlari). */
function searchSite(query) {
  var q = String(query || '').trim();
  if (!q) return Promise.resolve([]);
  return getPage(SITE + '/?s=' + encodeURIComponent(q)).then(function (html) {
    return parseMovieBoxes(html, SITE + '/?s=' + encodeURIComponent(q));
  }).catch(function () {
    return [];
  });
}

/** Arama terimi adaylari: tam ad + ASCII katlanmis ad + en uzun sozcuk. */
function queryVariants(name) {
  var out = [];
  var push = function (q) {
    q = String(q || '').trim();
    if (q && out.indexOf(q) === -1) out.push(q);
  };
  push(name);
  push(normalizeTitle(name).replace(/[^a-z0-9 ]+/gi, ' ').replace(new RegExp('[' + WS + ']+', 'g'), ' ').trim());
  var words = normalizeTitle(name).split(/[^a-z0-9]+/).filter(function (w) { return w.length >= 4; });
  words.sort(function (a, b) { return b.length - a.length; });
  if (words[0]) push(words[0]);
  return out;
}

/** TMDB/IMDB kimligini FullHDFilm arama kartina cevirir. */
function resolveSiteCard(id, mediaType) {
  var isImdb = typeof id === 'string' && id.indexOf('tt') === 0;
  var metaTask = isImdb
    ? fetchCinemetaMeta(id, mediaType || 'tv')
    : fetchTmdbMeta(id, mediaType || 'tv');

  return metaTask.then(function (meta) {
    var names = [];
    for (var i = 0; i < meta.names.length; i++) {
      if (meta.names[i]) names.push(meta.names[i]);
    }
    if (!names.length) throw new Error('Baslik adi bulunamadi (id: ' + id + ')');

    var queries = [];
    for (var n = 0; n < names.length && queries.length < 4; n++) {
      var vs = queryVariants(names[n]);
      for (var v = 0; v < vs.length; v++) {
        if (queries.indexOf(vs[v]) === -1) queries.push(vs[v]);
      }
    }

    var idx = 0;
    var firstResults = null;
    function tryNext() {
      if (idx >= queries.length) return null;
      var q = queries[idx++];
      return searchSite(q).then(function (cards) {
        if (!firstResults) firstResults = cards;
        var match = pickBestCard(cards, names, meta.year);
        if (match) return match;
        return tryNext();
      });
    }

    return tryNext().then(function (match) {
      if (match) return { meta: meta, card: match };
      // son sans: tum sonuclar birlestirilerek tekrar degerlendirilir
      var merged = firstResults || [];
      var fb = pickBestCard(merged, names, meta.year);
      if (!fb) throw new Error('FullHDFilm uzerinde bulunamadi: ' + names.join(' / '));
      return { meta: meta, card: fb };
    });
  });
}

// ==========================================================================================
// 8) Nuvio cikti + getStreams ana girisi
// ==========================================================================================

function makeStream(nameSuffix, url, quality, headers, subtitles, title) {
  return {
    name: '⌜ FullHDFilm ⌟ | ' + nameSuffix,
    title: title || '',
    url: url,
    type: 'hls',
    quality: quality || 'auto',
    size: 'Unknown',
    headers: headers,
    subtitles: subtitles || [],
  };
}

function absoluteUrl(base, rel) {
  if (!rel) return rel;
  if (rel.indexOf('http://') === 0 || rel.indexOf('https://') === 0) return rel;
  if (rel.indexOf('//') === 0) return 'https:' + rel;
  var cut = base.lastIndexOf('/');
  return base.substring(0, cut + 1) + rel;
}

/** Tek bir kaynak sekmesi (player) icin cozum gorevi (bayat tokende zinciri tazeler). */
function tabTask(ajax, tab, pageUrl, logPrefix) {
  return getEmbedUrl(ajax, tab, pageUrl).then(function (emb) {
    if (!emb.embedUrl) return { tab: tab, error: emb.error || 'embed bulunamadi' };
    return resolveEmbed(emb.embedUrl, pageUrl, 0).then(function (res) {
      res.tab = tab;
      // verify tokeni ~11 saatte suresi doluyor: sunucu gercekten reddettiginde
      // (404/410) tum zinciri (ajax -> embed -> fastplay) bir kez tazeleyip
      // yeni tokenla yeniden dener (CLI --server mantigi). NOT: yerel saat
      // sunucu saatinden ileri olabileceginden yalnizca 404/410'a guvenilir;
      // token "saate gore dolmus" olsa bile HTTP 200 donuyorsa token gecerlidir.
      var man = res.manifest;
      var stale = man && (man.status === 404 || man.status === 410);
      if (!stale) return res;
      console.log(logPrefix + ' ' + (tab.player || 'kaynak') + ' manifest reddedildi (HTTP ' +
        (man.status || '?') + ') -> zincir tazeleniyor');
      return getEmbedUrl(ajax, tab, pageUrl).then(function (emb2) {
        if (!emb2.embedUrl) return res;
        return resolveEmbed(emb2.embedUrl, pageUrl, 0).then(function (res2) {
          res2.tab = tab;
          return res2;
        });
      });
    });
  });
}

/**
 * Surum 1.0.5: tek kaynak sekmesinin sonucunu oynaticiya verilecek akislara
 * cevirir. X-Sp tek kullanimlik oldugu icin oynaticiya MASTER URL verilmez:
 * master okunduktan sonra oynatici varyanti ayni X-Sp ile ister ve 404 yer.
 * Bunun yerine her varyant (medya playlist) URL'si burada TAZE X-Sp ile bir
 * kez dogrulanir ve oynaticiya KENDI TAZE X-Sp'siyle sunulur:
 *   oynatici: medya playlist (X-Sp taze, tek okuma) -> segmentler (X-Sp'siz acik)
 * SetPlay varyantlarinin TS segmentleri muxed'dir (H.264 + AAC, ffprobe
 * dogrulandi), yani varyant akisi seslidir. Master'da AUDIO grubu olan
 * (fastplay) akislarda varyant sessiz olabilecegi icin orada master URL +
 * taze X-Sp verilir (en iyi cabalar modu).
 */
function tabResultToStreams(res, idx, mediaTitle, logPrefix) {
  var partLabel = (res.tab && res.tab.partKey) ? ' (' + res.tab.partKey + ')' : '';
  var suffix = 'Kaynak ' + (idx + 1) + (res.tab && res.tab.player ? ': ' + res.tab.player + partLabel : '');

  if (!res.manifest) {
    console.log(logPrefix + ' ' + suffix + ' cozulemedi: ' + (res.error || 'bilinmeyen'));
    return Promise.resolve([]);
  }
  var manifest = res.manifest;
  if (manifest.error) {
    console.log(logPrefix + ' ' + suffix + ' manifest hatasi: ' + manifest.error + ' (olu URL sunulmaz)');
    return Promise.resolve([]);
  }

  var spg = res.spg;
  var vpOrigin = res.videoPage
    ? res.videoPage.split('/').slice(0, 3).join('/')
    : String(manifest.url).split('/').slice(0, 3).join('/');

  // altyazilar: yalnizca FSP tracks (dogrudan .vtt). Master'daki HLS sub
  // izleri (sub~tur) sabit header'la oynaticida 404 alacagi icin verilmez;
  // VTT dosyalari (srv.*.cfd) header'siz bile aciliyor (canli dogrulandi).
  var subs = [];
  var seenSub = {};
  if (res.fsp && res.fsp.tracks) {
    for (var f = 0; f < res.fsp.tracks.length; f++) {
      var tr = res.fsp.tracks[f];
      if (!tr || tr.kind !== 'captions' || !tr.file || seenSub[tr.file]) continue;
      seenSub[tr.file] = true;
      var trLabel = tr.label || 'Altyazi';
      if (tr.forced) trLabel += ' (Zorunlu)';
      var trLang = tr.language || tr.lang || (trLabel.toLowerCase().indexOf('türk') !== -1 ? 'tr' : 'en');
      subs.push({ url: tr.file, lang: trLang, label: trLabel });
    }
  }

  // verify token durumu raporlanir (saat farki olabilir: HTTP 200 donen
  // token pratikte gecerlidir; 404/410'da tabTask zinciri tazeler)
  if (manifest.verify) {
    var hrs = Math.round(manifest.verify.secondsLeft / 360) / 10;
    console.log(logPrefix + ' ' + suffix + ' verify token: ' +
      (manifest.verify.expired
        ? 'yerel saate gore dolmus (' + hrs + ' saat; HTTP 200 ise gecerli)'
        : hrs + ' saat gecerli'));
  }

  /**
   * Bir aday URL icin oynatici header seti (her akis KENDI X-Sp'sini alir).
   * Surum 1.0.6: n, simdi + XSP_PLAYER_MARGIN sn ileri tarihlenir — sunucu
   * n'i istek aninda [simdi-15, simdi+20] penceresine sokar; oynatici sabit
   * baslik gonderdigi icin ileri tarih payi, getStreams sonrasi ~35 sn'lik
   * oynatma gecikmelerini kapsar (aralikli 404 duzeltmesi).
   */
  function playerHeaders() {
    var ph = { 'User-Agent': USER_AGENT, 'Referer': vpOrigin + '/', 'Origin': vpOrigin };
    if (spg && spg.sp) ph['X-Sp'] = makeXSp(spg.sp, xspN(spg, XSP_PLAYER_MARGIN));
    return ph;
  }

  // AUDIO gruplu master (fastplay tarzi): varyantlar sessiz olabilir ->
  // master URL + taze X-Sp verilir (surum 1.0.3 davranisi, en iyi cabalar).
  if (manifest.isMaster && manifest.audio && manifest.audio.length) {
    console.log(logPrefix + ' ' + suffix + ' AUDIO gruplu master: master URL sunuluyor (en iyi cabalar)');
    var q0 = manifest.variants && manifest.variants.length && manifest.variants[0].height
      ? manifest.variants[0].height + 'p' : 'auto';
    return Promise.resolve([makeStream(suffix + ' | HLS | ' + q0, manifest.url, q0, playerHeaders(), subs, mediaTitle)]);
  }

  // Zaten medya playlist (duz akis): dogrudan sun.
  if (manifest.isMedia && (!manifest.variants || !manifest.variants.length)) {
    return Promise.resolve([makeStream(suffix + ' | HLS', manifest.url, 'HLS', playerHeaders(), subs, mediaTitle)]);
  }

  // Varyantlari sirayla dogrula (throttle'lu), medya playlist olanlari topla.
  var variants = manifest.variants || [];
  var maxV = Math.min(variants.length, 2);
  var verified = [];
  var chain = Promise.resolve();
  for (var v = 0; v < maxV; v++) {
    (function (vr) {
      chain = chain.then(function () {
        var vUrl = absoluteUrl(manifest.url, vr.url);
        return fetchPlaylistKind(vUrl, vpOrigin, spg).then(function (pv) {
          if (pv.status === 200 && pv.isMedia) {
            verified.push({ url: vUrl, height: vr.height });
            console.log(logPrefix + ' ' + suffix + ' ' + (vr.height || '?') + 'p varyant dogrulandi (medya playlist)');
            return null;
          }
          if (pv.status === 200 && pv.isMaster) {
            // ic ice master: en iyi alt varyanti bir seviye dene
            var inner = parseMasterPlaylist(vUrl, pv.text);
            if (inner.variants && inner.variants.length) {
              var innerUrl = absoluteUrl(vUrl, inner.variants[0].url);
              return fetchPlaylistKind(innerUrl, vpOrigin, spg).then(function (pv2) {
                if (pv2.status === 200 && pv2.isMedia) {
                  verified.push({ url: innerUrl, height: inner.variants[0].height || vr.height });
                  console.log(logPrefix + ' ' + suffix + ' ' + (vr.height || '?') + 'p ic varyant dogrulandi');
                } else {
                  console.log(logPrefix + ' ' + suffix + ' ic varyant dogrulanamadi (HTTP ' + pv2.status + ')');
                }
              });
            }
            return null;
          }
          console.log(logPrefix + ' ' + suffix + ' ' + (vr.height || '?') + 'p varyant dogrulanamadi (HTTP ' + pv.status + ')');
          return null;
        });
      });
    })(variants[v]);
  }

  return chain.then(function () {
    var streams = [];
    for (var s = 0; s < verified.length; s++) {
      var cand = verified[s];
      var q = cand.height ? cand.height + 'p' : 'HLS';
      // ana akis + yedek: X-Sp tek kullanimlik oldugundan oynatici bir sekilde
      // kaniti yakarsa (preflight/çift okuma) yedek girdinin kendi taze X-Sp'si
      // kullanilabilir. Her iki girdi ayni URL, farkli r degerlidir.
      streams.push(makeStream(suffix + ' | HLS | ' + q, cand.url, q, playerHeaders(), subs, mediaTitle));
      if (streams.length < 4) {
        streams.push(makeStream(suffix + ' | HLS | ' + q + ' (yedek)', cand.url, q, playerHeaders(), subs, mediaTitle));
      }
    }
    if (!streams.length) {
      console.log(logPrefix + ' ' + suffix + ' dogrulanmis varyant yok (akis verilmedi)');
    }
    return streams;
  });
}

/** Sayfada bulunan kaynaklari akislara cevirir. */
function pageToStreams(html, pageUrl, mediaTitle, logPrefix) {
  var ajax = extractVideoAjax(html);
  if (!ajax.ajaxurl || !ajax.nonce) {
    console.log(logPrefix + ' videoAjax bulunamadi (oynatici yok)');
    return Promise.resolve([]);
  }
  var tabs = parsePlayerTabs(html);
  if (!tabs.length) {
    console.log(logPrefix + ' kaynak sekmesi bulunamadi');
    return Promise.resolve([]);
  }

  var tasks = [];
  var maxTabs = Math.min(tabs.length, 3);
  for (var i = 0; i < maxTabs; i++) {
    tasks.push(tabTask(ajax, tabs[i], pageUrl, logPrefix));
  }

  return Promise.all(tasks).then(function (results) {
    var streams = [];
    var chain = Promise.resolve();
    for (var r = 0; r < results.length; r++) {
      (function (res, idx) {
        chain = chain.then(function () {
          return tabResultToStreams(res, idx, mediaTitle, logPrefix).then(function (list) {
            for (var s = 0; s < list.length; s++) streams.push(list[s]);
          });
        });
      })(results[r], r);
    }
    return chain.then(function () {
      return streams;
    });
  });
}

function getMovieStreams(movieUrl, mediaTitle, logPrefix) {
  return getPage(movieUrl, { referer: SITE + '/' }).then(function (html) {
    return pageToStreams(html, movieUrl, mediaTitle, logPrefix);
  });
}

/** Dizi icin: eslesen kart bir bolum sayfasiysa ayni zincir isler. */
function getEpisodeStreams(epUrl, mediaTitle, logPrefix) {
  return getPage(epUrl, { referer: SITE + '/' }).then(function (html) {
    return pageToStreams(html, epUrl, mediaTitle, logPrefix);
  });
}

/** Dizi bolum karti aramasi: "<ad> <e>. bolum" terimleriyle. */
function findEpisodeCard(names, season, episode) {
  var queries = [];
  for (var i = 0; i < names.length && queries.length < 2; i++) {
    queries.push(names[i] + ' ' + episode + '. bolum');
    if (season) queries.push(names[i] + ' ' + season + '. sezon');
  }
  var idx = 0;
  function tryNext() {
    if (idx >= queries.length) return Promise.resolve(null);
    return searchSite(queries[idx++]).then(function (cards) {
      for (var c = 0; c < cards.length; c++) {
        if (cards[c].isEpisode && cards[c].url) return cards[c];
      }
      return tryNext();
    });
  }
  return tryNext();
}

/**
 * getStreams ana girisi.
 * 1) TMDB/IMDB -> FullHDFilm eslesmesi (arama; yil kapili en iyi aday)
 * 2) film: /<slug>/ sayfasindaki kaynak sekmeleri
 * 3) admin-ajax -> embed -> STP/FSP stream -> master (dizin bazli cozum) ->
 *    varyant dogrulamasi (taze X-Sp) -> medya playlist akislari (surum 1.0.5)
 */
function getStreams(id, mediaType, season, episode) {
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[FullHDFilm][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  var wantType = mediaType === 'movie' ? 'movie' : 'tv';

  return resolveSiteCard(id, wantType).then(function (found) {
    var meta = found.meta;
    var card = found.card;
    console.log(logPrefix + ' eslesme { title: ' + card.title + ', yil: ' + card.year + ', url: ' + card.url + ' }');
    var mediaTitle = card.title || '';

    // bolum karti dogrudan eslesiyorsa onu oynat
    if (card.isEpisode && card.url) {
      return getEpisodeStreams(card.url, mediaTitle, logPrefix);
    }

    if (wantType === 'movie') {
      return getMovieStreams(card.url, mediaTitle, logPrefix);
    }

    // tv: once bolum karti ara, yoksa eslesen sayfayi dene
    var names = [];
    for (var i = 0; i < meta.names.length; i++) {
      if (meta.names[i]) names.push(meta.names[i]);
    }
    return findEpisodeCard(names, toInt(season), toInt(episode) || 1).then(function (epCard) {
      if (epCard) {
        console.log(logPrefix + ' bolum karti bulundu: ' + epCard.url);
        return getEpisodeStreams(epCard.url, mediaTitle, logPrefix);
      }
      // seri-film / dizi listesi sayfasi olabilir: bolum kartlarini tara
      return getPage(card.url, { referer: SITE + '/' }).then(function (listHtml) {
        var boxes = parseMovieBoxes(listHtml, card.url);
        var wantEp = toInt(episode) || 1;
        for (var b = 0; b < boxes.length; b++) {
          var t = boxes[b].title || '';
          var numM = (new RegExp('([0-9]+)[.] bolum', 'i')).exec(normalizeTitle(t));
          if (numM && parseInt(numM[1], 10) === wantEp && boxes[b].url) {
            return getEpisodeStreams(boxes[b].url, mediaTitle, logPrefix);
          }
        }
        console.log(logPrefix + ' bolum bulunamadi (site film arsivi agirlikli)');
        return pageToStreams(listHtml, card.url, mediaTitle, logPrefix);
      });
    });
  }).then(function (streams) {
    console.log(logPrefix + ' tamamlandi: ' + (streams ? streams.length : 0) + ' akis');
    return streams || [];
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

// Nuvio yerel scraper sozlesmesi
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getStreams: getStreams };
}

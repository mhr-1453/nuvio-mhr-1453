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

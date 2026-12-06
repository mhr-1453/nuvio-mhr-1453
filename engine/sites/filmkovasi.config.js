// ==========================================================================================
// Filmkovasi (filmkovasi.co) - Nuvio motor site config'i
// ------------------------------------------------------------------------------------------
// Platform: WordPress + filmplus temasi. Sunucu tarafinda render edilir (kolay kazima).
//   Arama    : GET /?s=<ad>            (WP standart; "film-arsivi" sayfasi da var)
//   Detay    : /<slug>-izle[-N]/        (baslikta "Ad (YYYY) Izle | Filmkovasi..." yazar)
//   Oynatici : sayfada <script>atob("base64 JSON dizi")</script> ile iframe src doldurulur.
//              Embed'ler: ok.ru/odnoklassniki.ru (videoembed/<id>) -> motor OK.ru cozucusu
//              HLS master + kademeli MP4 varyantlarini cikarir.
//              Bazi iceriklerde vidsrc.me/embed/movie/<tmdbId> embed'i de vardir; bu zincir
//              icin ayri cozucu gereklidir (ileri surumde eklenecek).
// Not: sitenin kendisi HTML icinde JS ile iframe doldurdugu icin embed'ler b64json
//      cikaricisindan gelir; iframe cikarici yine de acik (bazi sayfalarda direkt gelir).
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

#!/usr/bin/env node
/**
 * =============================================================================
 *  hdfilmdiziizle-scraper.js  —  hdfilmdiziizle.com için tek dosyalık scraper
 * =============================================================================
 *
 *  Site : https://www.hdfilmdiziizle.com/
 *  Motor: WordPress + "playhd" teması + JetEngine (film / dizi / bolum CPT)
 *
 *  ---------------------------------------------------------------------------
 *  TESPİT EDİLEN YAPI (canlı analiz sonucu)
 *  ---------------------------------------------------------------------------
 *  Metadata
 *    - JSON-LD : Movie (film) / TVSeries (dizi), BreadcrumbList, WebSite
 *    - DOM     : .phd-single-title, .phd-single-meta .phd-meta-item,
 *                .phd-genre-tag, .phd-hero-poster / .phd-hero-backdrop
 *    - REST    : /wp-json/wp/v2/{film|dizi|bolum}/{id}
 *                /wp-json/wp/v2/types -> film, dizi, bolum
 *                taksonomi: film_tur, film_yan_tur, film_ulke, film_yil,
 *                           dizi_tur, dizi_yan_tur, oyuncu, yonetmen
 *    - Dizi    : .phd-season-btn[data-season] + a.phd-episode-card
 *
 *  Oynatıcı ("playhd" teması)
 *    #playhd-buttons[data-jet-post-id][data-source-profile]
 *      -> button.playhd-btn[data-source="<kaynak>"] (etiket: .playhd-source-name)
 *    Kaynaklar iki yerden gelir:
 *      1) HTML içinde gömülü butonlar (ufilm_url, web_vidmoly_url, ...)
 *      2) POST admin-ajax.php  action=get_jet_sources&post_id=<id>
 *
 *  Kaynak çözümü
 *    POST https://www.hdfilmdiziizle.com/wp-admin/admin-ajax.php
 *         action=get_source_url & post_id=<id> & source=<kaynak anahtarı>
 *    Yanıt: AES-256-CBC şifreli metin (base64)
 *         key = "0123456789abcdef0123456789abcdef"   (UTF-8, 16 bayt)
 *         iv  = "abcdef9876543210"                   (UTF-8, 16 bayt)
 *    Çözülen metin = iframe src (embed) adresi.
 *    (Tema JS: CryptoJS.AES.decrypt(data, aesKey, {iv:aesIv, mode:CBC}))
 *
 *  Cloudflare
 *    Site "Just a moment!" / Turnstile kullanıyor. İstek zinciri
 *    DIRECT -> TRANSLATE -> ALLOWORIGINS -> CODETABS -> CORSLOL
 *    hata durumunda otomatik sonraki kanala geçer. Kendi cf_clearance
 *    çereziniz varsa HDDI_COOKIE ortam değişkeni ile doğrudan erişilebilir.
 *
 *  ---------------------------------------------------------------------------
 *  CLI
 *  ---------------------------------------------------------------------------
 *      node hdfilmdiziizle-scraper.js search "lucifer"
 *      node hdfilmdiziizle-scraper.js films [--page 1]
 *      node hdfilmdiziizle-scraper.js series [--page 1]
 *      node hdfilmdiziizle-scraper.js detail "<detay-url>"
 *      node hdfilmdiziizle-scraper.js episodes "<dizi-url>"
 *      node hdfilmdiziizle-scraper.js sources "<url>"
 *      node hdfilmdiziizle-scraper.js stream  "<url>" [kaynak-anahtarı]
 *      node hdfilmdiziizle-scraper.js genre "bilim-kurgu"
 *      node hdfilmdiziizle-scraper.js year 2026
 *      node hdfilmdiziizle-scraper.js selfcheck
 *
 *  ---------------------------------------------------------------------------
 *  MODÜL (sıfır bağımlılık, Node >= 16)
 *  ---------------------------------------------------------------------------
 *      const s = require('./hdfilmdiziizle-scraper.js');
 *      const d = await s.getDetail('https://www.hdfilmdiziizle.com/film/.../');
 *      const st = await s.resolveStream(d.url, 'ufilm_url');
 *
 *  Ortam değişkenleri:
 *      HDDI_COOKIE   "cf_clearance=...; ..." (Cloudflare clearance çerezi)
 *      HDDI_CHANNEL  DIRECT|TRANSLATE|ALLOWORIGINS|CODETABS|CORSLOL
 *      HDDI_TIMEOUT  ms (varsayılan 30000)
 * =============================================================================
 */

'use strict';

const https = require('https');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');

/* ===========================================================================
 * 0) SABİTLER
 * ======================================================================== */

const BASE = 'https://www.hdfilmdiziizle.com';
const API_BASE = BASE + '/wp-admin/admin-ajax.php';
const REST_BASE = BASE + '/wp-json/wp/v2';

const AES_KEY = '0123456789abcdef0123456789abcdef'; // 32 bayt -> AES-256
const AES_IV = 'abcdef9876543210';                 // 16 bayt

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
           '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const TIMEOUT = parseInt(process.env.HDDI_TIMEOUT || '30000', 10);

/* ===========================================================================
 * 1) DÜŞÜK SEVİYE HTTP İSTEMCİSİ (bağımlılıksız)
 * ======================================================================== */

function rawRequest(url, opts) {
  opts = opts || {};
  const method = opts.method || 'GET';
  const timeout = opts.timeout || TIMEOUT;
  const redirects = opts.redirects === undefined ? 5 : opts.redirects;

  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('Geçersiz URL: ' + url)); }
    const isHttps = u.protocol === 'https:';
    const lib = isHttps ? https : http;

    const headers = Object.assign({
      'User-Agent': UA,
      'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8',
      'Accept-Encoding': 'gzip, deflate',
      Connection: 'close',
    }, opts.headers || {});

    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: method,
      headers: headers,
      timeout: timeout,
      servername: u.hostname,
    }, (res) => {
      const chunks = [];
      let stream = res;
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      stream.on('data', (c) => chunks.push(c));
      stream.on('error', reject);
      stream.on('end', () => {
        let buf = Buffer.concat(chunks);
        if (enc === 'br') { try { buf = zlib.brotliDecompressSync(buf); } catch (e) {} }
        const text = buf.toString('utf8');
        const location = res.headers.location;
        if (location && res.statusCode >= 300 && res.statusCode < 400 && redirects > 0) {
          const next = new URL(location, u).toString();
          rawRequest(next, Object.assign({}, opts, { redirects: redirects - 1 })).then(resolve, reject);
          return;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: text, url: u.toString() });
      });
    });

    req.on('timeout', function () { req.destroy(new Error('Zaman aşımı: ' + url)); });
    req.on('error', reject);
    if (opts.body) req.write(typeof opts.body === 'string' ? opts.body : String(opts.body));
    req.end();
  });
}

function cookiesFromEnv() {
  const raw = process.env.HDDI_COOKIE || '';
  const jar = {};
  raw.split(';').forEach(function (p) {
    const i = p.indexOf('=');
    if (i > 0) jar[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  });
  return jar;
}
const COOKIE_JAR = cookiesFromEnv();

function siteHeaders(extra) {
  const h = Object.assign({
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  }, extra || {});
  const keys = Object.keys(COOKIE_JAR);
  if (keys.length) {
    h.Cookie = keys.map(function (k) { return k + '=' + COOKIE_JAR[k]; }).join('; ');
  }
  return h;
}

/* ------------------------------ kanal fonksiyonları ----------------------- */

async function fetchDirect(url, opts) {
  opts = opts || {};
  const r = await rawRequest(url, Object.assign({}, opts, { headers: siteHeaders(opts.headers) }));
  return { status: r.status, body: r.body, url: url, channel: 'DIRECT' };
}

function translateUrl(url) {
  const u = new URL(url);
  // Google Translate proxy host bicimi: www-ornek-com.translate.goog
  const host = u.hostname.replace(/\./g, '-');
  const sep = u.search ? '&' : '?';
  return 'https://' + host + '.translate.goog' + u.pathname + u.search +
         sep + '_x_tr_sl=tr&_x_tr_tl=en&_x_tr_hl=en';
}

async function fetchTranslate(url, opts) {
  const r = await rawRequest(translateUrl(url), {
    method: 'GET',
    headers: { Accept: 'text/html,application/xhtml+xml,*/*' },
  });
  return { status: r.status, body: r.body, url: url, channel: 'TRANSLATE' };
}

async function fetchAllOrigins(url, opts) {
  opts = opts || {};
  const r = await rawRequest('https://api.allorigins.win/raw?url=' + encodeURIComponent(url), {
    method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body || null,
  });
  return { status: r.status, body: r.body, url: url, channel: 'ALLOWORIGINS' };
}

async function fetchCodeTabs(url, opts) {
  opts = opts || {};
  const r = await rawRequest('https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(url), {
    method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body || null,
  });
  return { status: r.status, body: r.body, url: url, channel: 'CODETABS' };
}

async function fetchCorsLol(url, opts) {
  opts = opts || {};
  const r = await rawRequest('https://api.cors.lol/?url=' + encodeURIComponent(url), {
    method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body || null,
  });
  return { status: r.status, body: r.body, url: url, channel: 'CORSLOL' };
}

const CHANNELS = {
  DIRECT:       { supportsPost: true,  fetch: fetchDirect },
  TRANSLATE:    { supportsPost: false, fetch: fetchTranslate },
  ALLOWORIGINS: { supportsPost: true,  fetch: fetchAllOrigins },
  CODETABS:     { supportsPost: true,  fetch: fetchCodeTabs },
  CORSLOL:      { supportsPost: true,  fetch: fetchCorsLol },
};

const CHANNEL_ORDER = (process.env.HDDI_CHANNEL
  ? [String(process.env.HDDI_CHANNEL).toUpperCase()]
  : ['DIRECT', 'TRANSLATE', 'ALLOWORIGINS', 'CODETABS', 'CORSLOL'])
  .filter(function (c) { return !!CHANNELS[c]; });

/* ------------------------------ kanal yönlendirme ------------------------- */

const CF_MARKERS = [
  'Just a moment...',
  'Bir dakika lütfen',
  'Attention Required!',
  'cf-browser-verification',
  'challenge-platform',
  '__cf_chl',
  'Checking your browser',
];

function isCloudflareBlock(body, status) {
  if (!body) return true;
  const head = body.slice(0, 4000);
  if (CF_MARKERS.some(function (m) { return head.includes(m); })) return true;
  if (status === 403 || status === 503) return true;
  return false;
}

async function httpGet(url, opts) {
  opts = opts || {};
  const order = opts.channels || CHANNEL_ORDER;
  const tries = opts.tries || 2;
  let lastErr = null;
  const seen = [];
  for (const name of order) {
    const ch = CHANNELS[name];
    if (!ch) continue;
    for (let attempt = 0; attempt < tries; attempt++) {
      try {
        const res = await ch.fetch(url, Object.assign({}, opts, { method: 'GET' }));
        if (res.body) seen.push(res);
        if (res.status >= 200 && res.status < 400 && !isCloudflareBlock(res.body, res.status)) {
          return res;
        }
        lastErr = new Error(name + ' -> HTTP ' + res.status);
      } catch (e) { lastErr = e; }
    }
  }
  // temiz yanıt yoksa CF olmayan en dolu gövdeyi tercih et
  const clean = seen.filter(function (b) { return !isCloudflareBlock(b.body, b.status); });
  if (clean.length) return clean.sort(function (a, b) { return b.body.length - a.body.length; })[0];
  if (seen.length) return seen.sort(function (a, b) { return b.body.length - a.body.length; })[0];
  throw lastErr || new Error('Hiçbir kanal yanıt vermedi: ' + url);
}

async function httpPost(url, body, opts) {
  opts = opts || {};
  const headers = Object.assign({
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: BASE,
    Referer: opts.referer || url,
  }, opts.headers || {});
  const order = (opts.channels || CHANNEL_ORDER).filter(function (c) { return CHANNELS[c].supportsPost; });
  const tries = opts.tries || 2;
  let lastErr = null;
  for (const name of order) {
    for (let attempt = 0; attempt < tries; attempt++) {
      try {
        const res = await CHANNELS[name].fetch(url, { method: 'POST', headers: headers, body: body });
        if (res.status >= 200 && res.status < 400 && res.body && !isCloudflareBlock(res.body, res.status)) {
          return res;
        }
        lastErr = new Error(name + ' -> HTTP ' + res.status + ': ' + String(res.body).slice(0, 120));
      } catch (e) { lastErr = e; }
    }
  }
  throw lastErr || new Error('POST başarısız: ' + url);
}

/* ===========================================================================
 * 2) HTML YARDIMCILARI
 * ======================================================================== */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '"', rdquo: '"', lsquo: "'", rsquo: "'",
  ndash: '-', mdash: '-', hellip: '...', middot: '-', bull: '*',
  eacute: 'e', egrave: 'e', uuml: 'u', ouml: 'o', auml: 'a',
  ccedil: 'c', Ccedil: 'C', scaron: 's', Scaron: 'S',
  Uuml: 'U', uuml: 'u', Ouml: 'O', ouml: 'o',
  agrave: 'a', aacute: 'a', eacute: 'e', iacute: 'i', oacute: 'o', uacute: 'u',
  ntilde: 'n', trade: 'TM', copy: '(c)', reg: 'R', deg: 'o', euro: 'EUR',
  pound: 'PS', yen: 'Y', sect: 'S', laquo: '<<', raquo: '>>',
};

function decodeEntities(str) {
  str = str === undefined || str === null ? '' : String(str);
  return str
    .replace(/&#x([0-9a-f]+);/gi, function (_, h) {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return _; }
    })
    .replace(/&#(\d+);/g, function (_, d) {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return _; }
    })
    .replace(/&([a-z0-9#]+);/gi, function (m, name) {
      const key = name.toLowerCase();
      if (ENTITIES[key] !== undefined) return ENTITIES[key];
      if (ENTITIES[name] !== undefined) return ENTITIES[name];
      return m;
    });
}

function stripTags(html) {
  return decodeEntities(
    String(html === undefined || html === null ? '' : html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

function attr(tagHtml, name) {
  const re = new RegExp('\\b' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^>\\s]+))', 'i');
  const m = re.exec(tagHtml);
  if (!m) return null;
  const v = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] || ''));
  return decodeEntities(v);
}

/** HTML'den JSON-LD bloklarını çıkarır (@graph düğümleri düzleştirilir). */
function extractJsonLd(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const raw = decodeEntities(m[1]).trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) out.push.apply(out, parsed);
      else out.push(parsed);
    } catch (e) {}
  }
  const flat = [];
  for (const node of out) {
    if (node && Array.isArray(node['@graph'])) flat.push.apply(flat, node['@graph']);
    else if (node) flat.push(node);
  }
  return flat;
}

function pickLd(nodes, types) {
  const list = Array.isArray(types) ? types : [types];
  for (const t of list) {
    const hit = nodes.find(function (n) {
      if (!n) return false;
      const nt = n['@type'];
      return nt === t || (Array.isArray(nt) && nt.indexOf(t) !== -1);
    });
    if (hit) return hit;
  }
  return null;
}

/** translate.goog gibi relay adreslerini orijinale çevirir. */
function deRelay(url, originalBase) {
  if (!url) return url;
  const base = originalBase || BASE;
  let out = String(url)
    // translate googlari HTML-escaped & ile gelir
    .replace(/amp%3B/gi, '&')
    .replace(/&amp;/gi, '&')
    .replace(/https?:\/\/([a-z0-9-]+)\.translate\.goog/gi, function (m, h) {
      const host = h.split('-').join('.');
      return host.indexOf('www.') === 0 ? 'https://' + host : 'https://www.' + host;
    });
  try {
    const u = new URL(out, base);
    const keys = Array.from(u.searchParams.keys());
    for (const k of keys) if (k.indexOf('_x_tr_') === 0) u.searchParams.delete(k);
    return u.toString();
  } catch (e) { return out; }
}

function extractLinks(html, base) {
  const out = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    out.push({
      href: deRelay(m[1], base),
      text: stripTags(m[2]),
      raw: m[0],
    });
  }
  return out;
}

function collectMeta(html) {
  const out = {};
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const key = attr(tag, 'property') || attr(tag, 'name') || attr(tag, 'itemprop');
    const val = attr(tag, 'content');
    if (key && val) {
      const k = key.toLowerCase();
      if (!(k in out)) out[k] = val;
    }
  }
  return out;
}

/* ===========================================================================
 * 3) ŞİFRE ÇÖME (AES-256-CBC, CryptoJS uyumlu)
 * ======================================================================== */

/** CryptoJS ile birebir aynı şifreleme (PKCS7 dolgu, base64 çıktı). */
function aesEncrypt(plaintext, key, iv) {
  const k = Buffer.from(key || AES_KEY, 'utf8');
  const v = Buffer.from(iv || AES_IV, 'utf8');
  const c = crypto.createCipheriv('aes-256-cbc', k, v);
  return Buffer.concat([c.update(Buffer.from(plaintext, 'utf8')), c.final()]).toString('base64');
}

/**
 * Şifreli yanıtı çözer. Girdi base64 / hex / base64url olabilir; sunucu
 * "base64(base64)" gibi çift katmanlı da gönderebilir.
 * @param {string} payload
 * @returns {string|null}
 */
function decryptPayload(payload) {
  if (!payload) return null;
  let clean = String(payload).trim();
  if (!clean || clean === '0' || clean === 'error' || clean === '-1') return null;
  clean = clean.replace(/\s+/g, '');
  if (clean.length > 1 && clean.charAt(0) === '"' && clean.charAt(clean.length - 1) === '"') {
    clean = clean.slice(1, -1);
  }

  const key = Buffer.from(AES_KEY, 'utf8');
  const iv = Buffer.from(AES_IV, 'utf8');
  const candidates = [];

  try {
    let b64 = clean.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    const buf = Buffer.from(b64, 'base64');
    if (buf.length && buf.length % 16 === 0) candidates.push(buf);
  } catch (e) {}

  if (/^[0-9a-f]+$/i.test(clean) && clean.length % 32 === 0) {
    candidates.push(Buffer.from(clean, 'hex'));
  }

  for (const buf of candidates) {
    try {
      const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
      const out = Buffer.concat([d.update(buf), d.final()]).toString('utf8');
      if (!out) continue;
      const trimmed = out.trim();
      if (/^[A-Za-z0-9+/=]{16,}$/.test(trimmed)) {
        try {
          const d2 = crypto.createDecipheriv('aes-256-cbc', key, iv);
          const out2 = Buffer.concat([d2.update(Buffer.from(trimmed, 'base64')), d2.final()]).toString('utf8');
          if (/^https?:\/\//i.test(out2)) return out2;
        } catch (e) {}
      }
      if (/^https?:\/\//i.test(trimmed) || trimmed.indexOf('//') === 0) return trimmed;
      if (trimmed.length) return trimmed;
    } catch (e) {}
  }
  return null;
}

/* ===========================================================================
 * 4) OYNATICI / SAĞLAYICI TESPİTİ
 * ======================================================================== */

const PROVIDERS = {
  ufilm_url:               { provider: 'ufilm',   label: 'UHD',            host: 'ufilm.tv' },
  ufilm_altyazili_url:     { provider: 'ufilm',   label: 'UHD (Altyazili)', host: 'ufilm.tv' },
  kaynak5_url:             { provider: 'kaynak5', label: 'Kaynak 5' },
  web_vidmoly_url:         { provider: 'vidmoly', label: 'VidMoly',        host: 'vidmoly.to' },
  web_vidmoly_altyazili_url:{ provider: 'vidmoly',label: 'VidMoly (Altyazili)', host: 'vidmoly.to' },
  dizibox_moly:            { provider: 'vidmoly', label: 'VidMoly',        host: 'vidmoly.to' },
  vidmoly_url:             { provider: 'vidmoly', label: 'VidMoly',        host: 'vidmoly.to' },
  web_okru_url:            { provider: 'okru',    label: 'Okru',           host: 'okru.cc' },
  web_okru_altyazili_url:  { provider: 'okru',    label: 'Okru (Altyazili)', host: 'okru.cc' },
  okru_url:                { provider: 'okru',    label: 'Okru',           host: 'okru.cc' },
  cehennem_url:            { provider: 'playhd',  label: 'PlayHD' },
  vidrame_url:             { provider: 'vidrame', label: 'Vidrame' },
  best_url:                { provider: 'best',    label: 'Best' },
  kaynak4_url:             { provider: 'kaynak4', label: 'Kaynak 4' },
  kaynak4_fallback_url:    { provider: 'kaynak4', label: 'Kaynak 4 (yedek)' },
  fragman_url:             { provider: 'youtube', label: 'Fragman' },
};

/** Sitenin kendi öncelik sırası (tema JS: sourcePriority). */
function sourcePriority(key, label, profile) {
  const src = String(key || '');
  const up = src.toUpperCase();
  const lb = String(label || '').toUpperCase();
  const isSub = /ALTYAZI|SUBTITLE/.test(lb) || /(^|_)ALTYAZILI(_|$)/.test(up);
  if (profile === 'episode') {
    if (src === 'dizibox_moly') return 0;
    if (src.indexOf('jet_') === 0) return 10;
    if (src === 'best_url') return 20;
    if (src === 'cehennem_url') return 30;
    if (src === 'vidrame_url') return 40;
    if (src === 'fragman_url') return 110;
    return 50;
  }
  if (src.indexOf('jet_') === 0 && lb.indexOf('TR-EN') !== -1) return 0;
  if (src === 'best_url') return 9;
  if (src === 'ufilm_url') return 10;
  if (src === 'ufilm_altyazili_url') return 11;
  if (src.indexOf('jet_') === 0 && lb.indexOf('VIP') !== -1) return isSub ? 21 : 20;
  if (src.indexOf('jet_') === 0 && lb.indexOf('OPLAY') !== -1) return isSub ? 31 : 30;
  if (src.indexOf('web_') === 0) return 40;
  if (src.indexOf('jet_') === 0 && lb.indexOf('GOLD') !== -1) return isSub ? 51 : 50;
  if (src.indexOf('jet_') === 0) return 60;
  if (src === 'cehennem_url') return 70;
  if (src === 'kaynak4_url') return 80;
  if (src === 'kaynak4_fallback_url') return 81;
  if (src === 'vidrame_url') return 90;
  if (src === 'fragman_url') return 110;
  return 100;
}

function detectProvider(url, key) {
  const known = PROVIDERS[key];
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (e) {}
  const map = [
    [/ufilm\.(tv|to|com|net)/i, 'ufilm'],
    [/vidmoly\.(to|com|tv|net)/i, 'vidmoly'],
    [/okru\.(cc|ru|tv)/i, 'okru'],
    [/playhd|cehennem/i, 'playhd'],
    [/vidrame/i, 'vidrame'],
    [/youtube\.com|youtu\.be/i, 'youtube'],
    [/dailymotion/i, 'dailymotion'],
    [/streamtape/i, 'streamtape'],
    [/vidsplay|voe\.network|filemoon|vidoza|mp4upload|streamlare/i, 'generic-hls'],
  ];
  for (const pair of map) if (pair[0].test(url)) return pair[1];
  if (known) return known.provider;
  return host || 'unknown';
}

/* ===========================================================================
 * 5) HTML AYRIŞTIRMA (detay sayfası)
 * ======================================================================== */

/** Ondalik ayrimli sayi: "7.4" / "7,4" -> 7.4 */
function parseRating(s) {
  if (s === undefined || s === null) return null;
  const t = String(s).replace(/[^0-9.,]/g, '')
    .replace(/,(?=\d{3}(\D|$))/g, '.')
    .replace(',', '.');
  if (!t) return null;
  const n = parseFloat(t);
  return isFinite(n) ? n : null;
}

/** Binlik ayracli sayi: "1.676" -> 1676, "113" -> 113 */
function parseCount(s) {
  if (s === undefined || s === null) return null;
  const t = String(s).replace(/[^0-9]/g, '');
  if (!t) return null;
  const n = parseInt(t, 10);
  return isFinite(n) ? n : null;
}

function parseIsoDuration(dur) {
  if (!dur) return null;
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/i.exec(dur);
  if (!m) return null;
  const total = parseInt(m[1] || '0', 10) * 60 + parseInt(m[2] || '0', 10);
  return total || null;
}

function parseDetailHtml(html, url) {
  const ldNodes = extractJsonLd(html);
  const ldMovie = pickLd(ldNodes, ['Movie', 'TVSeries', 'VideoObject', 'CreativeWork']);
  const meta = collectMeta(html);

  const detail = {
    url: url,
    kind: /\/dizi\//.test(url) ? 'dizi' : (/\/bolum\//.test(url) ? 'bolum' : 'film'),
    jsonLd: ldMovie || null,
    meta: meta,
    title: null,
    year: null,
    description: null,
    duration: null,
    durationMinutes: null,
    genres: [],
    countries: [],
    poster: null,
    backdrop: null,
    logo: null,
    imdb: { rating: null, id: null, url: null },
    tmdb: { id: null, url: null },
    rating: { site: null, count: null, best: null },
    cast: [],
    directors: [],
    audio: null,
    views: null,
    trailer: null,
    published: null,
    modified: null,
    seasons: [],
    episodeCount: null,
    seasonCount: null,
    sources: [],
    player: null,
  };

  /* ---- JSON-LD ---- */
  if (ldMovie) {
    detail.title = ldMovie.name || null;
    detail.description = ldMovie.description || null;
    detail.poster = typeof ldMovie.image === 'string' ? ldMovie.image : (ldMovie.image && ldMovie.image.url) || null;
    detail.duration = ldMovie.duration || null;
    detail.durationMinutes = parseIsoDuration(ldMovie.duration);
    if (Array.isArray(ldMovie.genre)) detail.genres = ldMovie.genre.filter(Boolean);
    else if (ldMovie.genre) detail.genres = [ldMovie.genre];
    if (Array.isArray(ldMovie.countryOfOrigin)) detail.countries = ldMovie.countryOfOrigin;
    else if (ldMovie.countryOfOrigin) detail.countries = [ldMovie.countryOfOrigin];
    const toPeople = function (v) {
      const arr = Array.isArray(v) ? v : (v ? [v] : []);
      return arr.map(function (a) { return typeof a === 'string' ? { name: a } : a; })
                .filter(function (a) { return a && a.name; });
    };
    detail.cast = toPeople(ldMovie.actor);
    detail.directors = toPeople(ldMovie.director);
    if (ldMovie.aggregateRating) {
      detail.rating.site = parseRating(ldMovie.aggregateRating.ratingValue);
      detail.rating.count = parseCount(ldMovie.aggregateRating.ratingCount);
      detail.rating.best = parseRating(ldMovie.aggregateRating.bestRating);
    }
    if (ldMovie.numberOfSeasons) detail.seasonCount = parseCount(ldMovie.numberOfSeasons);
    if (ldMovie.numberOfEpisodes) detail.episodeCount = parseCount(ldMovie.numberOfEpisodes);
    if (ldMovie.datePublished) detail.published = ldMovie.datePublished;
    if (ldMovie.dateModified) detail.modified = ldMovie.dateModified;
  }

  /* ---- başlık ---- */
  const h1 = /<h1[^>]*class=["'][^"']*phd-single-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (h1) {
    const t = stripTags(h1[1]).replace(/\s+izle\s*$/i, '').trim();
    detail.title = t || detail.title;
  }
  if (ldMovie && ldMovie.name) detail.title = ldMovie.name;

  /* ---- meta satırı: IMDb puanı / yıl / süre / ses / izlenme ---- */
  const metaBlock = /<div[^>]*class=["'][^"']*phd-single-meta[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i.exec(html);
  const metaHtml = metaBlock ? metaBlock[1] : html;
  const metaItems = metaHtml.match(/<div[^>]*class=["'][^"']*phd-meta-item[^"']*["'][^>]*>[\s\S]*?<\/div>/gi) || [];
  for (const mi of metaItems) {
    const text = stripTags(mi);
    const cls = attr(mi, 'class') || '';
    if (/phd-imdb-badge/.test(cls)) {
      const im = /IMDb\s*([0-9]+(?:[.,][0-9]+)?)/i.exec(text);
      if (im) detail.imdb.rating = parseRating(im[1]);
    } else if (/phd-view-count/.test(cls)) {
      detail.views = parseCount(text);
    } else if (/dashicons-calendar/.test(mi)) {
      const y = /(?:19|20)\d{2}/.exec(text);
      if (y) detail.year = parseInt(y[0], 10);
    } else if (/dashicons-clock/.test(mi)) {
      const d = /([0-9]+)\s*(?:dk|dakika|min)/i.exec(text);
      if (d) {
        detail.durationMinutes = parseInt(d[1], 10);
        detail.duration = 'PT' + detail.durationMinutes + 'M';
      }
    } else if (/dashicons-translation/.test(mi)) {
      detail.audio = text.trim();
    }
  }
  if (!detail.year) {
    const y = /(?:19|20)\d{2}/.exec(detail.title || '');
    if (y) detail.year = parseInt(y[0], 10);
  }

  /* ---- türler ---- */
  for (const g of html.matchAll(/<a[^>]*class=["'][^"']*phd-genre-tag[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const t = stripTags(g[1]);
    if (t) detail.genres.push(t);
  }
  {
    const seenGenre = {};
    detail.genres = detail.genres.filter(function (g) {
      const k = String(g).toLowerCase();
      if (seenGenre[k]) return false;
      seenGenre[k] = true;
      return true;
    });
  }

  /* ---- görseller ---- */
  const pm = /<[^>]*class=["'][^"']*phd-(?:hero-)?poster[^"']*["'][^>]*>/i.exec(html);
  if (pm) {
    const inner = html.slice(pm.index, pm.index + 900);
    const img = /<img[^>]*>/i.exec(inner);
    if (img) detail.poster = attr(img[0], 'data-src') || attr(img[0], 'src');
    else detail.poster = attr(pm[0], 'data-src') || attr(pm[0], 'src');
  }
  const bm = /<[^>]*class=["'][^"']*phd-(?:hero-)?backdrop[^"']*["'][^>]*>/i.exec(html);
  if (bm) {
    const inner = html.slice(bm.index, bm.index + 900);
    const img = /<img[^>]*>/i.exec(inner);
    if (img) detail.backdrop = attr(img[0], 'data-src') || attr(img[0], 'src');
  }
  if (!detail.poster) detail.poster = meta['og:image'] || null;
  if (!detail.backdrop) detail.backdrop = meta['og:image'] || null;
  const org = ldNodes.find(function (n) { return n && n['@type'] === 'Organization' && n.logo; });
  if (org) detail.logo = (org.logo && org.logo.url) || (typeof org.logo === 'string' ? org.logo : null);

  /* ---- fragman ---- */
  const tr = /<button[^>]*class=["'][^"']*phd-trigger-trailer[^"']*["'][^>]*data-url=["']([^"']+)["']/i.exec(html);
  if (tr) detail.trailer = deRelay(tr[1], BASE);

  /* ---- oyuncular / yönetmenler ---- */
  for (const a of html.matchAll(/<a[^>]*href=["']([^"']*\/(?:oyuncu|yonetmen)\/[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const name = stripTags(a[2]);
    if (!name) continue;
    const href = deRelay(a[1], BASE);
    if (/\/yonetmen\//.test(href)) detail.directors.push({ name: name, url: href });
    else detail.cast.push({ name: name, url: href });
  }

  /* ---- oynatıcı ---- */
  const btnWrap = /<div[^>]*id=["']playhd-buttons["'][^>]*>/i.exec(html);
  if (btnWrap) {
    const wrapTag = btnWrap[0];
    const postId = attr(wrapTag, 'data-jet-post-id');
    const profile = attr(wrapTag, 'data-source-profile') || 'film';
    detail.player = {
      engine: 'playhd',
      postId: postId ? parseInt(postId, 10) : null,
      profile: profile,
      singlePlayer: attr(wrapTag, 'data-single-player') === 'true',
      endpoint: API_BASE,
      actions: { source: 'get_source_url', jetSources: 'get_jet_sources' },
      crypto: { algorithm: 'AES-256-CBC', key: AES_KEY, iv: AES_IV, encoding: 'base64' },
    };
    const region = html.slice(btnWrap.index, btnWrap.index + 40000);
    const btnRe = /<button\b([^>]*class=["'][^"']*playhd-btn[^"']*["'][^>]*)>([\s\S]*?)<\/button>/gi;
    for (const b of region.matchAll(btnRe)) {
      const key = attr(b[0], 'data-source');
      if (!key) continue;
      const label = stripTags(b[2]) || attr(b[0], 'aria-label') || '';
      if (!detail.sources.some(function (s) { return s.key === key; })) {
        detail.sources.push({
          key: key,
          label: label || (PROVIDERS[key] ? PROVIDERS[key].label : key),
        });
      }
    }
    detail.sources.forEach(function (s) {
      s.provider = PROVIDERS[s.key] ? PROVIDERS[s.key].provider : 'jet';
      s.priority = sourcePriority(s.key, s.label, profile);
    });
    detail.sources.sort(function (a, b) { return a.priority - b.priority; });
  }

  /* ---- sezonlar / bölümler ---- */
  const seasonTabs = Array.from(html.matchAll(/<button\b([^>]*class=["'][^"']*phd-season-btn[^"']*["'][^>]*)>([\s\S]*?)<\/button>/gi))
    .filter(function (b) { return !!attr(b[0], 'data-season'); })
    .map(function (b) {
      return { number: parseInt(attr(b[0], 'data-season'), 10), label: stripTags(b[1]), episodes: [] };
    });
  if (seasonTabs.length) {
    detail.seasons = seasonTabs;
    const epRe = /<a\b([^>]*class=["'][^"']*phd-episode-card[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
    for (const ep of html.matchAll(epRe)) {
      const href = deRelay(attr(ep[0], 'href') || '', BASE);
      if (!href) continue;
      const inner = ep[2] || '';
      const numberTxt = /<span[^>]*class=["'][^"']*phd-ep-number[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(inner);
      const titleTxt = /<h4[^>]*class=["'][^"']*phd-ep-title[^"']*["'][^>]*>([\s\S]*?)<\/h4>/i.exec(inner);
      const imgTxt = /<img[^>]*>/i.exec(inner);
      const langTxt = /<div[^>]*class=["'][^"']*phd-lang-badge[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(inner);
      const label = numberTxt ? stripTags(numberTxt[1]) : '';
      const sn = /(\d+)\s*\.?\s*Sezon\s*(\d+)\s*\.?\s*B[oö]l[üu]m/i.exec(label);
      const seasonNo = sn ? parseInt(sn[1], 10) : 1;
      const epNo = sn ? parseInt(sn[2], 10) : null;
      let season = detail.seasons.filter(function (s) { return s.number === seasonNo; })[0];
      if (!season) {
        season = { number: seasonNo, label: seasonNo + '. Sezon', episodes: [] };
        detail.seasons.push(season);
      }
      season.episodes.push({
        number: epNo,
        title: titleTxt ? stripTags(titleTxt[1]) : label,
        label: label,
        url: href,
        image: imgTxt ? (attr(imgTxt[0], 'data-src') || attr(imgTxt[0], 'src')) : null,
        lang: langTxt ? stripTags(langTxt[1]) : null,
      });
    }
    detail.seasons.sort(function (a, b) { return a.number - b.number; });
    if (!detail.seasonCount) detail.seasonCount = detail.seasons.length;
    if (!detail.episodeCount) {
      detail.episodeCount = detail.seasons.reduce(function (n, s) { return n + s.episodes.length; }, 0);
    }
  }

  return detail;
}

/* ===========================================================================
 * 6) OYNATICI KAYNAK ÇÖZÜMÜ
 * ======================================================================== */

/**
 * admin-ajax.php -> get_source_url -> AES çöz -> embed adresi
 */
async function fetchSourceUrl(postId, sourceKey, referer) {
  const body = 'action=get_source_url&post_id=' + encodeURIComponent(postId) +
               '&source=' + encodeURIComponent(sourceKey);
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: BASE,
    Referer: referer || (BASE + '/'),
  };
  let res;
  try {
    res = await httpPost(API_BASE, body, { headers: headers, referer: referer });
  } catch (e) {
    const qs = '?action=get_source_url&post_id=' + encodeURIComponent(postId) +
               '&source=' + encodeURIComponent(sourceKey);
    res = await httpGet(API_BASE + qs, { headers: { Accept: '*/*' } });
  }
  const payload = String(res.body || '').trim();
  const plain = decryptPayload(payload);
  if (!plain) {
    let hint = '';
    if (payload === '0' || payload === 'error' || payload === '-1') {
      hint = ' — admin-ajax POST yanıtı "' + payload + '". ' +
             'Genellikle Cloudflare engelidir: HDDI_COOKIE="cf_clearance=..." ile doğrudan erişin ' +
             'veya normal (TR/ev) IP kullanın.';
    }
    return { ok: false, payload: payload, error: 'Çözülemedi (yanıt: ' + payload.slice(0, 80) + ')' + hint };
  }
  return { ok: true, url: plain, provider: detectProvider(plain, sourceKey) };
}

/** Jet kaynak listesi (butonlarda gömülü olmayan ek kaynaklar). */
async function fetchJetSources(postId, referer) {
  const body = 'action=get_jet_sources&post_id=' + encodeURIComponent(postId);
  try {
    const res = await httpPost(API_BASE, body, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: BASE,
        Referer: referer || (BASE + '/'),
      },
      referer: referer,
    });
    const txt = String(res.body || '').trim();
    if (!txt || txt === '0') return [];
    const json = JSON.parse(txt);
    if (json && json.success && json.data && typeof json.data === 'object') {
      return Object.keys(json.data).map(function (k) { return { key: k, label: String(json.data[k]) }; });
    }
    return [];
  } catch (e) { return []; }
}

/** Embed HTML'lerinden m3u8 / mp4 / mpd adreslerini toplar. */
function extractStreamsFromHtml(html) {
  const found = [];
  function push(url, type) {
    if (!url) return;
    const clean = String(url).replace(/\\\//g, '/').trim();
    if (!/^https?:\/\//i.test(clean)) return;
    if (found.some(function (f) { return f.url === clean; })) return;
    found.push({ url: clean, type: type || 'unknown' });
  }
  const keys = ['file', 'src', 'hls', 'url', 'mp4', 'master', 'manifest', 'playlist'];
  for (const k of keys) {
    const re = new RegExp('["\']?' + k + '["\']?\\s*[:=]\\s*["\'](https?:[^"\']+?)["\']', 'gi');
    let m;
    while ((m = re.exec(html))) {
      const u = m[1].replace(/\\u0026/g, '&').replace(/\\\//g, '/');
      const type = /\.m3u8/i.test(u) ? 'hls' : (/\.mpd/i.test(u) ? 'dash' : (/\.mp4/i.test(u) ? 'mp4' : 'unknown'));
      push(u, type);
    }
  }
  const plain = /https?:\\?\/\\?\/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+?\.(?:m3u8|mpd|mp4)(?:\?[^"'\\s<]*)?/gi;
  let mm;
  while ((mm = plain.exec(html))) {
    const u = mm[0].replace(/\\\//g, '/');
    push(u, /\.m3u8/i.test(u) ? 'hls' : (/\.mpd/i.test(u) ? 'dash' : 'mp4'));
  }
  return found;
}

/** Embed adresinden oynatılabilir yayın adreslerini çözer. */
async function resolveEmbedStreams(embedUrl) {
  if (!embedUrl) return [];
  if (/\.(m3u8|mp4|mpd)(\?|$)/i.test(embedUrl)) {
    const type = /\.m3u8/i.test(embedUrl) ? 'hls' : (/\.mpd/i.test(embedUrl) ? 'dash' : 'mp4');
    return [{ url: embedUrl, type: type, direct: true }];
  }
  let res;
  try {
    res = await httpGet(embedUrl, { headers: { Accept: 'text/html,*/*' } });
  } catch (e) { return []; }
  let html = res.body || '';
  try {
    const m = /atob\(["']([^"']+)["']\)/.exec(html);
    if (m) html += '\n' + Buffer.from(m[1], 'base64').toString('utf8');
  } catch (e) {}
  return extractStreamsFromHtml(html);
}

/* ===========================================================================
 * 7) YÜKSEK SEVİYE API
 * ======================================================================== */

async function getPage(url, opts) {
  const res = await httpGet(url, opts);
  return { html: res.body, channel: res.channel, url: url };
}

/** Arama: once REST (/wp-json/wp/v2/search), gerekirse HTML (/?s=) */
async function search(query, opts) {
  opts = opts || {};
  const restUrl = REST_BASE + '/search?search=' + encodeURIComponent(query) + '&per_page=20';
  try {
    const page = await getPage(restUrl, opts);
    const data = JSON.parse(page.html);
    if (Array.isArray(data) && data.length) {
      return {
        query: query,
        url: BASE + '/?s=' + encodeURIComponent(query),
        source: 'rest',
        results: data.map(function (x) {
          return {
            title: typeof x.title === 'string' ? x.title : (x.title && x.title.rendered) || null,
            url: x.url || x.link || null,
            subtype: x.subtype || null,
            id: x.id || null,
          };
        }).filter(function (x) { return !!x.url; }),
      };
    }
  } catch (e) { /* REST olmazsa HTML'e dus */ }

  const url = BASE + '/?s=' + encodeURIComponent(query);
  const page = await getPage(url, opts);
  const items = [];
  const seen = {};
  for (const a of extractLinks(page.html, BASE)) {
    if (!/\/(?:film|dizi|bolum)\/[^/]+\/?$/.test(a.href)) continue;
    if (seen[a.href]) continue;
    seen[a.href] = true;
    const img = /<img[^>]*>/i.exec(a.raw);
    items.push({
      title: a.text || (img ? attr(img[0], 'alt') : null),
      url: a.href,
      image: img ? (attr(img[0], 'data-src') || attr(img[0], 'src')) : null,
    });
  }
  return { query: query, url: url, source: 'html', results: items };
}

/** Liste: /film/ veya /dizi/ (sayfalı) */
async function listByType(type, opts) {
  opts = opts || {};
  const page = opts.page || 1;
  const base = type === 'dizi' ? BASE + '/dizi/' : BASE + '/film/';
  const url = page > 1 ? base + 'page/' + page + '/' : base;
  const res = await getPage(url, opts);
  const items = [];
  const seen = {};
  const re = new RegExp('^/' + type + '/[^/]+/?$');
  for (const a of extractLinks(res.html, BASE)) {
    let pathname = '';
    try { pathname = new URL(a.href).pathname; } catch (e) { continue; }
    if (!re.test(pathname)) continue;
    if (seen[a.href]) continue;
    seen[a.href] = true;
    const img = /<img[^>]*>/i.exec(a.raw);
    items.push({
      title: a.text || (img ? attr(img[0], 'alt') : null),
      url: a.href,
      image: img ? (attr(img[0], 'data-src') || attr(img[0], 'src')) : null,
    });
  }
  const pg = /\/page\/(\d+)\/?["']/.exec(res.html);
  if (!items.length) {
    // HTML boşsa REST listesine düş
    try {
      const rest = await getPage(REST_BASE + '/' + type + '?per_page=20&page=' + page +
        '&_fields=id,slug,link,title', opts);
      const data = JSON.parse(rest.html);
      if (Array.isArray(data)) {
        data.forEach(function (x) {
          items.push({
            title: (x.title && x.title.rendered) || x.slug,
            url: x.link,
            id: x.id,
            image: null,
          });
        });
      }
    } catch (e) {}
  }
  return { type: type, page: page, url: url, items: items, totalPages: pg ? parseInt(pg[1], 10) : null };
}

function listFilms(opts) { return listByType('film', opts); }
function listSeries(opts) { return listByType('dizi', opts); }

/** Tür listesi: /film-tur/{slug}/ veya /dizi-tur/{slug}/ */
async function listByGenre(slug, opts) {
  opts = opts || {};
  const kind = opts.kind === 'dizi' ? 'dizi-tur' : 'film-tur';
  const url = BASE + '/' + kind + '/' + slug + '/';
  const res = await getPage(url, opts);
  const items = [];
  const seen = {};
  for (const a of extractLinks(res.html, BASE)) {
    if (!/\/(?:film|dizi)\/[^/]+\/?$/.test(a.href)) continue;
    if (seen[a.href]) continue;
    seen[a.href] = true;
    items.push({ title: a.text, url: a.href });
  }
  return { slug: slug, kind: kind, url: url, items: items };
}

/** Yıl listesi: /film_yil/{yil}/ */
async function listByYear(year, opts) {
  opts = opts || {};
  const url = BASE + '/film_yil/' + year + '/';
  const res = await getPage(url, opts);
  const items = [];
  const seen = {};
  for (const a of extractLinks(res.html, BASE)) {
    if (!/\/(?:film|dizi)\/[^/]+\/?$/.test(a.href)) continue;
    if (seen[a.href]) continue;
    seen[a.href] = true;
    items.push({ title: a.text, url: a.href });
  }
  return { year: year, url: url, items: items };
}

/** Detay sayfası (film / dizi / bölüm). */
async function getDetail(url, opts) {
  opts = opts || {};
  const page = await getPage(url, opts);
  const detail = parseDetailHtml(page.html, deRelay(url, BASE));
  detail.channel = page.channel;
  if (detail.player && detail.player.postId) {
    const extra = await fetchJetSources(detail.player.postId, detail.url);
    for (const e of extra) {
      if (!detail.sources.some(function (s) { return s.key === e.key; })) {
        detail.sources.push({
          key: e.key,
          label: e.label,
          provider: 'jet',
          priority: sourcePriority(e.key, e.label, detail.player.profile),
        });
      }
    }
    detail.sources.sort(function (a, b) { return a.priority - b.priority; });
  }
  return detail;
}

/** Sayfadaki tüm kaynak anahtarları. */
async function getSources(url, opts) {
  const d = await getDetail(url, opts);
  return d.sources;
}

/** Bir kaynağı çözer: embed adresi + (mümkünse) m3u8/mp4. */
async function resolveSource(url, sourceKey, opts) {
  const d = await getDetail(url, opts);
  const src = d.sources.filter(function (s) { return s.key === sourceKey; })[0];
  if (!src) {
    throw new Error('Kaynak bulunamadı: ' + sourceKey + '. Mevcut: ' +
      d.sources.map(function (s) { return s.key; }).join(', '));
  }
  if (!d.player || !d.player.postId) {
    throw new Error('Oynatıcı post id bulunamadı (sayfa yapısı değişmiş olabilir).');
  }
  const r = await fetchSourceUrl(d.player.postId, sourceKey, d.url);
  if (!r.ok) return { ok: false, source: src, error: r.error };
  const streams = await resolveEmbedStreams(r.url);
  return {
    ok: true,
    source: src,
    postId: d.player.postId,
    embedUrl: r.url,
    provider: r.provider,
    streams: streams,
    m3u8: (streams.filter(function (s) { return s.type === 'hls'; })[0] || {}).url || null,
    mp4: (streams.filter(function (s) { return s.type === 'mp4'; })[0] || {}).url || null,
    mpd: (streams.filter(function (s) { return s.type === 'dash'; })[0] || {}).url || null,
  };
}

/** Otomatik: öncelik sırasına göre ilk çalışan kaynağı çözer. */
async function resolveStream(url, opts) {
  const d = await getDetail(url, opts);
  const tried = [];
  if (!d.player || !d.player.postId) return { ok: false, error: 'Oynatıcı yok', detail: d };
  for (const s of d.sources) {
    if (s.key === 'fragman_url') continue;
    tried.push(s.key);
    try {
      const r = await fetchSourceUrl(d.player.postId, s.key, d.url);
      if (!r.ok) continue;
      const streams = await resolveEmbedStreams(r.url);
      if (streams.length) {
        return {
          ok: true,
          source: s,
          embedUrl: r.url,
          provider: r.provider,
          streams: streams,
          m3u8: (streams.filter(function (x) { return x.type === 'hls'; })[0] || {}).url || null,
          mp4: (streams.filter(function (x) { return x.type === 'mp4'; })[0] || {}).url || null,
          mpd: (streams.filter(function (x) { return x.type === 'dash'; })[0] || {}).url || null,
          tried: tried,
        };
      }
    } catch (e) {}
  }
  return { ok: false, error: 'Çalışan kaynak bulunamadı', tried: tried, detail: d };
}

/** Dizi bölümleri (sezon -> bölüm listesi). */
async function getEpisodes(url, opts) {
  const d = await getDetail(url, opts);
  return {
    series: d.title,
    url: d.url,
    seasons: d.seasons,
    seasonCount: d.seasonCount,
    episodeCount: d.episodeCount,
  };
}

/** REST API ile detay (yedek yol). */
async function getViaRest(idOrSlug, type, opts) {
  const url = REST_BASE + '/' + (type || 'film') + '/' + idOrSlug;
  const page = await getPage(url, opts);
  try {
    return JSON.parse(page.html);
  } catch (e) {
    throw new Error('REST yanıtı JSON değil: ' + String(page.html).slice(0, 140));
  }
}

/* ===========================================================================
 * 8) KENDİ KENDİNE TEST (çevrimdışı)
 * ======================================================================== */

async function selfcheck() {
  const results = [];
  const sample = 'https://vidmoly.to/embed-abc123.html';

  const enc = aesEncrypt(sample);
  const dec = decryptPayload(enc);
  results.push({ test: 'AES-256-CBC round-trip', pass: dec === sample, info: dec });

  results.push({
    test: 'sifreleme bicimi (base64, 16 bayt blok)',
    pass: Buffer.from(enc, 'base64').length % 16 === 0,
    info: enc.slice(0, 32) + '...',
  });

  const fixture = [
    '<script type="application/ld+json">',
    '{"@context":"https://schema.org","@type":"Movie","name":"Test Film (2026)",',
    '"description":"Aciklama","image":"https://cdn.example.com/p.jpg.webp",',
    '"duration":"PT1H35M","genre":["Bilim Kurgu","Korku"],"datePublished":"2026-01-01",',
    '"actor":[{"@type":"Person","name":"Oyuncu 1"}],',
    '"director":[{"@type":"Person","name":"Yonetmen 1"}],',
    '"aggregateRating":{"ratingValue":7.4,"ratingCount":113,"bestRating":"10"}}',
    '</script>',
    '<div class="phd-single-meta">',
    '<div class="phd-meta-item phd-imdb-badge"><span class="dashicons dashicons-star-filled"></span> IMDb 7.4 </div>',
    '<div class="phd-meta-item"><span class="dashicons dashicons-calendar-alt"></span><a href="/film_yil/2026/">2026</a></div>',
    '<div class="phd-meta-item"><span class="dashicons dashicons-clock"></span> 95 dk </div>',
    '<div class="phd-meta-item phd-view-count"><span class="dashicons dashicons-visibility"></span> 1.676 Izlenme</div>',
    '</div>',
    '<a href="/film-tur/bilim-kurgu/" class="phd-genre-tag">Bilim Kurgu</a>',
    '<div id="playhd-buttons" class="playhd-single-player" data-single-player="true" data-source-profile="film" data-jet-post-id="31762" data-jet-loaded="true">',
    '<button type="button" class="playhd-btn" data-source="ufilm_url" aria-label="UHD"><span class="playhd-source-name">UHD</span></button>',
    '<button type="button" class="playhd-btn" data-source="web_vidmoly_url" aria-label="VidMoly"><span class="playhd-source-name">VidMoly</span></button>',
    '</div>',
  ].join('');
  const parsed = parseDetailHtml(fixture, BASE + '/film/test-film/');
  results.push({ test: 'JSON-LD baslik', pass: parsed.title === 'Test Film (2026)', info: parsed.title });
  results.push({ test: 'IMDb puani', pass: parsed.imdb.rating === 7.4, info: String(parsed.imdb.rating) });
  results.push({ test: 'yil / sure', pass: parsed.year === 2026 && parsed.durationMinutes === 95, info: parsed.year + ' / ' + parsed.durationMinutes });
  results.push({
    test: 'turler (tekrar yok)',
    pass: parsed.genres.length === 2 && parsed.genres[0] === 'Bilim Kurgu' && parsed.genres[1] === 'Korku',
    info: parsed.genres.join(','),
  });
  results.push({ test: 'oyuncu / yonetmen', pass: parsed.cast.length === 1 && parsed.directors.length === 1, info: JSON.stringify(parsed.cast.concat(parsed.directors)) });
  results.push({ test: 'post id', pass: !!(parsed.player && parsed.player.postId === 31762), info: String(parsed.player && parsed.player.postId) });
  results.push({ test: 'kaynak listesi', pass: parsed.sources.length === 2 && parsed.sources[0].key === 'ufilm_url', info: parsed.sources.map(function (s) { return s.key; }).join(',') });

  const streamHtml = '<script>var a={file:"https://cdn.x.com/hls/master.m3u8",sources:[{src:"https://cdn.x.com/v.mp4"}]};</script>';
  const streams = extractStreamsFromHtml(streamHtml);
  results.push({
    test: 'm3u8/mp4 cikarimi',
    pass: streams.some(function (s) { return s.type === 'hls'; }) && streams.some(function (s) { return s.type === 'mp4'; }),
    info: streams.map(function (s) { return s.type + ':' + s.url; }).join(' | '),
  });

  const fixed = deRelay('https://www-hdfilmdiziizle-com.translate.goog/film/x/?_x_tr_sl=tr&_x_tr_tl=en&_x_tr_hl=en');
  results.push({ test: 'relay URL normalizasyonu', pass: fixed.indexOf(BASE + '/film/x/') === 0, info: fixed });

  const ok = results.every(function (r) { return r.pass; });
  console.log(JSON.stringify({ ok: ok, results: results }, null, 2));
  return ok;
}

/* ===========================================================================
 * 9) CLI
 * ======================================================================== */

function argOf(flag, def) {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

const HELP = [
  'hdfilmdiziizle scraper (tek dosya, sifir bagimlilik)',
  '',
  'Komutlar:',
  '  search <sorgu>                 Arama (/?s=)',
  '  films [--page N]               Film listesi',
  '  series [--page N]              Dizi listesi',
  '  genre <slug> [--dizi]          Tur listesi',
  '  year <yil>                     Yil listesi',
  '  detail <url>                   Detay + metadata + kaynak listesi',
  '  episodes <dizi-url>            Sezon / bolum listesi',
  '  sources <url>                  Oynatici kaynak anahtarlari',
  '  stream <url> [kaynak]          Kaynagi coz (embed + m3u8)',
  '  selfcheck                      Cevrimdisi dogrulama',
  '',
  'Ortam:',
  '  HDDI_COOKIE    cf_clearance cerezi (Cloudflare korumali ortamda gerekli)',
  '  HDDI_CHANNEL   DIRECT|TRANSLATE|ALLOWORIGINS|CODETABS|CORSLOL',
  '  HDDI_TIMEOUT   istek zaman asimi (ms)',
].join('\n');

async function main() {
  const cmd = process.argv[2];
  const rest = process.argv.slice(3);
  const out = function (v) { console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2)); };

  switch (cmd) {
    case 'search':
      if (!rest[0]) { console.error('Kullanim: search <sorgu>'); process.exit(1); }
      out(await search(rest[0]));
      break;
    case 'films':
      out(await listFilms({ page: parseInt(argOf('--page', '1'), 10) }));
      break;
    case 'series':
      out(await listSeries({ page: parseInt(argOf('--page', '1'), 10) }));
      break;
    case 'genre':
      if (!rest[0]) { console.error('Kullanim: genre <slug> [--dizi]'); process.exit(1); }
      out(await listByGenre(rest[0], { kind: process.argv.indexOf('--dizi') !== -1 ? 'dizi' : 'film' }));
      break;
    case 'year':
      if (!rest[0]) { console.error('Kullanim: year <yil>'); process.exit(1); }
      out(await listByYear(rest[0]));
      break;
    case 'detail':
      if (!rest[0]) { console.error('Kullanim: detail <url>'); process.exit(1); }
      out(await getDetail(rest[0]));
      break;
    case 'episodes':
      if (!rest[0]) { console.error('Kullanim: episodes <dizi-url>'); process.exit(1); }
      out(await getEpisodes(rest[0]));
      break;
    case 'sources':
      if (!rest[0]) { console.error('Kullanim: sources <url>'); process.exit(1); }
      out(await getSources(rest[0]));
      break;
    case 'stream':
      if (!rest[0]) { console.error('Kullanim: stream <url> [kaynak]'); process.exit(1); }
      out(rest[1] ? await resolveSource(rest[0], rest[1]) : await resolveStream(rest[0]));
      break;
    case 'selfcheck':
      process.exit((await selfcheck()) ? 0 : 1);
      break;
    default:
      console.log(HELP);
  }
}

if (require.main === module) {
  main().catch(function (e) {
    console.error('HATA:', e && e.message ? e.message : e);
    process.exit(1);
  });
}

module.exports = {
  BASE: BASE,
  API_BASE: API_BASE,
  REST_BASE: REST_BASE,
  AES_KEY: AES_KEY,
  AES_IV: AES_IV,
  PROVIDERS: PROVIDERS,
  search: search,
  listFilms: listFilms,
  listSeries: listSeries,
  listByGenre: listByGenre,
  listByYear: listByYear,
  getDetail: getDetail,
  getSources: getSources,
  getEpisodes: getEpisodes,
  resolveSource: resolveSource,
  resolveStream: resolveStream,
  getViaRest: getViaRest,
  fetchSourceUrl: fetchSourceUrl,
  fetchJetSources: fetchJetSources,
  parseDetailHtml: parseDetailHtml,
  extractJsonLd: extractJsonLd,
  extractStreamsFromHtml: extractStreamsFromHtml,
  decryptPayload: decryptPayload,
  aesEncrypt: aesEncrypt,
  sourcePriority: sourcePriority,
  detectProvider: detectProvider,
  httpGet: httpGet,
  httpPost: httpPost,
  selfcheck: selfcheck,
};

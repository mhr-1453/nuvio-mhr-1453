
// ==========================================================================================
// 7) HTTP KATMANI (fetch + CF/geo yedegi)
// ==========================================================================================

var _lastRequestAt = 0;

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function throttle() {
  var wait = _lastRequestAt + 400 - Date.now();
  _lastRequestAt = Date.now();
  return wait > 0 ? sleep(wait) : Promise.resolve();
}

/** CF/geo engelini asmak icin Google Translate arac sunucusu. */
function toGoogleProxy(url) {
  var m = /^https?:\/\/([^\/?#]+)([^?#]*)(\?[^#]*)?/.exec(String(url || ''));
  if (!m) return url;
  var host = m[1].replace(/\./g, '-') + '.translate.goog';
  var q = m[3] ? m[3].substring(1) + '&' : '';
  return 'https://' + host + m[2] + '?' + q + '_x_tr_sl=tr&_x_tr_tl=en&_x_tr_hl=en';
}

function _isCfBlocked(status, body) {
  return status === 403 || status === 503 ||
    /Just a moment|Attention Required|Sorry, you have been blocked|challenge-platform|cf-mitigated/i.test(String(body || '').substring(0, 4000));
}

/** Tum istekler buradan gecer; CF'te translate aracisi, 429/ag hatasinda 1 yeniden deneme. */
function siteGet(url, options, attemptNo, viaProxy) {
  var opts = options || {};
  var n = attemptNo || 0;
  return throttle().then(function () {
    var headers = {
      'User-Agent': USER_AGENT,
      'Accept': opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
      'Cache-Control': 'no-cache',
    };
    if (opts.referer) headers['Referer'] = opts.referer;
    var init = { method: opts.method || 'GET', headers: headers };
    if (opts.body !== undefined && opts.body !== null) {
      init.body = opts.body;
      headers['Content-Type'] = opts.contentType || 'application/json';
    }
    var target = viaProxy ? toGoogleProxy(url) : url;
    return fetch(target, init).then(function (res) {
      return res.text().then(function (body) {
        return { status: res.status, body: body, url: res.url || target };
      });
    });
  }).then(function (r) {
    if (_isCfBlocked(r.status, r.body) && !viaProxy && n < 1) {
      console.log('[DiziWatch] CF/geo engeli -> translate aracisi deneniyor: ' + url);
      return sleep(500).then(function () { return siteGet(url, opts, n + 1, true); });
    }
    if (r.status === 429 && n < 1) {
      return sleep(3000).then(function () { return siteGet(url, opts, n + 1, viaProxy); });
    }
    return r;
  }).catch(function (err) {
    if (n < 1) {
      return sleep(800).then(function () { return siteGet(url, opts, n + 1, viaProxy); });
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

function postJson(url, payload, options) {
  return siteGet(url, Object.assign({ method: 'POST', body: JSON.stringify(payload) }, options || {})).then(function (r) {
    if (r.status !== 200) throw new Error('API ' + r.status + ': ' + url);
    try { return JSON.parse(r.body); } catch (e) { return null; }
  });
}

// ==========================================================================================
// 8) ARAMA + TMDB/CINEMETA META
// ==========================================================================================

function normalizeSearch(result) {
  var list = _isArray(result) ? result : (result && _isArray(result.items) ? result.items : []);
  var out = [], i, it;
  for (i = 0; i < list.length; i++) {
    it = list[i];
    if (!it) continue;
    var usedType = String(it.used_type || it.type || '');
    var kind = /^cast/i.test(usedType) ? 'oyuncu'
      : (/^series$/i.test(usedType) ? 'dizi'
        : (/^(movies|movieseries)$/i.test(usedType) ? 'film' : 'dizi'));
    var rawSlug = String(it.used_slug || '').trim().replace(/^\/+/, '');
    if (kind === 'oyuncu' || !rawSlug) continue;
    var href = rawSlug.indexOf('/') >= 0 ? '/' + rawSlug
      : (kind === 'film' ? '/film/' + rawSlug : '/dizi/' + rawSlug);
    out.push({
      kind: kind,
      title: it.object_name || it.title || '',
      altTitle: it.object_alternative_name || it.object_name_alternative || null,
      href: href,
      year: it.object_release_year || null,
    });
  }
  return out;
}

function searchSsr(query) {
  return getPage(BASE_URL + '/arama-yap?s=' + encodeURIComponent(String(query))).then(function (html) {
    var text = collectRsc(html).text;
    var arr = findJsonArray(text, 'items') || [];
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      var x = arr[i];
      if (!x || !(x.t || x.title)) continue;
      out.push({
        kind: x.kind || 'dizi',
        title: x.t || x.title,
        altTitle: x.alt || null,
        href: x.href,
        year: x.year || null,
      });
    }
    return out;
  });
}

/** Arama: POST /api/mj searchContent, bos/hata durumunda SSR arama yedegi. */
function searchSite(query) {
  return postJson(BASE_URL + '/api/mj', { action: 'searchContent', params: [query] }, { referer: BASE_URL + '/' })
    .then(function (res) {
      if (res && typeof res === 'object' && 'result' in res) res = res.result; // api sarmalayici
      if (res && res.ok === false) throw new Error('API hata: ' + (res.error || 'bilinmiyor'));
      var items = normalizeSearch(res);
      if (items.length) return items;
      return searchSsr(query);
    })
    .catch(function () {
      return searchSsr(query);
    });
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
    return { names: names, year: toInt(String(date).substring(0, 4)), type: type };
  });
}

/** IMDB id'yi TMDB /find uzerinden cozer. */
function fetchTmdbFind(id, mediaType) {
  var type = mediaType === 'movie' ? 'movie' : 'tv';
  var url = TMDB_BASE_URL + '/find/' + encodeURIComponent(String(id)) + '?api_key=' + TMDB_API_KEY + '&language=tr-TR&external_source=imdb_id';
  return siteGet(url, { accept: 'application/json' }).then(function (r) {
    if (r.status !== 200) return null;
    var j = JSON.parse(r.body);
    var bucket = (j.tv_results && j.tv_results.length) ? j.tv_results
      : ((j.movie_results && j.movie_results.length) ? j.movie_results : null);
    if (!bucket) return null;
    var it = bucket[0];
    var names = [it.name || it.title];
    if (it.original_name) names.push(it.original_name);
    if (it.original_title) names.push(it.original_title);
    var date = it.first_air_date || it.release_date || '';
    return { names: names, year: toInt(String(date).substring(0, 4)), type: type };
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

/** Adaylari ad + yil kapisiyla puanlar; sadece /dizi/ hedefleri (dizi/anime). */
function rankCandidates(list, names, year) {
  var scored = [], i, k;
  for (i = 0; i < list.length; i++) {
    var it = list[i];
    if (!it || !it.href || String(it.href).indexOf('/dizi/') !== 0) continue;
    var t = lowerTr(it.title || ''), a = lowerTr(it.altTitle || '');
    var best = 0;
    for (k = 0; k < names.length; k++) {
      var n = lowerTr(names[k]);
      if (!n) continue;
      var sc = 0;
      if (t && t === n) sc = 100;
      else if (a && a === n) sc = 90;
      else if (t && (t.indexOf(n) === 0 || n.indexOf(t) === 0)) sc = 60;
      else if (t && n.indexOf(t) >= 0) sc = 50;
      else if (a && a.indexOf(n) >= 0) sc = 45;
      else if (t && t.indexOf(n) >= 0) sc = 40;
      if (sc > best) best = sc;
    }
    if (!best) continue;
    var iy = toInt(it.year), my = toInt(year);
    if (iy && my && Math.abs(iy - my) > 1) continue; // yil kapisi
    scored.push({ slug: slugFromHref(it.href), href: it.href, score: best, year: iy || null });
  }
  scored.sort(function (x, y) { return y.score - x.score; });
  return scored;
}

// ==========================================================================================
// 9) PICHIVE EMBED COZUMU
// ==========================================================================================

function normalizeQuality(v) {
  var m = /(\d{3,4})/.exec(String(v || ''));
  return m ? m[1] + 'p' : 'auto';
}

/** Embed (pichive) adresini video kaynaklarina cevirir. */
function resolveEmbed(embedUrl, logPrefix) {
  var abs = String(embedUrl).indexOf('//') === 0 ? 'https:' + embedUrl : embedUrl;
  var referer = originOf(abs) + '/';
  return getPage(abs, { referer: referer }).then(function (body) {
    var cfg = extractNpConfig(body);
    if (!cfg) {
      var direct = body.match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/gi) || [];
      if (direct.length) {
        var ds = [];
        for (var d = 0; d < direct.length; d++) ds.push({ title: 'Kaynak', quality: '', master: direct[d] });
        return { sources: ds, subtitles: [], referer: referer, label: 'Direct' };
      }
      throw new Error('NP_CONFIG bulunamadi (embed cozulemedi): ' + abs);
    }
    var nonce = '';
    var gateN = cfg.gate && typeof cfg.gate.n === 'string' ? cfg.gate.n.trim() : '';
    if (gateN) {
      nonce = solveGate(gateN);
      console.log(logPrefix + ' gate cozuldu: n=' + gateN + ' nonce=' + (nonce || '-'));
    }
    function suffixFor(u) {
      if (!nonce) return u;
      return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'p=' + nonce;
    }
    var sources = [];
    var cfgSources = _isArray(cfg.sources) ? cfg.sources : [];
    for (var j = 0; j < cfgSources.length; j++) {
      var s = cfgSources[j];
      if (!s || !(s.master || s.url)) continue;
      sources.push({
        title: s.title || s.label || '',
        quality: s.quality || '',
        master: suffixFor(String(s.master || s.url)),
      });
    }
    var subtitles = [];
    var cfgSubs = _isArray(cfg.subtitles) ? cfg.subtitles : [];
    for (var q = 0; q < cfgSubs.length; q++) {
      var st = cfgSubs[q];
      if (!st || !st.url) continue;
      subtitles.push({ label: st.label || 'Altyazi', url: suffixFor(String(st.url)), lang: st.lang || 'tr' });
    }
    return { sources: sources, subtitles: subtitles, referer: referer, label: 'NP' };
  });
}

function streamsFrom(res, ep) {
  var streams = [];
  var subs = [];
  var i;
  for (i = 0; i < res.subtitles.length; i++) {
    var st = res.subtitles[i];
    if (st.url) subs.push({ url: st.url, lang: st.lang || 'tr', label: st.label || 'Altyazi' });
  }
  for (i = 0; i < res.sources.length; i++) {
    var s = res.sources[i];
    if (!s.master) continue;
    var quality = normalizeQuality(s.title || s.quality);
    streams.push({
      name: '\u231c DiziWatch \u231f | ' + res.label + ' | HLS | ' + quality,
      title: ep.seriesTitle ? (ep.seriesTitle + ' ' + toInt(ep.season) + 'x' + toInt(ep.episode)) : '',
      url: s.master,
      quality: quality,
      size: 'Unknown',
      headers: {
        'User-Agent': USER_AGENT,
        'Referer': res.referer,
      },
      subtitles: subs,
    });
  }
  return streams;
}

/** Bolum sayfasini cozer; enc/k -> iframe -> NP_CONFIG -> akislar. */
function episodeToStreams(slug, season, episode, logPrefix) {
  var s = toInt(season), e = toInt(episode);
  var path = '/dizi/' + slug + '/sezon-' + s + '/bolum-' + e;
  return getPage(BASE_URL + path).then(function (html) {
    var ep = normalizeEpisode(html, BASE_URL + path);
    if (ep.blocked) throw new Error('bolum engelli: ' + ep.blocked);
    if (!ep.enc || !ep.k) throw new Error('player.enc/k bulunamadi');
    console.log(logPrefix + ' bolum: ' + (ep.seriesTitle || '') + ' S' + s + 'E' + e);
    var embed = decryptEnc(ep.enc, ep.k);
    if (String(embed).indexOf('//') === 0) embed = 'https:' + embed;
    console.log(logPrefix + ' embed: ' + embed);
    return resolveEmbed(embed, logPrefix).then(function (res) {
      var streams = streamsFrom(res, ep);
      if (streams.length) return streams;
      // yedek: bolum sayfasindaki diger oynatici kaynaklari (?player=ID)
      var alts = [];
      for (var i = 0; i < ep.sources.length; i++) {
        var s2 = ep.sources[i];
        if (s2.href && String(s2.href).indexOf('player=') >= 0 && alts.length < 2) alts.push(s2.href);
      }
      var idx = 0;
      function tryAlt() {
        if (idx >= alts.length) return streams;
        var href = alts[idx++];
        console.log(logPrefix + ' yedek kaynak deneniyor: ' + href);
        return getPage(BASE_URL + href).then(function (html2) {
          var ep2 = normalizeEpisode(html2, BASE_URL + href);
          if (!ep2.enc || !ep2.k) throw new Error('yedekte enc yok');
          var emb2 = decryptEnc(ep2.enc, ep2.k);
          if (String(emb2).indexOf('//') === 0) emb2 = 'https:' + emb2;
          return resolveEmbed(emb2, logPrefix);
        }).then(function (res2) {
          var st2 = streamsFrom(res2, ep);
          if (st2.length) return st2;
          return tryAlt();
        }).catch(function () {
          return tryAlt();
        });
      }
      return tryAlt();
    });
  });
}

// ==========================================================================================
// 10) NUVIO CIKIS + getStreams ANA GIRISI
// ==========================================================================================

function getStreams(id, mediaType, season, episode) {
  if (mediaType === 'movie') return Promise.resolve([]);
  var rid = Math.floor(Math.random() * 900000 + 100000);
  var logPrefix = '[DiziWatch][rid:' + rid + ']';
  console.log(logPrefix + ' getStreams start { id: ' + id + ', S: ' + season + ', E: ' + episode + ' }');

  return resolveMeta(id, mediaType).then(function (meta) {
    var nameIdx = 0;
    function nextName() {
      if (nameIdx >= meta.names.length) {
        throw new Error('diziwatch uzerinde bulunamadi: ' + meta.names.join(' / '));
      }
      var q = meta.names[nameIdx++];
      if (!q) return nextName();
      return searchSite(q).then(function (list) {
        var cands = rankCandidates(list, meta.names, meta.year);
        console.log(logPrefix + ' arama "' + q + '" -> ' + list.length + ' sonuc, ' + cands.length + ' aday');
        if (!cands.length) return nextName();
        return episodeToStreams(cands[0].slug, season, episode, logPrefix).catch(function (err) {
          console.log(logPrefix + ' aday 1 basarisiz (' + (err && err.message ? err.message : err) + '), sonraki aday');
          if (cands.length > 1) return episodeToStreams(cands[1].slug, season, episode, logPrefix);
          throw err;
        });
      });
    }
    return nextName();
  }).then(function (streams) {
    console.log(logPrefix + ' tamamlandi: ' + streams.length + ' akis');
    return streams;
  }).catch(function (err) {
    console.log(logPrefix + ' HATA: ' + (err && err.message ? err.message : err));
    return [];
  });
}

// Nuvio yerel scraper sozlesmesi
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getStreams: getStreams,
    _internals: {
      sha256Bytes: sha256Bytes,
      sha512Bytes: sha512Bytes,
      hmacSha512: hmacSha512,
      pbkdf2Sha512: pbkdf2Sha512,
      aes256CbcDecrypt: aes256CbcDecrypt,
      decryptEnc: decryptEnc,
      solveGate: solveGate,
      b64ToBytes: b64ToBytes,
      hexToBytes: hexToBytes,
      utf8Bytes: utf8Bytes,
      bytesUtf8: bytesUtf8,
      collectRsc: collectRsc,
      findJsonObject: findJsonObject,
      findJsonArray: findJsonArray,
      parseJsonLd: parseJsonLd,
      normalizeEpisode: normalizeEpisode,
      extractNpConfig: extractNpConfig,
      resolveEmbed: resolveEmbed,
      searchSite: searchSite,
      rankCandidates: rankCandidates,
      toGoogleProxy: toGoogleProxy,
    },
  };
}

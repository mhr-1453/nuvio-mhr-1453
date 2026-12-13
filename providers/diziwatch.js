
// ==========================================================================================
// 5) RSC (React Server Component) PAYLOAD AYRISTIRMA
// ==========================================================================================

/** JS string literal govdesini cozer; bilinmeyen escape'leri oldugu gibi birakir. */
function decodeJsStringBody(s) {
  var out = '', i, c, n;
  for (i = 0; i < s.length; i++) {
    c = s.charAt(i);
    if (c !== '\\') { out += c; continue; }
    i++;
    n = s.charAt(i);
    if (n === 'n') out += '\n';
    else if (n === 't') out += '\t';
    else if (n === 'r') out += '\r';
    else if (n === 'b') out += '\b';
    else if (n === 'f') out += '\f';
    else if (n === 'v') out += '\v';
    else if (n === '0') out += '\0';
    else if (n === 'u') {
      if (s.charAt(i + 1) === '{') {
        var end = s.indexOf('}', i + 2);
        if (end > 0) {
          var cp = parseInt(s.substring(i + 2, end), 16);
          if (!isNaN(cp)) {
            if (cp > 0xffff) {
              cp -= 0x10000;
              out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
            } else out += String.fromCharCode(cp);
          }
          i = end;
        }
      } else {
        var hex = s.substring(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 4; }
        else out += 'u';
      }
    } else if (n === 'x') {
      var hx = s.substring(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hx)) { out += String.fromCharCode(parseInt(hx, 16)); i += 2; }
      else out += 'x';
    } else if (n === '\n') { /* devam */ }
    else if (n === '') { /* son */ }
    else out += n;
  }
  return out;
}

/** Next.js RSC payload toplar: self.__next_f.push([1,"..."]) bloklari. */
function collectRsc(html) {
  var re = /self\.__next_f\.push\(\[1,([\s\S]*?)\]\)/g;
  var m, raw = '';
  while ((m = re.exec(html)) !== null) {
    var body = m[1].trim();
    if (body.charAt(0) === '"') body = body.substring(1);
    if (body.charAt(body.length - 1) === '"') body = body.substring(0, body.length - 1);
    raw += body;
  }
  return { text: decodeJsStringBody(raw), raw: raw };
}

function matchBraces(text, start) {
  var depth = 0, inStr = false, esc = false, i, c;
  for (i = start; i < text.length; i++) {
    c = text.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function matchBrackets(text, start) {
  var depth = 0, inStr = false, esc = false, i, c;
  for (i = start; i < text.length; i++) {
    c = text.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function _skipWs(text, i) {
  while (i < text.length && /\s/.test(text.charAt(i))) i++;
  return i;
}

function findJsonObject(text, key) {
  var needle = '"' + key + '":';
  var from = 0, idx, i, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    i = _skipWs(text, idx + needle.length);
    if (text.charAt(i) !== '{') { from = idx + needle.length; continue; }
    end = matchBraces(text, i);
    if (end < 0) { from = idx + needle.length; continue; }
    try { return JSON.parse(text.substring(i, end + 1)); } catch (e) { /* bozuk parcaya gec */ }
    from = idx + needle.length;
  }
  return null;
}

function findJsonArray(text, key) {
  var needle = '"' + key + '":';
  var from = 0, idx, i, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    i = _skipWs(text, idx + needle.length);
    if (text.charAt(i) !== '[') { from = idx + needle.length; continue; }
    end = matchBrackets(text, i);
    if (end < 0) { from = idx + needle.length; continue; }
    try { return JSON.parse(text.substring(i, end + 1)); } catch (e) { /* bozuk parcaya gec */ }
    from = idx + needle.length;
  }
  return null;
}

function parseJsonLd(html) {
  var out = [];
  var re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var raw = m[1].trim();
    try { out.push(JSON.parse(raw)); }
    catch (e) {
      try { out.push(JSON.parse(raw.replace(/[\u0000-\u001f]/g, ''))); } catch (e2) { /* atla */ }
    }
  }
  return out;
}

function pickJsonLd(blocks, type) {
  var i, b;
  for (i = 0; i < blocks.length; i++) {
    b = blocks[i];
    if (!b || typeof b !== 'object') continue;
    if (b['@type'] === type) return b;
    if (Object.prototype.toString.call(b['@type']) === '[object Array]' && b['@type'].indexOf(type) >= 0) return b;
    if (b['@graph'] && Object.prototype.toString.call(b['@graph']) === '[object Array]') {
      for (var j = 0; j < b['@graph'].length; j++) {
        if (b['@graph'][j] && b['@graph'][j]['@type'] === type) return b['@graph'][j];
      }
    }
  }
  return null;
}

/** RSC icindeki "slots" (mj*) nesnesini bulur. */
function findSlotsObject(text) {
  var needle = '"slots":{';
  var from = 0, idx, start, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    start = idx + needle.length - 1;
    end = matchBraces(text, start);
    if (end > 0) {
      try {
        var obj = JSON.parse(text.substring(start, end + 1));
        if (obj && (obj.mjTitle || obj.mjImdb || obj.mjGenres)) return obj;
      } catch (e) { /* devam */ }
    }
    from = idx + needle.length;
  }
  return null;
}

/** Dizi/bolum sayfasindaki "data" nesnesini (seasons/episodes) bulur. */
function findSeriesData(text) {
  var needle = '"data":{';
  var from = 0, idx, start, end;
  while (from < text.length) {
    idx = text.indexOf(needle, from);
    if (idx < 0) return null;
    start = idx + needle.length - 1;
    end = matchBraces(text, start);
    if (end > 0) {
      try {
        var obj = JSON.parse(text.substring(start, end + 1));
        if (obj && (obj.seasons || obj.mjTitle || obj.title)) return obj;
      } catch (e) { /* devam */ }
    }
    from = idx + needle.length;
  }
  return null;
}

// ==========================================================================================
// 6) BOLUM SAYFASI AYRISTIRMA
// ==========================================================================================

function normalizeEpisode(html, url) {
  var ld = parseJsonLd(html);
  var epLd = pickJsonLd(ld, 'TVEpisode') || pickJsonLd(ld, 'Movie') || pickJsonLd(ld, 'VideoObject');
  var text = collectRsc(html).text;
  var player = findJsonObject(text, 'player') || {};
  var data = findSeriesData(text) || {};
  var uS = (String(url).match(/\/sezon-(\d+)/) || [])[1];
  var uE = (String(url).match(/\/bolum-(\d+)/) || [])[1];
  var sources = [];
  var cfgSources = player.sources || [];
  for (var i = 0; i < cfgSources.length; i++) {
    var s = cfgSources[i];
    sources.push({
      label: s.label || '',
      quality: s.quality || '',
      href: s.href || null,
      active: !!s.on,
      dub: !!s.dub,
    });
  }
  return {
    url: url,
    title: player.title || (epLd && epLd.name) || '',
    seriesTitle: data.title || '',
    season: data.seasonNo != null ? data.seasonNo : (uS ? parseInt(uS, 10) : null),
    episode: data.episodeNo != null ? data.episodeNo : (uE ? parseInt(uE, 10) : null),
    language: player.language || null,
    sources: sources,
    enc: player.enc || null,
    k: player.k || null,
    blocked: player.error || null,
  };
}

/** iframe sayfasindaki window.NP_CONFIG nesnesini cikarir. */
function extractNpConfig(html) {
  var start = html.indexOf('window.NP_CONFIG');
  if (start < 0) return null;
  var braceStart = html.indexOf('{', start);
  if (braceStart < 0) return null;
  var end = html.indexOf('window.localStorage2', braceStart);
  if (end < 0) end = html.indexOf('</script>', braceStart);
  if (end < 0) return null;
  var json = html.substring(braceStart, end).trim().replace(/;\s*$/, '');
  var last = json.lastIndexOf('}');
  if (last >= 0) json = json.substring(0, last + 1);
  try { return JSON.parse(json); } catch (e) { /* toleransli cozum */ }
  try { return JSON.parse(json.replace(/,\s*([}\]])/g, '$1')); } catch (e2) { return null; }
}

function _isArray(v) {
  return Object.prototype.toString.call(v) === '[object Array]';
}

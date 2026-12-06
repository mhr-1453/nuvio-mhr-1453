#!/usr/bin/env node
// ==========================================================================================
// Nuvio provider uretici (engine + site config -> providers/<id>.js tek dosya)
// ------------------------------------------------------------------------------------------
// Kullanim: node engine/build.js <site-id>
//   engine/nuvio-engine.js        ortak motor (SITE_CONFIG bekler)
//   engine/sites/<id>.config.js   site config'i (var SITE_CONFIG = {...})
// Cikti: providers/<id>.js
//   1. baslik yorumu (uretim bilgisi)
//   2. SITE_CONFIG (config dosyasindan aynen)
//   3. motor govdesi
//   4. module.exports
// Boylece Nuvio'nun tek dosya provider sozlesmesi korunur ve motor tek noktadan yonetilir.
// ==========================================================================================

'use strict';
const fs = require('fs');
const path = require('path');

const siteId = process.argv[2];
if (!siteId) {
  console.error('Kullanim: node engine/build.js <site-id>');
  process.exit(1);
}

const root = path.join(__dirname, '..');
const enginePath = path.join(root, 'engine', 'nuvio-engine.js');
const configPath = path.join(root, 'engine', 'sites', siteId + '.config.js');
const outPath = path.join(root, 'providers', siteId + '.js');

if (!fs.existsSync(enginePath)) { console.error('motor bulunamadi: ' + enginePath); process.exit(1); }
if (!fs.existsSync(configPath)) { console.error('config bulunamadi: ' + configPath); process.exit(1); }

const engine = fs.readFileSync(enginePath, 'utf8').trim();
const config = fs.readFileSync(configPath, 'utf8').trim();

// motorun basindaki buyuk yorum bloklarini ciktiya bir kez, uretim bilgisiyle tasi
const banner =
  '// ==========================================================================================\n' +
  '// ' + siteId + ' Scraper for Nuvio Local Scrapers\n' +
  '// ------------------------------------------------------------------------------------------\n' +
  '// Nuvio ortak motoru (engine/nuvio-engine.js) ile engine/sites/' + siteId + '.config.js\n' +
  "// birlestirilerek uretilmistir (node engine/build.js " + siteId + "). Elle DUZENLEMEYIN;\n" +
  '// degisikligi config dosyasinda veya motorda yapip yeniden uretin.\n' +
  '// NUVIO SOZLESMESI: module.exports = { getStreams }\n' +
  '// ==========================================================================================\n\n';

// config'ten sadece SITE_CONFIG blokunu al (onundeki yorumlar ciktiya tasinmaz)
const cfgIdx = config.indexOf('var SITE_CONFIG');
if (cfgIdx === -1) {
  console.error('HATA: config dosyasinda "var SITE_CONFIG" bulunamadi.');
  process.exit(1);
}
const cfgBlock = config.substring(cfgIdx).trim();

const output =
  banner +
  cfgBlock + '\n\n' +
  engine + '\n\n' +
  'module.exports = { getStreams: NuvioEngine.getStreams, _internals: NuvioEngine._internals };\n';

fs.writeFileSync(outPath, output);
console.log('uretildi: ' + outPath + ' (' + output.length + ' bayt)');

// config'in gercekten icinde SITE_CONFIG tasiyip tasimadigini kontrol (guvenlik)
if (output.indexOf('var SITE_CONFIG') === -1) {
  console.error('HATA: SITE_CONFIG ciktiya gomulmedi! config dosyasi formatina bakin.');
  process.exit(1);
}

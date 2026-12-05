/**
 * Rebuild index.html from bootstrap.html + all-cars-from-db.json (+ plates).
 *
 *   node update-index-html-with-new-cars.js
 *
 * The datasets are embedded gzip-compressed + base64-encoded in
 * <script type="application/octet-stream"> blocks and inflated in the browser
 * with DecompressionStream (see Scraper/car-data-embed.js):
 *
 *   id="car-data"    <- all-cars-from-db.json      (Car table)
 *   id="plate-data"  <- all-plates-from-db.json    (Plate table)
 *
 * Both are optional but at least one must be present; a missing plates export is
 * a warning (the page still ships cars), a missing cars export is fatal.
 */

const fs = require('fs');
const path = require('path');
const embed = require('./Scraper/car-data-embed');
const plateIntel = require('./Scraper/plate-intel');

const root = __dirname;
const templatePath = path.join(root, 'bootstrap.html');
const carsPath = path.join(root, 'all-cars-from-db.json');
const platesPath = path.join(root, 'all-plates-from-db.json');
const outputPath = path.join(root, 'index.html');

function fail(message, code = 1) {
  console.error(`ERROR: ${message}`);
  process.exit(code);
}

function readExport(file, key) {
  const raw = fs.readFileSync(file, 'utf-8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail(`${path.basename(file)} is not valid JSON: ${err.message}`);
  }
  const rows = parsed[key] || (Array.isArray(parsed) ? parsed : []);
  if (!Array.isArray(rows)) fail(`${path.basename(file)} has no "${key}" array`);
  return rows;
}

function embedDataset(html, value, key, dataId, label) {
  // `value` is either a row array (cars) or a wrapper object (plates, which also
  // carries the deal benchmarks).
  const payload = JSON.stringify(key ? { [key]: value } : value);
  const rowCount = Array.isArray(value) ? value.length : (value.Plate || []).length;
  const t0 = Date.now();
  const base64 = embed.compressStringToBase64(payload);
  const html2 = embed.setDataBlock(html, base64, dataId);
  console.log(
    `${label.padEnd(12)}: ${String(rowCount).padStart(7)} rows  ` +
    `${(payload.length / 1048576).toFixed(1)} MB -> ${(base64.length / 1048576).toFixed(1)} MB ` +
    `(${(100 - (base64.length / payload.length) * 100).toFixed(1)}% smaller, ${((Date.now() - t0) / 1000).toFixed(1)}s)`
  );
  return { html: html2, base64 };
}

function main() {
  if (!fs.existsSync(templatePath)) fail(`template not found: ${templatePath}`);
  if (!fs.existsSync(carsPath)) fail(`car export not found: ${carsPath} (run: npm run export:all)`);

  let template = fs.readFileSync(templatePath, 'utf-8');

  // The plate dashboard analyses numbers with the SAME rules the benchmarks were
  // built with. Rather than maintain a second copy in the template (and let the
  // two drift until "good deals" compare against the wrong cohort), inject the
  // source of truth here.
  const RULES_MARKER = '/*__PATTERN_RULES__*/';
  if (template.includes(RULES_MARKER)) {
    template = template.replace(RULES_MARKER, plateIntel.patternRuleSource());
  } else {
    console.warn('WARNING: pattern-rules marker missing from bootstrap.html; the plate dashboard may not work.');
  }
  if (template.includes('"listingId"')) {
    fail('bootstrap.html still contains inline car data.\n' +
      '       Run: node Scraper/migrate-template.js');
  }

  console.log('reading', (fs.statSync(carsPath).size / 1048576).toFixed(1), 'MB from', path.basename(carsPath));
  const cars = readExport(carsPath, 'Car');
  if (cars.length === 0) fail('all-cars-from-db.json contains 0 cars - refusing to publish an empty page');
  console.log(`cars to embed: ${cars.length}`);

  let plates = null;
  if (fs.existsSync(platesPath)) {
    plates = readExport(platesPath, 'Plate');
    console.log(`plates to embed: ${plates.length}`);
  } else {
    console.warn(`WARNING: ${path.basename(platesPath)} not found - the Plates view will be empty.`);
    console.warn('         Run: npm run export:plates');
  }

  let html = template;
  const carBlock = embedDataset(html, cars, 'Car', 'car-data', 'cars');
  html = carBlock.html;

  let plateBlock = null;
  if (plates && plates.length) {
    // Benchmark metadata rides along with the plates: it is derived from the
    // same rows, so the page can score deals without shipping the whole
    // computation again. Built here (not in the browser) so a page that never
    // opens the Plates view costs nothing.
    const benchmarks = plateIntel.computePlatePatterns(plates);
    const payload = {
      Plate: plates,
      bench: {
        cohorts: benchmarks.cohorts,
        // The plain-plate baselines are what "is this a good deal?" is measured
        // against; without them every nice number looks overpriced.
        plainCohorts: benchmarks.plainCohorts,
        patternStats: benchmarks.patternStats,
        patternPremium: benchmarks.patternPremium,
        totals: benchmarks.totals,
        junkPriceFloor: plateIntel.JUNK_PRICE_FLOOR,
      },
    };
    plateBlock = embedDataset(html, payload, null, 'plate-data', 'plates');
    html = plateBlock.html;
  }

  // Guard: this must not have touched the dashboard code (see car-data-embed.js
  // for the regression this protects against).
  embed.assertEmbeddable(html, { minBytes: 20000 });
  if (embed.readDataBlock(html, 'car-data') !== carBlock.base64) fail('car data block does not match what was written');
  if (plateBlock && embed.readDataBlock(html, 'plate-data') !== plateBlock.base64) {
    fail('plate data block does not match what was written');
  }

  const totalMb = html.length / 1048576;
  fs.writeFileSync(outputPath, html, 'utf-8');
  console.log(`\nwrote ${outputPath}`);
  console.log(`index.html   : ${totalMb.toFixed(1)} MB (GitHub Pages limit: 100 MB)`);
  if (totalMb > 95) console.warn('WARNING: approaching the 100 MB GitHub Pages file limit.');
  console.log(`cars embedded: ${cars.length} (no cap)`);
  console.log(`plates embedded: ${plates ? plates.length : 0}`);
  if (plates && plates.length) {
    const b = plateIntel.computePlatePatterns(plates);
    console.log(`deal benchmarks: ${Object.keys(b.cohorts).length} cohorts over ${b.totals.scored} priced plates`);
  }
}

main();

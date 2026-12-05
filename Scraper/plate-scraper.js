/**
 * Dubizzle UAE number-plate scraper (Algolia).
 *
 * Scrapes https://uae.dubizzle.com/motors/number-plates/ - the plate-resale
 * category - and writes the same `<ISO>-<count>.json` queue format the car
 * scraper uses, but into its own directory so the two datasets can never be
 * confused:
 *
 *   Scraper/unprocessed-plates/   (consumed by save-plates-to-db.js)
 *   Scraper/processed-plates/     (archive)
 *
 * Why a separate file at all, when the cars and plates live in the same Algolia
 * index? The two categories have almost no fields in common, they are imported
 * into different tables, and their sanity floors differ by an order of
 * magnitude (8.4k plates vs 33k cars). Sharing one queue directory would mean
 * save-to-db.js had to sniff the shape of every record before deciding which
 * table it belongs in - exactly the kind of coupling that lets 8k plates leak
 * into the Car table.
 *
 * Usage:
 *   node Scraper/plate-scraper.js                    # full run
 *   node Scraper/plate-scraper.js --limit 200        # smoke test
 *   node Scraper/plate-scraper.js --out ../tmp.json  # custom output path
 *   node Scraper/plate-scraper.js --dry-run          # count only, write nothing
 *
 * The category is currently ~8,450 listings, i.e. below Algolia's 10,000-hits-
 * per-query ceiling, so no partitioning is needed - but the partition fallback
 * is kept (by emirate) in case the category grows past the cap.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');

const config = require('./algolia-config');
const { mapPlateHit } = require('./plate-mapper');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = { limit: null, out: null, dryRun: false, credentials: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') args.limit = parseInt(argv[++i], 10);
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--credentials') args.credentials = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--quiet') args.quiet = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (/^\d+$/.test(a)) args.limit = parseInt(a, 10);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Dubizzle number-plate scraper (Algolia)

  --limit N         stop after N plates (smoke testing)
  --out FILE        write the JSON to FILE instead of Scraper/unprocessed-plates/
  --credentials F   load {appId, apiKey, index} from F (JSON)
  --dry-run         fetch and validate but write no file
  --quiet           only log warnings/errors and the final summary`);
  process.exit(0);
}

const log = (...m) => { if (!args.quiet) console.log(...m); };
const warn = (...m) => console.warn(...m);

const OUTPUT_DIR = path.join(__dirname, 'unprocessed-plates');

let credentials = { appId: config.APP_ID, apiKey: config.API_KEY, index: config.INDEX };
function applyCredentials(loaded, source) {
  credentials = {
    appId: loaded.appId || loaded.algolia_app_id || credentials.appId,
    apiKey: loaded.apiKey || loaded.algolia_app_key || credentials.apiKey,
    index: loaded.index || loaded.algoliaIndexName || credentials.index,
  };
  log(`Using credentials from ${source}`);
}

if (args.credentials) {
  const file = path.resolve(args.credentials);
  if (!fs.existsSync(file)) {
    console.error(`Credentials file not found: ${file}`);
    process.exit(1);
  }
  applyCredentials(JSON.parse(fs.readFileSync(file, 'utf-8')), file);
} else {
  // Same checked-in override the car scraper honours.
  const credFile = path.join(__dirname, 'algolia-credentials.json');
  if (fs.existsSync(credFile)) applyCredentials(JSON.parse(fs.readFileSync(credFile, 'utf-8')), credFile);
}

const HOSTS = [
  `${credentials.appId}-dsn.algolia.net`,
  `${credentials.appId}.algolia.net`,
  `${credentials.appId}-1.algolianet.com`,
  'algolia.dubizzle.com',
];

// ---------------------------------------------------------------------------
// HTTP (same transport as scraper.js - one place to fix if Algolia moves)
// ---------------------------------------------------------------------------
const agent = new https.Agent({ keepAlive: true, maxSockets: Math.max(4, config.CONCURRENCY) });
let activeHost = HOSTS[0];

function rawPost(hostname, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = https.request({
      hostname,
      path: urlPath,
      method: 'POST',
      agent,
      headers: {
        'x-algolia-application-id': credentials.appId,
        'x-algolia-api-key': credentials.apiKey,
        'content-type': 'application/json',
        'content-length': payload.length,
        'accept-encoding': 'gzip',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      timeout: 60000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
        } catch (e) { /* leave as-is */ }
        resolve({ status: res.statusCode, body: buf.toString('utf-8') });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function algoliaQuery(params) {
  let lastErr;
  for (let attempt = 0; attempt < config.RETRIES; attempt++) {
    for (const host of [activeHost, ...HOSTS.filter((h) => h !== activeHost)]) {
      try {
        const res = await rawPost(host, `/1/indexes/${credentials.index}/query`, { params });
        if (res.status === 200) {
          activeHost = host;
          return JSON.parse(res.body);
        }
        lastErr = new Error(`HTTP ${res.status}: ${res.body.slice(0, 300)}`);
        if (res.status === 401 || res.status === 403) {
          throw new Error(
            `Algolia rejected the credentials (${res.status}).\n` +
            `  ${res.body.slice(0, 200)}\n` +
            '  The public search key has probably rotated. See README -> "If the key rotates".'
          );
        }
        if (res.status !== 429 && res.status < 500) break;
      } catch (err) {
        if (err.message && err.message.startsWith('Algolia rejected')) throw err;
        lastErr = err;
      }
    }
    if (attempt < config.RETRIES - 1) {
      const delay = config.RETRY_DELAY_MS * Math.pow(2, attempt);
      warn(`Algolia query failed (attempt ${attempt + 1}/${config.RETRIES}), retrying in ${delay}ms: ${lastErr && lastErr.message}`);
      await sleep(delay);
    }
  }
  throw lastErr || new Error('Algolia query failed');
}

const enc = encodeURIComponent;
const PLATE_FILTER = config.PLATE_FILTER;

async function countFor(filter) {
  const res = await algoliaQuery(`query=&hitsPerPage=0&filters=${enc(filter)}`);
  return res.nbHits || 0;
}

/**
 * Split the category by emirate when it exceeds Algolia's 10,000-hit ceiling.
 * (Not needed at today's 8,450 listings; kept so the scraper degrades instead of
 * silently truncating if the category grows.)
 */
async function buildPartitions(baseFilter) {
  const total = await countFor(baseFilter);
  if (total <= 10000) return [{ filter: baseFilter, expected: total, label: 'all' }];

  log(`Category has ${total} listings, above the 10,000/query cap - partitioning by emirate...`);
  const facetRes = await algoliaQuery(
    `query=&hitsPerPage=0&facets=${enc('category_v2.slug_paths')}&maxValuesPerFacet=1000&filters=${enc(baseFilter)}`
  );
  const facet = (facetRes.facets && facetRes.facets['category_v2.slug_paths']) || {};
  const childRe = /^motors\/number-plates\/[^/]+$/;

  const partitions = [];
  let covered = 0;
  for (const [slug, count] of Object.entries(facet)) {
    if (!childRe.test(slug) || !count) continue;
    partitions.push({
      filter: `${baseFilter} AND category_v2.slug_paths:"${slug}"`,
      expected: count,
      label: slug.replace('motors/number-plates/', ''),
    });
    covered += count;
  }

  if (covered < total) {
    // Listings whose slug path is shorter than an emirate (should not happen,
    // but silence here would mean quietly missing listings).
    warn(`  emirate partitions cover ${covered}/${total}; ${total - covered} listings have no emirate slug`);
  }
  if (partitions.some((p) => p.expected > 10000)) {
    throw new Error('an emirate partition still exceeds the 10,000-hit cap; add a second partition level');
  }
  return partitions;
}

async function fetchPartition(partition, onHit, shouldStop) {
  let page = 0;
  let fetched = 0;
  let nbPages = 1;
  do {
    if (shouldStop && shouldStop()) break;
    const params = `query=&hitsPerPage=${config.HITS_PER_PAGE}&page=${page}&filters=${enc(partition.filter)}`;
    const res = await algoliaQuery(params);

    if (res.message && /can only fetch the 10000 hits/i.test(res.message)) {
      warn(`Hit the 10,000-hit cap on ${partition.label} at page ${page}.`);
      break;
    }

    const hits = res.hits || [];
    nbPages = res.nbPages || 1;
    for (const hit of hits) {
      if (shouldStop && shouldStop()) break;
      onHit(hit);
    }
    fetched += hits.length;
    page++;
    if (!hits.length) break;
    if (page >= config.MAX_PAGES_PER_PARTITION) {
      warn(`Stopped ${partition.label} at MAX_PAGES_PER_PARTITION=${config.MAX_PAGES_PER_PARTITION}`);
      break;
    }
  } while (page < nbPages);

  return fetched;
}

async function mapConcurrent(items, limit, worker) {
  let next = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

// ---------------------------------------------------------------------------
// Validation - the Plate columns are narrower than the Car columns, so a wrong
// runtime type must be caught before save-plates-to-db.js sees the file.
// ---------------------------------------------------------------------------
const PLATE_SCHEMA_TYPES = {
  listingId: 'string',
  plateNumber: 'string', plateCode: 'string', plateStyle: 'string',
  emirate: 'string', plateType: 'string', categorySlug: 'string',
  title: 'string', sellerType: 'string', location: 'string',
  neighbourhood: 'string', detailPageUrl: 'string', thumbnailUrl: 'string',
  plateNumberLength: 'int', price: 'int', preDiscountPrice: 'int',
  discountPercentage: 'int',
  isPremium: 'bool', isNegotiable: 'bool', isVerifiedUser: 'bool',
  createdAt: 'string', added: 'string',
};

function typeProblems(plates) {
  const problems = new Map();
  const add = (field, got, sample) => {
    if (!problems.has(field)) problems.set(field, { count: 0, got, sample });
    problems.get(field).count++;
  };

  for (const plate of plates) {
    if (!plate.listingId) add('listingId', 'missing', JSON.stringify(plate).slice(0, 80));
    for (const [field, want] of Object.entries(PLATE_SCHEMA_TYPES)) {
      const value = plate[field];
      if (value === null || value === undefined) continue;
      const got = Array.isArray(value) ? 'array' : typeof value;
      let ok;
      if (want === 'string') ok = got === 'string';
      else if (want === 'int') ok = got === 'number' && Number.isInteger(value);
      else if (want === 'bool') ok = got === 'boolean';
      else ok = true;
      if (!ok) add(field, got, JSON.stringify(value).slice(0, 80));
    }
  }
  return problems;
}

function summarise(plates) {
  const total = plates.length || 1;
  const has = (fn) => plates.filter(fn).length;
  const stats = {
    plates: plates.length,
    price: has((p) => p.price !== null),
    plateNumber: has((p) => p.plateNumber),
    plateCode: has((p) => p.plateCode),
    plateStyle: has((p) => p.plateStyle),
    digits: has((p) => p.plateNumberLength !== null),
    emirate: has((p) => p.emirate),
    plateType: has((p) => p.plateType),
    detailPageUrl: has((p) => p.detailPageUrl),
    thumbnailUrl: has((p) => p.thumbnailUrl),
    added: has((p) => p.added),
  };
  stats.percentages = Object.fromEntries(
    Object.entries(stats).filter(([k]) => k !== 'plates')
      .map(([k, v]) => [k, `${((v / total) * 100).toFixed(1)}%`])
  );
  return stats;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const started = Date.now();
  log('--- Dubizzle number-plate scraper (Algolia) ---');
  log(`Index: ${credentials.index}  App: ${credentials.appId}`);
  log(`Filter: ${PLATE_FILTER}`);

  const partitions = await buildPartitions(PLATE_FILTER);
  const expected = partitions.reduce((a, p) => a + p.expected, 0);
  log(`Planned ${partitions.length} partition(s), ~${expected} listings.`);

  const seen = new Set();
  const plates = [];
  let processedHits = 0;
  let unmapped = 0;
  let partitionErrors = 0;
  const failedPartitions = [];

  const budget = args.limit || Infinity;
  const shouldStop = () => plates.length >= budget;
  const ordered = [...partitions].sort((a, b) => (b.expected || 0) - (a.expected || 0));

  await mapConcurrent(ordered, config.CONCURRENCY, async (partition) => {
    if (shouldStop()) return;
    let startedFetching = false;
    try {
      const fetched = await fetchPartition(partition, (hit) => {
        startedFetching = true;
        processedHits++;
        const plate = mapPlateHit(hit);
        if (!plate) { unmapped++; return; }
        if (seen.has(plate.listingId)) return;
        seen.add(plate.listingId);
        plates.push(plate);
      }, shouldStop);
      log(`  ${partition.label}: ${fetched} hits (total unique: ${plates.length})`);
    } catch (err) {
      if (startedFetching && !shouldStop()) {
        partitionErrors++;
        failedPartitions.push(partition.label);
        warn(`  ${partition.label}: FAILED - ${err.message}`);
      }
    }
  });

  const stats = summarise(plates);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  console.log('\n--- Plate scrape summary ---');
  console.log(`Partitions:        ${partitions.length} (${partitionErrors} failed)`);
  console.log(`Hits processed:    ${processedHits}`);
  console.log(`Unique plates:     ${plates.length}`);
  console.log(`Unmappable hits:   ${unmapped}`);
  console.log(`Duration:          ${seconds}s`);
  console.log('Field coverage:');
  for (const [k, v] of Object.entries(stats.percentages)) {
    console.log(`  ${k.padEnd(16)} ${String(stats[k]).padStart(6)}  (${v})`);
  }

  if (partitionErrors > 0) {
    console.error(`\nERROR: ${partitionErrors} partition(s) failed; refusing to write a partial file.`);
    failedPartitions.slice(0, 20).forEach((p) => console.error(`  - ${p}`));
    console.error('Re-run the scraper (it is idempotent) or raise SCRAPE_RETRIES.');
    process.exit(2);
  }

  if (plates.length < config.MIN_EXPECTED_PLATES && !args.limit) {
    console.error(`\nERROR: only ${plates.length} plates found (minimum ${config.MIN_EXPECTED_PLATES}).`);
    console.error('This usually means the Algolia key/params changed. Nothing was written.');
    process.exit(3);
  }

  if (plates.length === 0) {
    console.error('\nERROR: no plates scraped. Nothing written.');
    process.exit(3);
  }

  const problems = typeProblems(plates);
  if (problems.size > 0) {
    console.error('\nERROR: output would not satisfy the Plate schema; refusing to write.');
    for (const [field, info] of problems) {
      console.error(`  ${field}: ${info.count} row(s) got ${info.got} (e.g. ${info.sample})`);
    }
    console.error('This is a mapper bug - please report the fields above.');
    process.exit(4);
  }

  if (args.dryRun) {
    log('\n--dry-run: no file written.');
    return;
  }

  const timestamp = new Date().toISOString().replace(/:/g, '-').slice(0, 19);
  const outPath = args.out
    ? path.resolve(args.out)
    : path.join(OUTPUT_DIR, `${timestamp}-${plates.length}.json`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(plates));
  console.log(`\nWrote ${plates.length} plates to ${outPath}`);
  console.log('Next: npm run db:save-plates');
}

main().catch((err) => {
  console.error('\nFATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});

/**
 * Tests for the number-plate pipeline: mapper unit tests, a live API smoke test
 * and an end-to-end import into a throwaway database.
 *
 *   node Scraper/test-plates.js             # mapper + live scrape + DB import
 *   node Scraper/test-plates.js --offline   # mapper + DB import only (no network)
 *
 * The mapper fixtures are shaped exactly like real `motors/number-plates` hits
 * from the `motors.com` index (verified against all 8,450 live listings), so the
 * field mapping is pinned without touching Dubizzle or Algolia.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  mapPlateHit, isPlateHit, normaliseDigitCount, EMIRATE_NAMES, decodePlateCodeEnum,
} = require('./plate-mapper');
const config = require('./algolia-config');

const offline = process.argv.includes('--offline');
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A current hit: 4-digit Dubai private-car plate with a readable code. */
const dubaiHit = {
  uuid: '22fb332c722b4b7fa3f0d6ef5e5dedd6',
  name: { en: '1100', ar: '1100' },
  price: 119000,
  added: 1783370210,
  created_at: 1783370320,
  is_premium: false,
  is_verified_user: true,
  seller_account_type: 'IN',
  plate_number_length: 4,
  plate_code: 0,
  photo_thumbnails: ['https://dbz-images.dubizzle.com/x.png?impolicy=lpv'],
  absolute_url: { en: 'https://dubai.dubizzle.com/motors/number-plates/dubai-plate/private-car/x---22fb/' },
  permalink: 'https://dubizzle.com/s/abc',
  location_list: { en: ['UAE', 'Dubai'] },
  neighbourhood: { en: 'Deira' },
  category: { slug: ['number-plates', 'dubai-plate', 'private-car'] },
  details: {
    'Plate number': { en: { label: 'Plate number', value: 1100 } },
    'Number of digits': { en: { label: 'Number of digits', value: 4 } },
    'Plate code': { en: { label: 'Plate code', value: 'AA' } },
    'Plate style': { en: { label: 'Plate style', value: 'New Design' } },
    Price: { en: { label: 'Price', value: 119000 } },
  },
};

/** A current hit carrying a promotion. */
const discountedHit = JSON.parse(JSON.stringify(dubaiHit));
discountedHit.uuid = 'promo1';
discountedHit.price = 90000;
discountedHit.pre_discount_price = 120000;
discountedHit.discount_percentage = 25;

/** A minimal hit: no plate code, no style, no photos - the most common shape. */
const sparseHit = {
  uuid: 'sparse1',
  price: 45000,
  added: 1700000000,
  plate_number_length: 5,
  category: { slug: ['number-plates', 'ajman-plate', 'motorcycle'] },
  location_list: { en: ['UAE', 'Ajman'] },
  details: {
    'Plate number': { en: { value: 60600 } },
    'Number of digits': { en: { value: 5 } },
  },
};

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------
console.log('Plate mapper unit tests');

test('mapPlateHit maps a current hit completely', () => {
  const p = mapPlateHit(dubaiHit);
  assert.strictEqual(p.listingId, '22fb332c722b4b7fa3f0d6ef5e5dedd6');
  assert.strictEqual(p.plateNumber, '1100');
  assert.strictEqual(p.plateNumberLength, 4);
  assert.strictEqual(p.plateCode, 'AA');
  assert.strictEqual(p.plateStyle, 'New Design');
  assert.strictEqual(p.emirate, 'Dubai');
  assert.strictEqual(p.plateType, 'Private car');
  assert.strictEqual(p.categorySlug, 'motors/number-plates/dubai-plate/private-car');
  assert.strictEqual(p.price, 119000);
  assert.strictEqual(p.sellerType, 'Individual');
  assert.strictEqual(p.location, 'Dubai, UAE');
  assert.strictEqual(p.neighbourhood, 'Deira');
  assert.strictEqual(p.detailPageUrl, dubaiHit.absolute_url.en);
  assert.strictEqual(p.thumbnailUrl, dubaiHit.photo_thumbnails[0]);
  assert.strictEqual(p.isVerifiedUser, true);
  assert.strictEqual(p.isPremium, false);
  assert.strictEqual(p.added, new Date(1783370210 * 1000).toISOString());
});

test('plateNumber stays a string so leading zeros survive', () => {
  // 0069 must not become 69: it is a distinct plate.
  const hit = JSON.parse(JSON.stringify(dubaiHit));
  hit.name = { en: '0069' };
  hit.details['Plate number'] = { en: { value: 69 } };
  const p = mapPlateHit(hit);
  assert.strictEqual(p.plateNumber, '0069');
  assert.strictEqual(typeof p.plateNumber, 'string');
});

test('the 0 placeholder never becomes a code', () => {
  // top-level plate_code is 0 on ~2,091 listings and means "no code".
  const noDetail = JSON.parse(JSON.stringify(dubaiHit));
  delete noDetail.details['Plate code'];
  noDetail.plate_code = 0;
  assert.strictEqual(mapPlateHit(noDetail).plateCode, null);

  // 7 is not in Dubai's enum either - an unknown enum yields null, never "7".
  noDetail.plate_code = 7;
  assert.strictEqual(mapPlateHit(noDetail).plateCode, null);

  // the readable code always wins over the enum
  const both = JSON.parse(JSON.stringify(dubaiHit));
  both.plate_code = 7;
  assert.strictEqual(mapPlateHit(both).plateCode, 'AA');
});

test('normaliseDigitCount rejects values that are not digit counts', () => {
  // 2091 listings carry a price or a code fragment in plate_number_length.
  assert.strictEqual(normaliseDigitCount(6000), null);
  assert.strictEqual(normaliseDigitCount(0), null);
  assert.strictEqual(normaliseDigitCount(7), null);
  assert.strictEqual(normaliseDigitCount('abc'), null);
  for (const n of [1, 2, 3, 4, 5, 6]) assert.strictEqual(normaliseDigitCount(n), n);
});

test('the digit-count trap does not leak into a plate record', () => {
  const hit = JSON.parse(JSON.stringify(dubaiHit));
  delete hit.details['Number of digits'];
  hit.plate_number_length = 6000;
  assert.strictEqual(mapPlateHit(hit).plateNumberLength, null);
});

test('every emirate slug maps to a readable name', () => {
  assert.strictEqual(EMIRATE_NAMES['dubai-plate'], 'Dubai');
  assert.strictEqual(EMIRATE_NAMES['umm-al-quwain-plate'], 'Umm Al Quwain');
  assert.strictEqual(EMIRATE_NAMES['ras-al-khaimah-plate'], 'Ras Al Khaimah');
  for (const slug of ['dubai', 'abu-dhabi', 'sharjah', 'ajman', 'fujairah', 'umm-al-quwain', 'ras-al-khaimah']) {
    const hit = JSON.parse(JSON.stringify(dubaiHit));
    hit.category = { slug: ['number-plates', `${slug}-plate`, 'private-car'] };
    const p = mapPlateHit(hit);
    assert.ok(p.emirate && p.emirate !== 'undefined', `${slug} produced no emirate`);
    assert.ok(!/-/.test(p.emirate), `${slug} leaked a slug into the emirate name: ${p.emirate}`);
  }
});

test('mapPlateHit handles a sparse hit without inventing values', () => {
  const p = mapPlateHit(sparseHit);
  assert.strictEqual(p.plateNumber, '60600');
  assert.strictEqual(p.plateNumberLength, 5);
  assert.strictEqual(p.plateCode, null);
  assert.strictEqual(p.plateStyle, null);
  assert.strictEqual(p.emirate, 'Ajman');
  assert.strictEqual(p.plateType, 'Motorcycle');
  assert.strictEqual(p.thumbnailUrl, null);
  assert.strictEqual(p.preDiscountPrice, null);
  assert.strictEqual(p.discountPercentage, null);
  assert.strictEqual(p.isNegotiable, false);
});

test('discount fields survive a promotion', () => {
  const p = mapPlateHit(discountedHit);
  assert.strictEqual(p.price, 90000);
  assert.strictEqual(p.preDiscountPrice, 120000);
  assert.strictEqual(p.discountPercentage, 25);
});

test('a seller title of just the number is replaced by a composed one', () => {
  const p = mapPlateHit(dubaiHit);
  assert.notStrictEqual(p.title, '1100');
  assert.ok(/Dubai/.test(p.title) && /1100/.test(p.title), `unhelpful title: ${p.title}`);

  // but a genuinely descriptive title is preserved verbatim
  const described = JSON.parse(JSON.stringify(dubaiHit));
  described.name = { en: 'Dubai 1100 AA - bargain' };
  assert.strictEqual(mapPlateHit(described).title, 'Dubai 1100 AA - bargain');
});

test('mapPlateHit never emits an object for any String column (prisma safety)', () => {
  const stringFields = [
    'listingId', 'plateNumber', 'plateCode', 'plateStyle', 'emirate', 'plateType',
    'categorySlug', 'title', 'sellerType', 'location', 'neighbourhood',
    'detailPageUrl', 'thumbnailUrl',
  ];
  const messy = JSON.parse(JSON.stringify(dubaiHit));
  messy.plate_number_length = { en: 4 };
  messy.name = { en: 'Title' };
  messy.details['Plate code'] = { en: { value: { id: null, name: null } } };
  const p = mapPlateHit(messy);
  for (const field of stringFields) {
    const v = p[field];
    assert.ok(v === null || typeof v === 'string', `${field} must be string|null, got ${typeof v}`);
  }
  const intFields = ['plateNumberLength', 'price', 'preDiscountPrice', 'discountPercentage'];
  for (const field of intFields) {
    const v = p[field];
    assert.ok(v === null || Number.isInteger(v), `${field} must be integer|null, got ${typeof v}`);
  }
  const boolFields = ['isPremium', 'isNegotiable', 'isVerifiedUser'];
  for (const field of boolFields) {
    const v = p[field];
    assert.ok(v === null || typeof v === 'boolean', `${field} must be boolean|null, got ${typeof v}`);
  }
});

test('mapPlateHit returns null for a hit without uuid', () => {
  assert.strictEqual(mapPlateHit({ id: 5 }), null);
  assert.strictEqual(mapPlateHit(null), null);
});

test('the numeric plate_code enum decodes to the code the site shows', () => {
  // Regression: listing 49268d65a90346ebbef0b1510a4b3a33 is titled "Dubai U 4269"
  // (URL .../dubai-u-4269-...) but displayed code "59" - the mapper was storing
  // Algolia's numeric enum instead of the letter.
  assert.strictEqual(decodePlateCodeEnum('Dubai', 59), 'U');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 39), 'A');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 64), 'Z');
});

test('the enum table covers both the single and double code ranges', () => {
  // A "under 110" check would have missed these.
  assert.strictEqual(decodePlateCodeEnum('Dubai', 111), 'AA');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 114), 'BB');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 21008), 'CC');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 24520), 'DD');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 26052), 'EE');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 30322), 'FF');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 43876), 'GG');
});

test('the enum is emirate-relative, not global', () => {
  // 83 is "B" in Ajman but has no Dubai label; 59 is "U" in Dubai and "5" nowhere.
  assert.strictEqual(decodePlateCodeEnum('Ajman', 83), 'B');
  assert.strictEqual(decodePlateCodeEnum('Dubai', 83), null);
  assert.strictEqual(decodePlateCodeEnum('Sharjah', 25208), '4');
  assert.strictEqual(decodePlateCodeEnum('Ras Al Khaimah', 70), 'RAK-Tower');
});

test('decoding never invents a code for unknown input', () => {
  assert.strictEqual(decodePlateCodeEnum('Dubai', 999999), null);
  assert.strictEqual(decodePlateCodeEnum('Atlantis', 59), null);
  assert.strictEqual(decodePlateCodeEnum(null, 59), null);
  assert.strictEqual(decodePlateCodeEnum('Dubai', null), null);
});

test('a hit without details["Plate code"] gets the decoded letter, not the number', () => {
  const hit = {
    uuid: 'platecode1',
    price: 19400,
    added: 1763383163,
    plate_number_length: 4,
    plate_code: 59,
    category: { slug: ['number-plates', 'dubai-plate', 'private-car'] },
    location_list: { en: ['UAE', 'Dubai'] },
    details: { 'Plate number': { en: { value: 4269 } }, 'Number of digits': { en: { value: 4 } } },
  };
  const p = mapPlateHit(hit);
  assert.strictEqual(p.plateCode, 'U', 'must decode 59 -> U');
  assert.strictEqual(p.plateCode, 'U', 'must never surface "59"');

  // ...and the readable detail still wins when present.
  const withDetail = JSON.parse(JSON.stringify(hit));
  withDetail.details['Plate code'] = { en: { value: 'AA' } };
  assert.strictEqual(mapPlateHit(withDetail).plateCode, 'AA');
});

test('genuine numeric codes are not destroyed by the decoder', () => {
  // Abu Dhabi really does use numeric codes of its own.
  const abuDhabi = {
    uuid: 'numeric1',
    price: 50000,
    plate_number_length: 5,
    plate_code: 98,
    category: { slug: ['number-plates', 'abu-dhabi-plate', 'private-car'] },
    location_list: { en: ['UAE', 'Abu Dhabi'] },
    details: { 'Plate number': { en: { value: 12345 } } },
  };
  assert.strictEqual(mapPlateHit(abuDhabi).plateCode, '50');
});

test('isPlateHit distinguishes plates from cars', () => {
  assert.strictEqual(isPlateHit(dubaiHit), true);
  assert.strictEqual(isPlateHit({ category: { slug: ['used-cars', 'nissan'] } }), false);
  assert.strictEqual(
    isPlateHit({ category_v2: { slug_paths: ['motors', 'motors/number-plates'] } }),
    true
  );
});

test('plate config exposes a separate filter and its own sanity floor', () => {
  assert.match(config.PLATE_FILTER, /motors\/number-plates/);
  assert.ok(config.MIN_EXPECTED_PLATES > 0, 'plate sanity floor must be set');
  // the two categories must never be the same filter
  assert.notStrictEqual(config.PLATE_FILTER, config.FILTER);
});

// ---------------------------------------------------------------------------
// Plate intelligence (patterns / cohorts / deal scoring)
// ---------------------------------------------------------------------------
const {
  detectPatterns, primaryPattern, computePlatePatterns, pickCohort, plainBaseline,
  scorePlate, patternRuleSource, PATTERN_PRIORITY, JUNK_PRICE_FLOOR,
} = require('./plate-intel');

console.log('Plate intelligence tests');

test('detectPatterns finds every shape a number has', () => {
  assert.deepStrictEqual(detectPatterns('1111'), ['repdigit', 'double', 'palindrome', 'paired']);
  assert.deepStrictEqual(detectPatterns('1234'), ['sequential']);
  assert.deepStrictEqual(detectPatterns('4321'), ['sequential']);
  assert.deepStrictEqual(detectPatterns('123123'), ['double']);
  assert.deepStrictEqual(detectPatterns('1221'), ['palindrome']);
  assert.deepStrictEqual(detectPatterns('6969'), ['double']);
  assert.deepStrictEqual(detectPatterns('1700'), ['round']);
  assert.deepStrictEqual(detectPatterns('8492'), []);
});

test('detectPatterns ignores non-numeric and empty input', () => {
  for (const v of [null, undefined, '', '   ', 'ABCD', 'AA', '12A4']) {
    assert.deepStrictEqual(detectPatterns(v), [], `expected no patterns for ${JSON.stringify(v)}`);
  }
});

test('detectPatterns analyses leading-zero plates by their significant digits', () => {
  // "0069" is the plate 69 - a low number, not a five-digit oddity.
  assert.deepStrictEqual(detectPatterns('0069'), ['low']);
  assert.deepStrictEqual(detectPatterns('001234'), ['sequential']);
});

test('patterns come back in priority order', () => {
  const found = detectPatterns('1111');
  const idx = found.map((p) => PATTERN_PRIORITY.indexOf(p));
  assert.deepStrictEqual(idx, [...idx].sort((a, b) => a - b));
  assert.strictEqual(primaryPattern('1111'), 'repdigit');
  assert.strictEqual(primaryPattern('8492'), 'plain');
});

test('junk prices are excluded from benchmarks', () => {
  // 30 live listings ask AED 1 as a placeholder, but real plates trade from ~692.
  assert.strictEqual(JUNK_PRICE_FLOOR, 500);
  const plates = [
    { price: 1, emirate: 'Dubai', plateNumberLength: 4, plateNumber: '1111' },
    { price: 10, emirate: 'Dubai', plateNumberLength: 4, plateNumber: '2222' },
    ...Array.from({ length: 40 }, (_, i) => ({
      price: 50000 + i * 1000, emirate: 'Dubai', plateNumberLength: 4, plateNumber: String(8000 + i),
    })),
  ];
  const bench = computePlatePatterns(plates);
  assert.strictEqual(bench.totals.scored, 40, 'the two placeholder-priced rows must not be scored');
  assert.ok(bench.cohorts.all.median >= 50000, `median=${bench.cohorts.all.median}`);
});

test('computePlatePatterns builds cohorts that the scorer can resolve', () => {
  const plates = Array.from({ length: 120 }, (_, i) => ({
    price: 20000 + i * 100,
    emirate: i % 2 ? 'Dubai' : 'Sharjah',
    plateNumberLength: 4,
    plateNumber: String(1002 + i),
  }));
  const bench = computePlatePatterns(plates);
  assert.strictEqual(bench.totals.scored, 120);
  assert.ok(bench.cohorts.all, 'must always produce an "all" cohort');
  assert.ok(bench.cohorts['Dubai|4'], 'must produce an emirate|digits cohort');

  const c = pickCohort(bench.cohorts, { emirate: 'Dubai', plateNumberLength: 4, plateNumber: '4321' });
  assert.ok(c && c.n >= 30, `expected a usable cohort, got ${JSON.stringify(c)}`);
});


test('computePlatePatterns separates plain baselines from all-plates cohorts', () => {
  // Emirate and shape must vary independently, otherwise one emirate gets only
  // special numbers and never produces a plain baseline.
  const plates = Array.from({ length: 120 }, (_, i) => ({
    price: 20000 + i * 100,
    emirate: i % 2 ? 'Dubai' : 'Sharjah',
    plateNumberLength: 4,
    plateNumber: i % 3 === 0 ? '1221' : String(1002 + i),
  }));
  const bench = computePlatePatterns(plates);
  assert.strictEqual(bench.totals.scored, 120);
  assert.ok(bench.cohorts.all, 'must always produce an "all" cohort');
  assert.ok(bench.cohorts['Dubai|4'], 'must produce an emirate|digits cohort');
  assert.ok(bench.plainCohorts['plain|Dubai|4'], 'must produce a plain baseline cohort');
  assert.ok(bench.totals.specials > 0, 'must count special numbers');

  const c = pickCohort(bench.cohorts, { emirate: 'Dubai', plateNumberLength: 4 });
  assert.ok(c && c.n >= 30, `expected a usable cohort, got ${JSON.stringify(c)}`);
});

test('the plain baseline ignores special numbers', () => {
  const plates = [
    ...Array.from({ length: 60 }, (_, i) => ({ price: 10000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: String(10002 + i) })),
    ...Array.from({ length: 60 }, () => ({ price: 200000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '1221' })),
  ];
  const bench = computePlatePatterns(plates);
  const base = plainBaseline(bench, { emirate: 'Dubai', plateNumberLength: 5 });
  assert.ok(base, 'plain baseline must resolve');
  assert.strictEqual(base.median, 10000, 'palindromes must not pollute the plain baseline');
});

test('a nice number at plain-plate price is a deal; a cheap plain one is not', () => {
  const plates = [
    ...Array.from({ length: 60 }, (_, i) => ({ price: 10000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: String(10002 + i) })),
    ...Array.from({ length: 60 }, () => ({ price: 200000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '1221' })),
  ];
  const bench = computePlatePatterns(plates);

  // A palindrome at 10% below the plain-plate price: a real find, tier 2.
  const bargain = scorePlate({ price: 9000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '12321' }, bench);
  assert.strictEqual(bargain.special, true);
  assert.strictEqual(bargain.tier, 2, 'a nice number below plain-plate price is a good deal');
  assert.ok(bargain.edge <= 1);

  // Half the plain price: tier 3.
  const steal = scorePlate({ price: 4000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '12321' }, bench);
  assert.strictEqual(steal.tier, 3, 'half the plain price is a great deal');

  const plainCheap = scorePlate({ price: 5000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '84729' }, bench);
  assert.strictEqual(plainCheap.tier, 0, 'a cheap PLAIN plate is not a deal - no premium to arbitrage');
  assert.strictEqual(plainCheap.special, false);

  const atMarket = scorePlate({ price: 200000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '1221' }, bench);
  assert.strictEqual(atMarket.tier, 0, 'paying the going rate for a nice number is not a deal');

  const junk = scorePlate({ price: 1, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '1221' }, bench);
  assert.strictEqual(junk.tier, 0, 'a AED 1 placeholder must never be badged');
  assert.strictEqual(junk.junk, true);
});

test('scorePlate labels the pattern it matched', () => {
  const rig = computePlatePatterns(Array.from({ length: 80 }, (_, i) => ({
    price: 10000, emirate: 'Dubai', plateNumberLength: 4, plateNumber: String(1002 + i),
  })));
  const s = scorePlate({ price: 9000, emirate: 'Dubai', plateNumberLength: 4, plateNumber: '1221' }, rig);
  assert.strictEqual(s.pattern, 'palindrome');
  assert.strictEqual(s.patternLabel, 'Palindrome');
});

test('patternPremium reports how much a shape costs over plain', () => {
  const plates = [
    ...Array.from({ length: 50 }, (_, i) => ({ price: 10000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: String(10002 + i) })),
    ...Array.from({ length: 50 }, () => ({ price: 150000, emirate: 'Dubai', plateNumberLength: 5, plateNumber: '55555' })),
  ];
  const bench = computePlatePatterns(plates);
  assert.ok(bench.patternPremium.repdigit >= 10, `expected a large repdigit premium, got ${bench.patternPremium.repdigit}`);
});

test('patternRuleSource emits browser-safe, identical rules', () => {
  const src = patternRuleSource();
  // The page must be able to eval this and get the same answers as the module.
  const sandbox = {};
  const fn = new Function(`${src}
return { detectPatterns, primaryPattern, PATTERN_RULES, PATTERN_PRIORITY, JUNK_PRICE_FLOOR };`);
  Object.assign(sandbox, fn());
  assert.strictEqual(sandbox.detectPatterns('1221').join(','), detectPatterns('1221').join(','));
  assert.strictEqual(sandbox.detectPatterns('1111').join(','), detectPatterns('1111').join(','));
  assert.strictEqual(sandbox.primaryPattern('1700'), primaryPattern('1700'));
  assert.deepStrictEqual(sandbox.PATTERN_PRIORITY, PATTERN_PRIORITY);
  assert.strictEqual(sandbox.JUNK_PRICE_FLOOR, JUNK_PRICE_FLOOR);
});

// ---------------------------------------------------------------------------
// Live API smoke test
// ---------------------------------------------------------------------------
async function liveTest() {
  console.log('\nLive Algolia plate test');
  const https = require('https');
  const zlib = require('zlib');

  const credFile = path.join(__dirname, 'algolia-credentials.json');
  let { APP_ID, API_KEY, INDEX, PLATE_FILTER } = config;
  if (fs.existsSync(credFile)) {
    const c = JSON.parse(fs.readFileSync(credFile, 'utf-8'));
    APP_ID = c.appId || c.algolia_app_id || APP_ID;
    API_KEY = c.apiKey || c.algolia_app_key || API_KEY;
    INDEX = c.index || c.algoliaIndexName || INDEX;
  }

  const body = JSON.stringify({ params: `query=&hitsPerPage=5&filters=${encodeURIComponent(PLATE_FILTER)}` });
  const res = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: `${APP_ID}-dsn.algolia.net`,
      path: `/1/indexes/${INDEX}/query`,
      method: 'POST',
      headers: {
        'x-algolia-application-id': APP_ID,
        'x-algolia-api-key': API_KEY,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'accept-encoding': 'gzip',
      },
      timeout: 30000,
    }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        let buf = Buffer.concat(chunks);
        try { if ((r.headers['content-encoding'] || '') === 'gzip') buf = zlib.gunzipSync(buf); } catch (e) {}
        resolve({ status: r.statusCode, body: buf.toString('utf-8') });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });

  assert.strictEqual(res.status, 200, `Algolia returned ${res.status}: ${res.body.slice(0, 200)}`);
  const json = JSON.parse(res.body);
  assert.ok(json.nbHits > 1000, `expected >1k plates, got ${json.nbHits}`);
  assert.strictEqual(json.hits.length, 5);

  for (const hit of json.hits) {
    assert.ok(!hit.details_v2, 'plate hits are expected to carry no details_v2 - the mapper must not rely on it');
    const plate = mapPlateHit(hit);
    assert.ok(plate && plate.listingId, 'every live plate hit must map');
    assert.ok(plate.price !== null, 'live plate must have a price');
    assert.ok(plate.emirate, 'live plate must have an emirate');
    assert.ok(plate.plateNumber, 'live plate must have a plate number');
  }
  console.log(`  PASS  live query returned ${json.nbHits} plates; all 5 sampled hits mapped`);
}

// ---------------------------------------------------------------------------
// Import test (throwaway database)
// ---------------------------------------------------------------------------
async function importTest() {
  console.log('\nPlate import test');
  const {
    makeChecker, createTestDb, destroyTestDb, runSave, client,
  } = require('./test-helpers');

  const dbFile = path.join(__dirname, 'diag', 'test-plates.db');
  const platesDir = path.join(__dirname, 'unprocessed-plates');
  const processedDir = path.join(__dirname, 'processed-plates');
  const { state, check } = makeChecker();

  // save-to-db.js derives the queue from __dirname, so the plate importer uses
  // sibling directories. Park any real queue for the duration of the test.
  const parking = path.join(__dirname, 'diag', 'parked-plates');
  fs.mkdirSync(parking, { recursive: true });
  fs.mkdirSync(platesDir, { recursive: true });
  const parked = fs.readdirSync(platesDir);
  for (const f of parked) fs.renameSync(path.join(platesDir, f), path.join(parking, f));

  const written = new Set();
  const write = (name, plates) => {
    written.add(name);
    fs.writeFileSync(path.join(platesDir, name), JSON.stringify(plates));
  };

  const makePlate = (i, overrides = {}) => {
    const hit = JSON.parse(JSON.stringify(dubaiHit));
    hit.uuid = `plate${String(i).padStart(26, '0')}`;
    hit.price = 50000 + i;
    hit.details['Plate number'] = { en: { value: 1000 + i } };
    return { ...mapPlateHit(hit), ...overrides };
  };

  try {
    createTestDb(dbFile);
    const prisma = client(dbFile);

    const N = 120;
    write('2026-01-01T10-00-00-120.json', Array.from({ length: N }, (_, i) => makePlate(i)));

    const first = runSave(dbFile, 'save-plates-to-db.js');
    check('first import adds every plate', first.added === N, `added=${first.added}, expected ${N}`);

    const plateCount = await prisma.plate.count();
    const historyCount = await prisma.plateHistory.count();
    check('Plate table holds the rows', plateCount === N, `count=${plateCount}`);
    check('one PlateHistory row per new plate', historyCount === N, `history=${historyCount}`);

    // identical re-import with a newer timestamp: no data churn, no new history
    write('2026-01-02T10-00-00-120.json', Array.from({ length: N }, (_, i) => makePlate(i)));
    const second = runSave(dbFile, 'save-plates-to-db.js');
    check('identical re-import updates nothing', second.updated === 0, `updated=${second.updated}`);
    check('identical re-import reports no changes', second.unchanged === N, `unchanged=${second.unchanged}`);
    check('identical re-import adds no history', (await prisma.plateHistory.count()) === N);

    // a price change updates only that row and records one history row
    const moved = Array.from({ length: N }, (_, i) => makePlate(i, i === 0 ? { price: 999999 } : {}));
    write('2026-01-03T10-00-00-120.json', moved);
    const third = runSave(dbFile, 'save-plates-to-db.js');
    check('a price change updates exactly one row', third.updated === 1, `updated=${third.updated}`);
    check('a price change adds exactly one history row', (await prisma.plateHistory.count()) === N + 1);

    const row = await prisma.plate.findFirst({ where: { listingId: makePlate(0).listingId } });
    check('the new price is stored', row.price === 999999, `price=${row.price}`);
    check('plateNumber survived the round trip', row.plateNumber === String(1000 + 0), `plateNumber=${row.plateNumber}`);

    // the plate import must never touch the car tables
    const cars = await prisma.car.count();
    check('cars table untouched by a plate import', cars === 0, `cars=${cars}`);
    const plateHistoryColumns = await prisma.$queryRawUnsafe('PRAGMA table_info("PlateHistory")');
    const names = plateHistoryColumns.map((c) => c.name);
    check('PlateHistory has no mileage column', !names.includes('mileage'), names.join(','));

    await prisma.$disconnect();
  } finally {
    for (const f of written) {
      for (const dir of [platesDir, processedDir]) {
        const p = path.join(dir, f);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
    for (const f of fs.readdirSync(parking)) {
      const from = path.join(parking, f);
      const dest = path.join(platesDir, f);
      if (!fs.existsSync(dest)) fs.renameSync(from, dest);
    }
    fs.rmSync(parking, { recursive: true, force: true });
    destroyTestDb(dbFile);
  }

  check('all plate import assertions passed', state.failed === 0, `${state.failed} failed`);
  // The shared checker keeps its own counters; fold them into this file's tally so
  // a failed import assertion fails the run instead of printing "0 failed".
  passed += state.passed;
  failed += state.failed;
  return state;
}

(async () => {
  if (!offline) {
    try {
      await liveTest();
      passed++;
    } catch (err) {
      failed++;
      console.error(`  FAIL  live plate query\n        ${err.message}`);
    }
  }

  try {
    await importTest();
  } catch (err) {
    failed++;
    console.error(`  FAIL  plate import test\n        ${err.stack || err.message}`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();

/**
 * Plate intelligence: the numbers that decide whether a UAE number plate is
 * worth what the seller is asking.
 *
 * This module has two consumers and must stay pure (no DB, no network):
 *
 *   1. `update-index-html-with-new-cars.js` uses `computePlatePatterns()` to
 *      build the rarity/price benchmarks shipped in the page.
 *   2. The browser copy in `bootstrap.html` is generated FROM `PATTERN_RULES`
 *      below (see `patternRuleSource()`), so the page computes exactly the same
 *      patterns the benchmarks were measured with. If the two disagreed, every
 *      "good deal" badge would be comparing a listing against the wrong cohort.
 *
 * Why this is not just "sort by price"
 * ------------------------------------
 * Measured over the 8,410 live plate listings with a real price:
 *
 *   pattern        n     median price
 *   repdigit      79     1,500,000     (1111, 77777)
 *   low (<100)    73       990,000     (1, 7, 42)
 *   double        81       279,000     (123123)
 *   sequential    43       185,000     (1234, 6543)
 *   palindrome   429       145,000     (1221, 7007)
 *   paired       446        47,500     (6969, 4422)
 *   round        341        48,500     (1700, 900)
 *   plain          —        18,900
 *
 * So a AED 60,000 "6969" is far more of a bargain than a AED 30,000 "8492",
 * which is why every deal is scored against the median price of its OWN cohort
 * (emirate x digit count x pattern), never against the whole market.
 */

/** Coarsest cohort we will ever benchmark against (always populated). */
const MIN_COHORT_SIZE = 30;

/**
 * Prices at or below this are placeholders, not offers.
 *
 * 30 live listings ask AED 1 and one asks AED 10 - sellers using the price field
 * to mean "call me". Left in, they win every value comparison by an absurd
 * margin (a AED 1 listing against a AED 690,000 cohort median looks like a
 * 99.999% discount). Genuine listings start at ~AED 692, so anything under this
 * floor is excluded from benchmarks and flagged in the dashboard instead.
 */
const JUNK_PRICE_FLOOR = 500;

/** True when a price should be treated as a placeholder rather than an offer. */
function isJunkPrice(price) {
  return typeof price === 'number' && price > 0 && price <= JUNK_PRICE_FLOOR;
}

/**
 * How each pattern is rendered and described. `weight` is the rarity prior used
 * to rank "special" plates when a cohort is too small to trust a median.
 */
const PATTERN_RULES = {
  repdigit: { label: 'Repeated digit', short: '7777', weight: 100, note: 'all digits identical - the most collected shape' },
  low: { label: 'Low number', short: '1-99', weight: 90, note: 'under 100 - prestige numbers' },
  double: { label: 'Doubled', short: '123123', weight: 70, note: 'the first half repeated exactly' },
  sequential: { label: 'Sequential', short: '1234', weight: 60, note: 'digits run up or down' },
  palindrome: { label: 'Palindrome', short: '1221', weight: 50, note: 'reads the same backwards' },
  paired: { label: 'Repeated pair', short: '6969', weight: 40, note: 'two digits repeated twice' },
  round: { label: 'Round number', short: '?00', weight: 30, note: 'ends in two zeros' },
  plain: { label: 'Plain', short: '—', weight: 0, note: 'no notable shape' },
};

/** Order used when a plate matches several patterns (most valuable first). */
const PATTERN_PRIORITY = ['repdigit', 'low', 'double', 'sequential', 'palindrome', 'paired', 'round'];

/**
 * Detect every pattern a plate number has.
 * @param {string|number|null} plateNumber
 * @returns {string[]} pattern ids, most significant first (may be empty)
 */
function detectPatterns(plateNumber) {
  const raw = plateNumber === null || plateNumber === undefined ? '' : String(plateNumber).trim();
  // Leading zeros are meaningful ("0069") but are not part of the shape, so a
  // zero-padded number is analysed by its significant digits.
  const digits = raw.replace(/^0+(?=\d)/, '');
  if (!/^[0-9]+$/.test(digits)) return [];

  const d = digits.split('').map(Number);
  const found = [];

  if (d.length > 1 && new Set(d).size === 1) found.push('repdigit');

  if (Number(digits) < 100) found.push('low');

  if (d.length >= 4 && d.length % 2 === 0) {
    const half = d.length / 2;
    if (d.slice(0, half).join('') === d.slice(half).join('')) found.push('double');
  }

  if (d.length >= 3) {
    let ascending = true;
    let descending = true;
    for (let i = 1; i < d.length; i++) {
      if (d[i] !== d[i - 1] + 1) ascending = false;
      if (d[i] !== d[i - 1] - 1) descending = false;
    }
    if (ascending || descending) found.push('sequential');
  }

  if (d.length >= 3 && d.join('') === [...d].reverse().join('')) found.push('palindrome');

  if (d.length === 4 && d[0] === d[1] && d[2] === d[3]) found.push('paired');

  if (d.length >= 3 && d[d.length - 1] === 0 && d[d.length - 2] === 0) found.push('round');

  // Return in priority order so callers can just take [0].
  return PATTERN_PRIORITY.filter((p) => found.includes(p));
}

/**
 * The single "best" pattern id, or 'plain'.
 * @param {string|number|null} plateNumber
 */
function primaryPattern(plateNumber) {
  const found = detectPatterns(plateNumber);
  return found.length ? found[0] : 'plain';
}

/**
 * Median of a numeric array (does not mutate the input).
 * @param {number[]} values
 * @returns {number|null}
 */
function median(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

/**
 * Build the benchmark table the dashboard scores deals against.
 *
 * The question a plate buyer actually has is not "is this cheap?" but
 * "am I paying a fair premium for a nice number?". So the baseline for every
 * plate is what a PLAIN plate of the same emirate and digit count costs:
 *
 *   Dubai 5-digit plain : AED  9,500   (n=3,870)
 *   Dubai 4-digit plain : AED 32,900   (n=1,582)
 *   Dubai 3-digit plain : AED 690,000  (n=98)
 *
 * Against that baseline the market charges a healthy premium for shape
 * (median multiple over plain, measured live):
 *
 *   repdigit x15.7   paired x3.3   double x3.0   round x2.6
 *   sequential x2.5   palindrome x2.4
 *
 * Therefore the only genuinely good deal is a *nice* number asking at or below
 * what a boring one costs - that is ~98 listings out of 8,401, not the ~29% a
 * naive price-vs-median rule produces.
 *
 * Cohorts kept (most specific first):
 *   `plain|${emirate}|${digits}`  the baseline described above
 *   `${emirate}|${digits}`        all plates, for "typical" display
 *   `${emirate}`, `all`           fallbacks
 *
 * @param {Array<{price:number|null, emirate:string|null, plateNumberLength:number|null, plateNumber:string|null}>} plates
 */
function computePlatePatterns(plates) {
  const usable = plates.filter((p) => p && typeof p.price === 'number' && p.price > JUNK_PRICE_FLOOR);

  const buckets = new Map();
  /** Record `price` under `key` in `store` (defaults to the cohort buckets). */
  const push = (key, price, store = buckets) => {
    let arr = store.get(key);
    if (!arr) { arr = []; store.set(key, arr); }
    arr.push(price);
  };

  const patternBuckets = new Map();
  const plainBuckets = new Map();

  for (const p of usable) {
    const pattern = primaryPattern(p.plateNumber);
    const digits = p.plateNumberLength === null || p.plateNumberLength === undefined ? '?' : p.plateNumberLength;
    const emirate = p.emirate || '?';

    push(`${emirate}|${digits}`, p.price);
    push(`${emirate}`, p.price);
    push('all', p.price);
    if (pattern !== 'plain') push(pattern, p.price, patternBuckets);
    else push(`${emirate}|${digits}`, p.price, plainBuckets);
  }

  const summarise = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b);
    // Interpolated percentile: floor() on small cohorts used to return index 0, so
    // p25 of a 31-item cohort came back as its cheapest price.
    const at = (q) => {
      if (!sorted.length) return null;
      const pos = (sorted.length - 1) * q;
      const lo = Math.floor(pos);
      const hi = Math.ceil(pos);
      return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
    };
    return {
      n: sorted.length,
      median: Math.round(median(sorted)),
      p10: Math.round(at(0.1)),
      p25: Math.round(at(0.25)),
      p75: Math.round(at(0.75)),
    };
  };

  const cohorts = {};
  for (const [key, arr] of buckets) cohorts[key] = summarise(arr);

  // The plain-plate baselines live in their own namespace so they never shadow
  // the all-plates cohorts above.
  const plainCohorts = {};
  for (const [key, arr] of plainBuckets) plainCohorts[`plain|${key}`] = summarise(arr);

  const patternStats = {};
  for (const id of PATTERN_PRIORITY) {
    const arr = patternBuckets.get(id);
    if (arr) patternStats[id] = summarise(arr);
  }

  // How much more a shape costs than a plain plate of the same emirate+digits.
  const patternPremium = {};
  for (const [id, stats] of Object.entries(patternStats)) {
    const multiples = [];
    for (const p of usable) {
      if (primaryPattern(p.plateNumber) !== id) continue;
      const digits = p.plateNumberLength === null || p.plateNumberLength === undefined ? '?' : p.plateNumberLength;
      const base = plainCohorts[`plain|${p.emirate || '?'}|${digits}`];
      if (base && base.median > 0) multiples.push(p.price / base.median);
    }
    if (multiples.length) patternPremium[id] = Number(median(multiples).toFixed(2));
  }

  return {
    cohorts,
    plainCohorts,
    patternStats,
    patternPremium,
    totals: {
      scored: usable.length,
      minPrice: usable.length ? Math.min(...usable.map((p) => p.price)) : 0,
      specials: usable.filter((p) => primaryPattern(p.plateNumber) !== 'plain').length,
    },
  };
}

/**
 * The plain-plate baseline for one listing's emirate + digit count.
 * Falls back to a broader plain cohort, then to the emirate's plain median.
 *
 * @param {{plainCohorts?: Record<string, {n:number, median:number}>}} bench
 * @param {{emirate?:string|null, plateNumberLength?:number|null}} plate
 */
function plainBaseline(bench, plate) {
  const plain = (bench && bench.plainCohorts) || {};
  const digits = plate.plateNumberLength === null || plate.plateNumberLength === undefined ? '?' : plate.plateNumberLength;
  const emirate = plate.emirate || '?';
  const exact = plain[`plain|${emirate}|${digits}`];
  if (exact && exact.n >= MIN_COHORT_SIZE) return exact;
  if (exact && exact.n > 0) return exact;
  // Any plain plate in this emirate, regardless of digits.
  const candidates = Object.entries(plain)
    .filter(([k]) => k.startsWith(`plain|${emirate}|`))
    .map(([, v]) => v)
    .filter((v) => v.n >= MIN_COHORT_SIZE);
  if (candidates.length) {
    const total = candidates.reduce((a, c) => a + c.n, 0);
    return { n: total, median: Math.round(candidates.reduce((a, c) => a + c.median * c.n, 0) / total) };
  }
  return null;
}

/**
 * Pick the all-plates cohort for a listing (used for the "typically" line).
 * @param {Record<string, {n:number, median:number}>} cohorts
 * @param {{emirate?:string|null, plateNumberLength?:number|null}} plate
 */
function pickCohort(cohorts, plate) {
  const digits = plate.plateNumberLength === null || plate.plateNumberLength === undefined ? '?' : plate.plateNumberLength;
  const emirate = plate.emirate || '?';

  const candidates = [`${emirate}|${digits}`, `${emirate}`, 'all'];
  for (const key of candidates) {
    const c = cohorts[key];
    if (c && c.n >= MIN_COHORT_SIZE) return { key, n: c.n, median: c.median };
  }
  for (const key of candidates) {
    const c = cohorts[key];
    if (c && c.n > 0) return { key, n: c.n, median: c.median };
  }
  return null;
}

/**
 * Score one listing against the premium model.
 *
 * A deal is a plate that carries a desirable shape but is priced at (or below)
 * what a PLAIN plate of the same emirate and digit count costs. The `edge` is
 * how much cheaper it is than that baseline, as a fraction (0.5 = half the
 * price of a boring plate with the same shape family).
 *
 * Tiers:
 *   3  great   - special number at <= 50% of the plain baseline
 *   2  good    - special number at <= the plain baseline
 *   1  fair    - special number within 25% above the plain baseline
 *   0  none    - not special, or priced well above what its shape is worth
 *
 * @returns {{pattern:string, patternLabel:string, baseline:number|null,
 *            edge:number|null, premiumVsPlain:number|null, tier:number,
 *            special:boolean, junk:boolean}}
 */
function scorePlate(plate, bench) {
  const cohorts = (bench && bench.cohorts) || {};
  const pattern = primaryPattern(plate.plateNumber);
  const special = pattern !== 'plain';
  const price = typeof plate.price === 'number' && plate.price > 0 ? plate.price : null;
  const junk = isJunkPrice(price);

  const base = plainBaseline(bench, plate);
  const baseline = base ? base.median : null;
  const premium = (bench && bench.patternPremium && bench.patternPremium[pattern]) || null;

  const result = {
    pattern,
    patternLabel: PATTERN_RULES[pattern].label,
    baseline,
    edge: null,
    premiumVsPlain: premium,
    tier: 0,
    special,
    junk,
  };

  if (!special || junk || baseline === null || !price) return result;

  // How the price compares with what a boring plate costs here.
  const edge = price / baseline;
  result.edge = Number(edge.toFixed(3));

  if (edge <= 0.5) result.tier = 3;
  else if (edge <= 1) result.tier = 2;
  else if (edge <= 1.25) result.tier = 1;

  // A "deal" must beat the plain baseline outright; the tier-1 band exists only
  // so a near-miss can be labelled "fair" rather than silently equal to "none".
  return result;
}

/**
 * The browser needs the identical rule set. Rather than hand-copying it (and
 * letting the two drift), the page build embeds `detectPatterns`' source.
 */
function patternRuleSource() {
  return [
    `const PATTERN_PRIORITY = ${JSON.stringify(PATTERN_PRIORITY)};`,
    `const PATTERN_RULES = ${JSON.stringify(PATTERN_RULES)};`,
    `const MIN_COHORT_SIZE = ${MIN_COHORT_SIZE};`,
    `const JUNK_PRICE_FLOOR = ${JUNK_PRICE_FLOOR};`,
    isJunkPrice.toString(),
    detectPatterns.toString(),
    primaryPattern.toString(),
  ].join('\n');
}

module.exports = {
  JUNK_PRICE_FLOOR,
  isJunkPrice,
  PATTERN_RULES,
  PATTERN_PRIORITY,
  MIN_COHORT_SIZE,
  detectPatterns,
  primaryPattern,
  median,
  computePlatePatterns,
  pickCohort,
  plainBaseline,
  scorePlate,
  patternRuleSource,
};

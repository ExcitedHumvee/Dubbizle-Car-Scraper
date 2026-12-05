/**
 * Maps an Algolia `motors.com` hit from the number-plates category to the exact
 * shape `save-plates-to-db.js` and `export-plates-from-db.js` understand.
 *
 * Plate listings share the index with cars but almost none of the fields. What
 * they DO carry (measured over all 8,450 live listings):
 *
 *   top level   uuid, price, is_premium, added, created_at, permalink,
 *               absolute_url.en, photo_thumbnails, photos, location_list,
 *               neighbourhood, places, site, plate_number_length, plate_code,
 *               name.en, seller_account_type, discount_percentage (7 listings)
 *   details     "Plate number" (number), "Number of digits" (number),
 *               "Plate code" (3900/8450), "Plate style" (6400/8450), "Price"
 *   category    slug/en/ar trees, e.g. ["number-plates", "dubai-plate", "private-car"]
 *
 * Two traps this mapper exists to handle:
 *
 *   1. `details_v2` is absent on EVERY plate hit (it is 100% present on cars), so
 *      the car mapper's modern path silently finds nothing. Everything here comes
 *      from the legacy `details` map.
 *   2. `plate_code` at the top level is a NUMBER - and for many listings it is a
 *      placeholder (0) or disagrees with the human-readable code. The string code
 *      people recognise ("AA", "K", "RAK-Tower") only exists in
 *      `details["Plate code"].en.value`, and 2091 of 8450 listings have a
 *      top-level `plate_number_length` that is really a code fragment. We only
 *      trust `plate_number_length` when it looks like a digit count (1-6).
 */

const { toInt, toStringOrNull, toBool, parsePrice, epochToIso } = require('./algolia-mapper');

/** "dubai-plate" -> "Dubai"; "umm-al-quwain-plate" -> "Umm Al Quwain". */
/**
 * Algolia's top-level `plate_code` is a numeric ENUM, not a plate code.
 *
 * Verified against all 8,450 live listings: every listing carrying both the enum
 * and the readable `details["Plate code"]` agrees on exactly one label per
 * (emirate, enum) pair - zero conflicts. Keyed by emirate because the numbering
 * is emirate-local (Dubai 39..64 = A..Z, but Ajman 82..86 = A..E).
 *
 * There is also a SECOND enum range for double codes (Dubai 111=AA, 114=BB,
 * 21008=CC, 24520=DD, 26052=EE, 30322=FF, 43876=GG), which is why a naive
 * "under 110" check would have missed them.
 *
 * Some values are deliberately non-letters: "RAK-Tower" and "White" are real
 * codes sellers use, and Abu Dhabi genuinely uses numbers ("50", "01").
 *
 * Only consulted when `details["Plate code"]` is absent (~2,090 of 8,450).
 */
const PLATE_CODE_ENUM = {
  "Umm Al Quwain": {
    87: "White", 88: "A", 89: "B", 90: "C", 91: "D", 92: "G", 94: "I", 95: "X",
    97: "E", 108: "M", 110: "K", 21007: "F", 21292: "L", 24430: "N", 25209: "J",
  },
  "Ajman": {
    82: "A", 83: "B", 84: "C", 85: "D", 86: "E", 101: "H", 102: "K", 104: "F",
  },
  "Ras Al Khaimah": {
    69: "White", 70: "RAK-Tower", 72: "B", 73: "C", 74: "D", 75: "I", 76: "K",
    77: "M", 78: "N", 79: "S", 80: "V", 81: "Y", 103: "X", 24429: "Z",
  },
  "Dubai": {
    39: "A", 40: "B", 41: "C", 42: "D", 43: "E", 44: "F", 45: "G", 46: "H", 47: "I",
    48: "J", 49: "K", 50: "L", 51: "M", 52: "N", 53: "O", 54: "P", 55: "Q", 56: "R",
    57: "S", 58: "T", 59: "U", 60: "V", 61: "W", 62: "X", 63: "Y", 64: "Z",
    65: "White", 66: "1", 67: "2", 111: "AA", 114: "BB", 21008: "CC", 24520: "DD",
    26052: "EE", 30322: "FF", 43876: "GG",
  },
  "Fujairah": {
    25: "White", 26: "A", 27: "B", 28: "C", 29: "D", 30: "E", 32: "G", 33: "K",
    34: "M", 36: "R", 37: "S", 100: "I", 105: "H", 109: "J", 24521: "L", 42955: "N",
  },
  "Abu Dhabi": {
    6: "Red", 10: "4", 11: "5", 12: "6", 13: "7", 14: "8", 15: "9", 16: "10",
    17: "11", 18: "12", 19: "13", 20: "14", 21: "15", 22: "16", 23: "White",
    24: "Red", 96: "17", 98: "50", 99: "01", 106: "2", 107: "18", 112: "19",
    113: "20", 26140: "21", 26516: "22", 42718: "23",
  },
  "Sharjah": {
    1: "White", 3: "1", 4: "2", 5: "3", 25208: "4",
  },
};

/**
 * Decode the numeric enum to the label the website shows.
 * Returns null when the emirate is unknown or the enum is not in the table - a
 * missing code is better than a meaningless number.
 *
 * @param {string|null} emirate
 * @param {number|null} numeric
 * @returns {string|null}
 */
function decodePlateCodeEnum(emirate, numeric) {
  if (!emirate || numeric === null || numeric === undefined) return null;
  const table = PLATE_CODE_ENUM[emirate];
  if (!table) return null;
  const label = table[numeric];
  return label === undefined ? null : label;
}

const EMIRATE_NAMES = {
  'dubai-plate': 'Dubai',
  'abu-dhabi-plate': 'Abu Dhabi',
  'sharjah-plate': 'Sharjah',
  'ajman-plate': 'Ajman',
  'ras-al-khaimah-plate': 'Ras Al Khaimah',
  'fujairah-plate': 'Fujairah',
  'umm-al-quwain-plate': 'Umm Al Quwain',
};

/**
 * Although Dubizzle calls these "Number Plates", the site also files vehicle
 * *plate code letters* for boats etc. under odd leaf names. Only these are real
 * plate types; anything else is kept verbatim so nothing is silently dropped.
 */
const PLATE_TYPES = {
  'private-car': 'Private car',
  motorcycle: 'Motorcycle',
  'classic-car': 'Classic car',
};

/** `seller_account_type` -> the same readable values Car.sellerType uses. */
const SELLER_ACCOUNTS = {
  IN: 'Individual',
  DL: 'Dealer',
  BR: 'Business',
  AG: 'Agent',
  BZ: 'Business',
};

function titleCase(slug) {
  return String(slug)
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Pull the category slug list off a plate hit.
 * `category_v2` is absent for plates, so this uses the legacy `category.slug`
 * array and falls back to the slug tree.
 */
function categorySlugs(hit) {
  const direct = hit.category && Array.isArray(hit.category.slug) ? hit.category.slug : null;
  if (direct && direct.length) return direct.filter(Boolean);

  const tree = hit.category_slug_tree || {};
  const deepest = tree.lvl3 || tree.lvl2 || tree.lvl1 || tree.lvl0 || '';
  return String(deepest)
    .split('>')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * "18,000 AED" / "AED 18,000" / "Negotiable" -> number | null.
 * `parsePrice` already handles plain numbers and {value:{raw}} objects; the
 * string case only needs the digits, but a non-numeric string must NOT become 0.
 */
function parseDiscountedPrice(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') {
    const digits = value.replace(/[^0-9]/g, '');
    if (!digits) return null;
    const n = parseInt(digits, 10);
    return Number.isFinite(n) ? n : null;
  }
  return parsePrice(value);
}

/**
 * The plate number as printed. The `details` value is a number, so 1100 and
 * 606 arrive numerically; a handful of listings post leading zeros ("0069") in
 * `name.en` and those would be destroyed by parseInt. Prefer the textual `name`
 * when it agrees with the numeric detail, otherwise keep the detail.
 */
function plateNumberFrom(hit, spec) {
  const detail = spec.get('Plate number', 'plate_number');
  const name = hit.name && (hit.name.en !== undefined ? hit.name.en : hit.name);

  const fromDetail = detail === null || detail === undefined ? null : String(detail).trim();
  const fromName = typeof name === 'string' ? name.trim() : '';

  if (fromName && /^[0-9]+$/.test(fromName) && fromDetail && /^[0-9]+$/.test(fromDetail)) {
    // Same value modulo leading zeros -> the padded form is what the seller typed.
    if (parseInt(fromName, 10) === parseInt(fromDetail, 10)) return fromName;
  }
  if (fromDetail) return fromDetail;
  return fromName || null;
}

/**
 * A digit count must be 1..6. Anything else in `plate_number_length` (e.g. 2091
 * listings carry 6000 for "6,000 AED" or a code fragment) is not a digit count
 * and must not be stored as one.
 */
function normaliseDigitCount(value) {
  const n = toInt(value);
  if (n === null || n < 1 || n > 6) return null;
  return n;
}

/**
 * @param {object} hit an Algolia hit from the `motors.com` index
 * @returns {object|null} plate record (null when the hit has no usable id)
 */
function mapPlateHit(hit) {
  if (!hit || !hit.uuid) return null;

  const slugPath = categorySlugs(hit);
  // slugPath[0] = "number-plates", [1] = "<emirate>-plate", [2] = plate type.
  const emirateSlug = slugPath[1] || null;
  const typeSlug = slugPath[2] || null;

  const emirate = emirateSlug
    ? (EMIRATE_NAMES[emirateSlug] || titleCase(emirateSlug.replace(/-plate$/, '')))
    : null;
  const plateType = typeSlug ? (PLATE_TYPES[typeSlug] || titleCase(typeSlug)) : null;

  const locationList = hit.location_list || hit.places || {};
  const locationParts = Array.isArray(locationList.en) ? locationList.en.filter(Boolean) : [];
  // Same "Area, Emirate" presentation the car mapper uses.
  const location = locationParts.length >= 2
    ? `${locationParts[locationParts.length - 1]}, ${locationParts[locationParts.length - 2]}`
    : (locationParts.join(', ') || null);

  const neighbourhoodList = hit.neighbourhood && (hit.neighbourhood.en || hit.neighbourhood);
  const neighbourhood = Array.isArray(neighbourhoodList)
    ? neighbourhoodList.filter(Boolean).slice(-1)[0] || null
    : (neighbourhoodList || null);

  const photos = hit.photo_thumbnails || [];
  const photo = hit.photos && typeof hit.photos === 'object' ? hit.photos.lpv || hit.photos.thumb : null;

  const detailMap = hit.details && typeof hit.details === 'object' ? hit.details : {};
  const detailValue = (label) => {
    const def = detailMap[label];
    if (!def) return null;
    const en = def.en || def;
    return en && en.value !== undefined ? en.value : null;
  };

  // The readable code ("U", "AA", "RAK-Tower") lives in `details` and is what the
  // seller and the website show. It is MISSING on ~2,090 of 8,450 listings, and
  // on those the old fallback stored the raw top-level `plate_code` - which is a
  // numeric enum, not a code. That is how listing 49268d65... ("Dubai U 4269",
  // URL ".../dubai-u-4269-...") ended up showing code "59": 59 IS the enum for U
  // in Dubai, but the number means nothing to a human.
  //
  // The enum is emirate-relative (Dubai 39=A..64=Z, Ajman 82=A..86=E, ...), so it
  // can only be decoded with the emirate, which is resolved below.
  const codeText = toStringOrNull(detailValue('Plate code'));
  const codeNumeric = toInt(hit.plate_code);
  const numericIsPlaceholder = codeNumeric === null || codeNumeric <= 0;

  const plateStyle = toStringOrNull(detailValue('Plate style'));
  const plateCode = codeText || (numericIsPlaceholder ? null : decodePlateCodeEnum(emirate, codeNumeric));

  const absolute = hit.absolute_url && (hit.absolute_url.en || hit.absolute_url);

  const rawDiscount = toInt(hit.discount_percentage);
  const discountPercentage = rawDiscount === null ? null : Math.trunc(rawDiscount);

  const sellerCode = toStringOrNull(hit.seller_account_type);
  const negotiableRaw = detailValue('Negotiable') !== null
    ? detailValue('Negotiable')
    : (typeof hit.price === 'object' && hit.price !== null ? hit.price.negotiable : null);

  const plateNumber = plateNumberFrom(hit, {
    get: (...keys) => {
      for (const key of keys) {
        const v = detailValue(key);
        if (v !== undefined && v !== null && v !== '') return v;
      }
      return null;
    },
  });

  // Most sellers type nothing but the plate number into `name`
  // ("1100"), which is useless as a row label because the number already has
  // its own column. Keep a genuinely descriptive seller title, otherwise
  // compose one out of the structured fields.
  const rawTitle = toStringOrNull(hit.name && (hit.name.en || hit.name));
  const nameIsJustTheNumber = rawTitle !== null && /^[0-9]+$/.test(rawTitle)
    && plateNumber !== null && rawTitle.replace(/^0+/, '') === String(plateNumber).replace(/^0+/, '');
  const composed = [
    emirate,
    plateCode,
    plateNumber,
    plateStyle ? `(${plateStyle})` : null,
  ].filter(Boolean).join(' ');
  const title = nameIsJustTheNumber || !rawTitle ? (composed || null) : rawTitle;

  return {
    listingId: hit.uuid,
    plateNumber,
    plateNumberLength: normaliseDigitCount(
      detailValue('Number of digits') !== null ? detailValue('Number of digits') : hit.plate_number_length
    ),
    plateCode,
    plateStyle,
    emirate,
    plateType,
    categorySlug: slugPath.length ? `motors/${slugPath.join('/')}` : null,
    price: parseDiscountedPrice(hit.price),
    preDiscountPrice: hit.pre_discount_price === undefined ? null : parseDiscountedPrice(hit.pre_discount_price),
    discountPercentage,
    isPremium: toBool(hit.is_premium),
    title,
    sellerType: sellerCode ? (SELLER_ACCOUNTS[sellerCode] || sellerCode) : null,
    location: toStringOrNull(location),
    neighbourhood: toStringOrNull(neighbourhood),
    detailPageUrl: toStringOrNull(absolute || hit.permalink),
    isNegotiable: negotiableRaw === null || negotiableRaw === undefined ? false : (toBool(negotiableRaw) || false),
    thumbnailUrl: photos.length ? toStringOrNull(photos[0]) : toStringOrNull(photo),
    isVerifiedUser: toBool(hit.is_verified_user),
    // Algolia stores unix seconds; the shared helper returns ISO or null.
    createdAt: epochToIso(hit.created_at),
    added: epochToIso(hit.added),
  };
}

/** True when a hit belongs to the number-plates category (belt and braces). */
function isPlateHit(hit) {
  const slugs = categorySlugs(hit);
  if (slugs[0] === 'number-plates') return true;
  const paths = (hit.category_v2 && hit.category_v2.slug_paths) || [];
  return paths.includes('motors/number-plates');
}

module.exports = {
  mapPlateHit,
  isPlateHit,
  categorySlugs,
  normaliseDigitCount,
  plateNumberFrom,
  EMIRATE_NAMES,
  PLATE_TYPES,
  SELLER_ACCOUNTS,
  PLATE_CODE_ENUM,
  decodePlateCodeEnum,
};

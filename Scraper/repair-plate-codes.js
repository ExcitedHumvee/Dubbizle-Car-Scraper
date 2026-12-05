/**
 * Repair plate codes that were stored as Algolia's numeric enum.
 *
 *   node Scraper/repair-plate-codes.js            # report only (dry-run)
 *   node Scraper/repair-plate-codes.js --apply    # rewrite the rows
 *
 * Why this exists
 * ---------------
 * `plate-mapper.js` used to fall back to the top-level `plate_code` when a
 * listing had no `details["Plate code"]`, and stored that number verbatim. But
 * `plate_code` is an emirate-relative ENUM, not a code (Dubai 39=A .. 59=U .. 64=Z).
 *
 * That is why listing `49268d65a90346ebbef0b1510a4b3a33` - titled "Dubai U 4269"
 * with the URL ".../dubai-u-4269-..." - displayed code **59** instead of **U**.
 *
 * The mapper is fixed for new scrapes, but existing rows still hold the number.
 * Re-scraping would also work and would refresh everything else; this repairs
 * just the affected column, which is faster and safe to re-run.
 *
 * A row is a candidate when its stored code is all digits, is non-zero, AND
 * decodes to a different label for its emirate. Genuine numeric codes (Abu Dhabi
 * "50", "01"; Sharjah "1".."3") are protected two ways:
 *   1. their enum decodes to the identical string, so nothing changes, and
 *   2. any row whose stored value is not the enum is left alone (the readable
 *      detail always won when present).
 *
 * Rows are matched to the enum by value, which is only sound because a plate code
 * that a human would read as "59" cannot exist - Dubai has no code 59, and Abu
 * Dhabi's numeric codes are 01/2/4..18/50, none of which collide with the enum
 * range that produced them.
 */

require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { decodePlateCodeEnum } = require('./plate-mapper');

const apply = process.argv.includes('--apply');
const prisma = new PrismaClient();

async function main() {
  const total = await prisma.plate.count();
  const all = await prisma.plate.findMany({
    select: { listingId: true, plateCode: true, emirate: true, plateNumber: true, detailPageUrl: true },
  });

  const fixes = [];
  const undecodable = [];
  const ambiguous = [];

  for (const row of all) {
    const stored = row.plateCode;
    if (!stored) continue;
    // Only all-digit values can be a leaked enum; "U", "AA", "RAK-Tower", "White"
    // are already the readable form.
    if (!/^[0-9]+$/.test(stored)) continue;

    const numeric = Number(stored);
    if (numeric <= 0) continue; // 0 is the "no code" placeholder

    const decoded = decodePlateCodeEnum(row.emirate, numeric);

    if (decoded === null) {
      // Nothing in the table for this emirate+enum. Could be a genuine numeric
      // code (Abu Dhabi "50") or an enum we have not catalogued; either way we do
      // not touch it, but it is worth seeing.
      undecodable.push(row);
      continue;
    }

    if (decoded === stored) continue; // genuine numeric code that round-trips

    // Guard: if the URL slug names a code and it disagrees with our decode, skip
    // rather than overwrite with something we cannot corroborate.
    const slug = row.detailPageUrl && row.detailPageUrl.match(/number-plates\/[a-z-]+\/([a-z-]+)\/(?:\d{4}\/){3}([a-z0-9-]+?)---/i);
    if (slug) {
      const slugCode = slug[2].split('-')[0];
      if (/^[a-z]{1,3}$/i.test(slugCode) && slugCode.toUpperCase() !== decoded.toUpperCase()) {
        ambiguous.push({ ...row, decoded, slugCode });
        continue;
      }
    }

    fixes.push({ ...row, decoded });
  }

  console.log(`database        : prisma/prisma/dev.db`);
  console.log(`plates          : ${total}`);
  console.log(`numeric codes   : ${all.filter((r) => r.plateCode && /^[0-9]+$/.test(r.plateCode)).length}`);
  console.log(`to repair       : ${fixes.length}`);
  if (undecodable.length) console.log(`undecodable     : ${undecodable.length} (left alone)`);
  if (ambiguous.length) console.log(`ambiguous       : ${ambiguous.length} (left alone)`);

  if (fixes.length) {
    const byEmirate = {};
    for (const f of fixes) byEmirate[f.emirate] = (byEmirate[f.emirate] || 0) + 1;
    console.log('\nby emirate:');
    for (const [e, n] of Object.entries(byEmirate).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(e).padEnd(16)} ${n}`);
    }
    console.log('\nsample fixes:');
    for (const f of fixes.slice(0, 10)) {
      console.log(`  ${String(f.emirate).padEnd(14)} ${String(f.plateNumber).padStart(6)}  "${f.plateCode}" -> "${f.decoded}"`);
    }
  }

  if (ambiguous.length) {
    console.log('\nambiguous (stored value disagrees with the URL, not touched):');
    for (const a of ambiguous.slice(0, 10)) {
      console.log(`  ${a.emirate} ${a.plateNumber}: stored "${a.plateCode}", decode "${a.decoded}", url "${a.slugCode}"`);
    }
  }

  if (!fixes.length) {
    console.log('\nNothing to repair.');
    return;
  }

  if (!apply) {
    console.log('\n--dry-run: nothing changed. Re-run with --apply to rewrite these rows.');
    return;
  }

  console.log('\napplying...');
  let done = 0;
  // Group by identical replacement so each distinct code costs one updateMany.
  const groups = new Map();
  for (const f of fixes) {
    const key = `${f.emirate}|${f.decoded}`;
    if (!groups.has(key)) groups.set(key, { emirate: f.emirate, code: f.decoded, ids: [] });
    groups.get(key).ids.push(f.listingId);
  }

  for (const { emirate, code, ids } of groups.values()) {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const res = await prisma.plate.updateMany({
        where: { listingId: { in: chunk } },
        // Deliberately NOT bumping last_updated: this repairs a presentation bug,
        // it is not new data from a scrape.
        data: { plateCode: code },
      });
      done += res.count;
    }
  }

  console.log(`updated ${done} rows.`);
  console.log('\nNext: npm run export:plates && npm run sync:index   # rebuild index.html');
}

main()
  .catch((e) => { console.error('An error occurred:', e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());

/**
 * Delete listings that have not been seen in a recent scrape.
 *
 *   node Scraper/purge-stale.js --older-than 90            # report only
 *   node Scraper/purge-stale.js --older-than 90 --apply    # delete + VACUUM
 *
 * Why this exists
 * ---------------
 * Every scrape writes a full snapshot of the live inventory (~34.5k listings),
 * but rows are never removed, so dev.db accumulates listings that have since
 * been delisted. At the last audit, 82,853 of 117,993 cars (70%) had not been
 * seen in ANY recent scrape - and that number is identical whether you look back
 * 7, 14, 30, 90 or 180 days, i.e. they are stale from the pre-Algolia era rather
 * than gradually ageing out. Those rows were most of the ~99 MB.
 *
 * This is a data-destroying operation, so it is opt-in, dry-run by default, and
 * reports exactly what it would remove before touching anything.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const dryRun = !apply;
const otIdx = argv.indexOf('--older-than');
const olderThanDays = otIdx !== -1 ? parseInt(argv[otIdx + 1], 10) : 90;

if (!Number.isFinite(olderThanDays) || olderThanDays <= 0) {
  console.error('usage: node Scraper/purge-stale.js --older-than <days> [--apply]');
  process.exit(1);
}

const dbPath = path.join(__dirname, '..', 'prisma', 'prisma', 'dev.db');
const mb = (b) => (b / 1048576).toFixed(2) + ' MB';
const prisma = new PrismaClient();

async function main() {
  const sizeBefore = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  const one = async (sql, ...params) => (await prisma.$queryRawUnsafe(sql, ...params))[0];

  // Both datasets are pruned with the same rule. Each table has its own newest
  // timestamp: plate listings turn over much faster than cars, so a shared cutoff
  // would either keep dead plates or delete live cars.
  const tables = [
    { rows: 'Car', history: 'CarHistory', label: 'cars', newKey: 'cars' },
    { rows: 'Plate', history: 'PlateHistory', label: 'plates', newKey: 'plates' },
  ];

  /**
   * SQLite hands back whatever was stored in the column. Prisma writes epoch
   * milliseconds (as a bigint), but a row edited by hand during maintenance can
   * hold a TEXT date - and `Number('2020-01-01 00:00:00')` is NaN, which used to
   * reach Prisma as an Invalid Date and abort the whole run with an opaque
   * validation error. Parse every shape instead of trusting one.
   */
  const toMs = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'bigint') return Number(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
    const text = String(value).trim();
    if (/^-?\d+$/.test(text)) return Number(text);
    // "2020-01-01 00:00:00" is valid for SQLite but not for Date.parse on Safari
    // unless the space becomes a T.
    const parsed = Date.parse(text.includes('T') ? text : text.replace(' ', 'T'));
    return Number.isNaN(parsed) ? null : parsed;
  };

  const report = {};
  for (const t of tables) {
    const total = Number((await one(`SELECT COUNT(*) AS n FROM ${t.rows}`)).n);
    const historyTotal = Number((await one(`SELECT COUNT(*) AS n FROM ${t.history}`)).n);
    const newest = total ? toMs((await one(`SELECT MAX(last_updated) AS m FROM ${t.rows}`)).m) : 0;
    if (total && (newest === null || Number.isNaN(newest))) {
      console.warn(`${t.label}: could not read MAX(last_updated); skipping (is the column corrupt?)`);
      report[t.newKey] = { ...t, total, historyTotal, newest: 0, cutoff: new Date(NaN), doomed: 0, doomedHistory: 0, unreadable: true };
      continue;
    }
    const cutoff = new Date(newest - olderThanDays * 86400000);
    const doomed = total
      ? Number((await one(`SELECT COUNT(*) AS n FROM ${t.rows} WHERE last_updated < ?`, cutoff)).n)
      : 0;
    const doomedHistory = total
      ? Number((await one(
        `SELECT COUNT(*) AS n FROM ${t.history} WHERE listingId IN (SELECT listingId FROM ${t.rows} WHERE last_updated < ?)`,
        cutoff
      )).n)
      : 0;
    report[t.newKey] = { ...t, total, historyTotal, newest, cutoff, doomed, doomedHistory };
  }

  const newest = Math.max(...Object.values(report).map((r) => r.newest));

  console.log(`database    : ${dbPath}`);
  console.log(`size        : ${mb(sizeBefore)}`);
  for (const r of Object.values(report)) {
    console.log(`${(r.label + ':').padEnd(12)} ${String(r.total).padStart(7)} (${r.historyTotal} history rows), newest ${r.newest ? new Date(r.newest).toISOString() : 'n/a'}`);
  }
  console.log(`cutoff      : --older-than ${olderThanDays} days, per table`);

  const anyDoomed = Object.values(report).some((r) => r.doomed > 0);
  for (const r of Object.values(report)) {
    if (!r.total) continue;
    console.log(`\n${r.label.padEnd(12)} to delete: ${r.doomed} (${((100 * r.doomed) / r.total).toFixed(1)}%), ${r.doomedHistory} history rows; keep ${r.total - r.doomed}`);
  }

  if (!anyDoomed) {
    console.log('\nNothing to purge.');
    return;
  }

  const total = Object.values(report).reduce((a, r) => a + r.total, 0);
  const doomed = Object.values(report).reduce((a, r) => a + r.doomed, 0);

  if (dryRun) {
    const share = doomed / total;
    console.log(`\nestimated result: ~${mb(sizeBefore * (1 - share))} (from ~${mb(sizeBefore * share)} of stale data)`);
    console.log('\n--dry-run: nothing deleted. Re-run with --apply to purge.');
    return;
  }

  console.log('\ndeleting...');
  const t0 = Date.now();
  // CarHistory rows are removed explicitly: the relation is optional, so SQLite
  // has no ON DELETE CASCADE for it.
  let delHist = 0;
  let delRows = 0;
  for (const r of Object.values(report)) {
    if (!r.doomed) continue;
    delHist += await prisma.$executeRawUnsafe(
      `DELETE FROM ${r.history} WHERE listingId IN (SELECT listingId FROM ${r.rows} WHERE last_updated < ?)`,
      r.cutoff
    );
    delRows += await prisma.$executeRawUnsafe(`DELETE FROM ${r.rows} WHERE last_updated < ?`, r.cutoff);
  }
  console.log(`  deleted ${delHist} history rows and ${delRows} listings in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  console.log('running VACUUM...');
  await prisma.$executeRawUnsafe('VACUUM');

  const integrity = await one('PRAGMA integrity_check');
  const ok = integrity && Object.values(integrity)[0] === 'ok';
  const sizeAfter = fs.statSync(dbPath).size;
  const after = {};
  for (const r of Object.values(report)) {
    after[r.newKey] = Number((await one(`SELECT COUNT(*) AS n FROM ${r.rows}`)).n);
  }
  let orphans = 0;
  for (const r of Object.values(report)) {
    orphans += Number((await one(
      `SELECT COUNT(*) AS n FROM ${r.history} h LEFT JOIN ${r.rows} c ON c.listingId = h.listingId WHERE c.listingId IS NULL`
    )).n);
  }

  console.log(`\n=== result ===`);
  console.log(`size        : ${mb(sizeBefore)} -> ${mb(sizeAfter)}  (saved ${mb(sizeBefore - sizeAfter)})`);
  for (const r of Object.values(report)) {
    console.log(`${(r.label + ':').padEnd(12)} ${r.total} -> ${after[r.newKey]}`);
  }
  console.log(`orphans     : ${orphans}${orphans === 0 ? ' (none)' : ' (LEFTOVER HISTORY!)'}`);
  console.log(`integrity   : ${ok ? 'ok' : JSON.stringify(integrity)}`);

  if (orphans > 0) { console.error('\nERROR: orphan history rows remain.'); process.exit(1); }
  if (!ok) { console.error('\nERROR: integrity check failed.'); process.exit(1); }
  console.log('\nPurge complete. Run `npm run export:all && npm run sync:index` to rebuild index.html.');
}

main()
  .catch((e) => { console.error('An error occurred:', e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
/**
 * Import every JSON file in Scraper/unprocessed-plates/ into SQLite, then move
 * the files to Scraper/processed-plates/.
 *
 *   node Scraper/save-plates-to-db.js
 *
 * This is the plate twin of save-to-db.js and follows the exact same import
 * semantics, applied to the Plate / PlateHistory tables:
 *   - a file's timestamp comes from its name (`<ISO>-<count>.json`)
 *   - a row is skipped when the file timestamp is not newer than `last_updated`
 *   - only non-null incoming values are written; nulls never clobber real data
 *   - `last_updated` advances ONLY when a row's content actually changed
 *   - a PlateHistory row is recorded when the price changes, and on insert
 *     (plates have no mileage)
 *   - repeated listings inside one file collapse, first occurrence wins and
 *     later ones may only fill null gaps
 *   - files are only moved to processed-plates/ after their rows are committed
 *
 * Why a separate script and queue directory: plates live in their own tables and
 * have no columns in common with cars beyond a handful of bookkeeping fields.
 * One importer that sniffed record shapes to route them would be the easiest way
 * to end up with plates in the Car table.
 */

require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const fs = require('fs/promises');
const path = require('path');

const prisma = new PrismaClient();

const unprocessedDir = path.join(__dirname, 'unprocessed-plates');
const processedDir = path.join(__dirname, 'processed-plates');

/** Rows per createMany call. Keeps statements a sane size on huge imports. */
const INSERT_CHUNK = 500;
/** Ids per updateMany call. */
const UPDATE_CHUNK = 500;
/** Ids per chunked findMany, to stay well inside SQLite's bound-parameter limit. */
const LOOKUP_CHUNK = 4000;

/**
 * Parse `<ISO timestamp>-<count>.json` into the scrape timestamp.
 * e.g. `2026-09-22T16-36-49-34520.json` -> 2026-09-22T16:36:49.345Z
 */
function fileTimestampFromName(file) {
  const name = file.split('.')[0];
  const parts = name.split('T');
  if (parts.length < 2) return null;
  const timeParts = parts[1].split('-');
  if (timeParts.length < 4) return null;
  const isoStr = `${parts[0]}T${timeParts.slice(0, 3).join(':')}.${timeParts[3]}Z`;
  const d = new Date(isoStr);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toIntOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = parseInt(value, 10);
  return Number.isNaN(n) ? null : n;
}

/**
 * Compare a stored value with an incoming one by value, not by reference.
 *
 * This matters for the two DateTime columns: Prisma returns `Date` objects, and
 * `incomingDate !== storedDate` is ALWAYS true for two distinct Date instances
 * holding the same instant. Comparing them with `!==` made every re-import look
 * like a change, so every row was rewritten on every run.
 */
function valuesEqual(a, b) {
  if (a === b) return true; // covers null/undefined/primitives
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Date || b instanceof Date) {
    const at = a instanceof Date ? a.getTime() : new Date(a).getTime();
    const bt = b instanceof Date ? b.getTime() : new Date(b).getTime();
    return Number.isFinite(at) && at === bt;
  }
  return false;
}

/**
 * Build the exact Prisma payload for a plate.
 *
 * Only schema columns are included (a spread would pass unknown keys through and
 * fail validation), and every String? column is coerced defensively.
 */
function toPlatePayload(plateData, fileTimestamp) {
  const s = (v) => (v === undefined || v === null || v === '' ? null : (typeof v === 'string' ? v : String(v)));
  const b = (v) => (v === undefined || v === null ? null : Boolean(v));

  return {
    listingId: plateData.listingId,
    plateNumber: s(plateData.plateNumber),
    plateNumberLength: toIntOrNull(plateData.plateNumberLength),
    plateCode: s(plateData.plateCode),
    plateStyle: s(plateData.plateStyle),
    emirate: s(plateData.emirate),
    plateType: s(plateData.plateType),
    categorySlug: s(plateData.categorySlug),
    price: toIntOrNull(plateData.price),
    preDiscountPrice: toIntOrNull(plateData.preDiscountPrice),
    discountPercentage: toIntOrNull(plateData.discountPercentage),
    isPremium: b(plateData.isPremium),
    title: s(plateData.title),
    sellerType: s(plateData.sellerType),
    location: s(plateData.location),
    neighbourhood: s(plateData.neighbourhood),
    detailPageUrl: s(plateData.detailPageUrl),
    isNegotiable: b(plateData.isNegotiable),
    thumbnailUrl: s(plateData.thumbnailUrl),
    isVerifiedUser: b(plateData.isVerifiedUser),
    createdAt: plateData.createdAt ? new Date(plateData.createdAt) : null,
    added: plateData.added ? new Date(plateData.added) : null,
    last_updated: fileTimestamp,
  };
}

/**
 * Fields compared when deciding whether an existing row changed. Derived from
 * the payload minus the primary key and the bookkeeping timestamp.
 */
const COMPARE_FIELDS = Object.keys(toPlatePayload({ listingId: 'x' }, new Date(0)))
  .filter((k) => k !== 'listingId' && k !== 'last_updated');

/**
 * A scrape file can name the same listing more than once: the Algolia partitions
 * overlap, so a plate reachable from two partitions is returned by both.
 * Duplicates are normally identical, but older archives also contain
 * complementary rows for one listing (one carrying the price, another the
 * digit count).
 *
 * They MUST be collapsed before we write, because both writes key on `listingId`:
 *   - two inserts of the same id make `createMany` fail the whole chunk with
 *     P2002 (Unique constraint failed on `listingId`), aborting the import
 *   - an insert followed by an update would try to change a row that the same
 *     statement batch is still creating
 *   - `updateMany` would report the row as changed twice
 *
 * First occurrence wins - it is the one the importer would have written had the
 * duplicate been absent. Later occurrences may only *fill gaps*: the same rule the
 * cross-file path uses, so a null in a duplicate still never clobbers real data.
 *
 * History is capped at one row per listing per file, mirroring the old
 * find-then-update semantics (the check only noticed the first change), so a
 * duplicated price move does not distort the price history.
 */
function planFile(plates, fileTimestamp, existingById) {
  const inserts = [];
  const newHistory = [];
  const updates = new Map();      // JSON key -> { data, ids }
  const payloadByListing = new Map(); // listingId -> the payload queued in `inserts`
  const historyByListing = new Map();
  const seenThisFile = new Map(); // listingId -> the only bucket it occupies
  let skippedRecords = 0;
  let inFileDuplicates = 0;

  // Plates have no mileage, so unlike CarHistory the rows carry price only.
  function addHistory(listingId, price) {
    const row = { listingId, price, changed_at: fileTimestamp };
    const prevRow = historyByListing.get(listingId);
    if (prevRow) Object.assign(prevRow, row);
    else { newHistory.push(row); historyByListing.set(listingId, row); }
  }

  /**
   * Merge a repeated occurrence into the row already planned for this listing.
   * A duplicate can only ever *add* information, so the common case (byte
   * identical, or identical plus nulls) leaves `data` untouched and keeps the
   * original change-set grouping.
   */
  function mergeIntoExisting(bucket, payload) {
    if (bucket === 'insert') {
      const row = payloadByListing.get(payload.listingId);
      if (!row) return;
      const beforePrice = row.price;
      for (const key of COMPARE_FIELDS) {
        const incoming = payload[key];
        if (incoming === null || incoming === undefined) continue;
        const current = row[key];
        // FILL ONLY. The insert row is what a database row would have held if the
        // duplicate had never been present, so first occurrence wins and a later
        // occurrence may only supply what is still null.
        if (current === null || current === undefined) row[key] = incoming;
      }
      // Still the same batch insert, so the history row keeps the merged price -
      // exactly what the single-occurrence path would have written.
      if (beforePrice !== row.price) {
        addHistory(row.listingId, row.price);
      }
      return;
    }

    const prev = existingById.get(payload.listingId);
    if (!prev) return;
    const data = {};
    for (const key of COMPARE_FIELDS) {
      const incoming = payload[key];
      if (incoming === null || incoming === undefined) continue;
      const current = prev[key];
      if (current === null || current === undefined || !valuesEqual(incoming, current)) data[key] = incoming;
    }
    if (!Object.keys(data).length) return; // duplicate added nothing new

    data.last_updated = fileTimestamp;
    if (data.price !== undefined) addHistory(payload.listingId, data.price);

    // A gap-filling duplicate can land on a different change-set than the first
    // occurrence, so move the id to its new group instead of listing it twice.
    for (const group of updates.values()) {
      const at = group.ids.indexOf(payload.listingId);
      if (at !== -1) { group.ids.splice(at, 1); break; }
    }
    const key = JSON.stringify(data);
    let group = updates.get(key);
    if (!group) { group = { data, ids: [] }; updates.set(key, group); }
    group.ids.push(payload.listingId);
  }

  for (const plateData of plates) {
    if (!plateData || !plateData.listingId) { skippedRecords++; continue; }
    const listingId = plateData.listingId;

    // Repeated listing in this same file -> merge, never plan it twice.
    if (seenThisFile.has(listingId)) {
      inFileDuplicates++;
      mergeIntoExisting(seenThisFile.get(listingId), toPlatePayload(plateData, fileTimestamp));
      continue;
    }

    const payload = toPlatePayload(plateData, fileTimestamp);
    const prev = existingById.get(payload.listingId);

    if (!prev) {
      seenThisFile.set(listingId, 'insert');
      inserts.push(payload);
      payloadByListing.set(listingId, payload);
      addHistory(listingId, payload.price);
      continue;
    }

    // Not newer than what we already have -> nothing to do.
    if (fileTimestamp <= prev.last_updated) {
      seenThisFile.set(listingId, 'skipped');
      continue;
    }

    const data = {};
    let hasChanges = false;
    for (const key of COMPARE_FIELDS) {
      const incoming = payload[key];
      if (incoming === null || incoming === undefined) continue; // keep existing
      const current = prev[key];
      if (current === null || current === undefined || !valuesEqual(incoming, current)) {
        data[key] = incoming;
        hasChanges = true;
      }
    }

    // Content is identical to what is stored. Leave the row completely alone:
    // `last_updated` must keep meaning "when this plate's data last changed", not
    // "when we last looked at it". Bumping it here would also collapse thousands
    // of plates onto the same timestamp and destroy that signal.
    if (!hasChanges) {
      seenThisFile.set(listingId, 'unchanged');
      continue;
    }

    data.last_updated = fileTimestamp;

    // A plate has only one thing worth tracking over time: its asking price.
    if (data.price !== undefined && prev.price !== data.price) {
      addHistory(listingId, data.price);
    }

    // Plates from one scrape run usually share the same change-set; grouping by
    // shape collapses many updates into a few statements.
    const key = JSON.stringify(data);
    let group = updates.get(key);
    if (!group) { group = { data, ids: [] }; updates.set(key, group); }
    group.ids.push(listingId);
    seenThisFile.set(listingId, 'update');
  }

  // A later occurrence may have re-categorised an earlier one (it filled a gap,
  // so what first looked "unchanged" is now an update). That is rare; re-counting
  // from the final bucket of every listing keeps the per-file report exact.
  // Records carrying no listingId can never be stored, so they count as skipped.
  let unchanged = 0;
  let skipped = skippedRecords;
  for (const bucket of seenThisFile.values()) {
    if (bucket === 'unchanged') unchanged++;
    else if (bucket === 'skipped') skipped++;
  }

  return { inserts, newHistory, updates, unchanged, skipped, inFileDuplicates };
}

async function flush(plan, counters) {
  const { inserts, newHistory, updates } = plan;

  // Only rows from chunks that actually committed may be cached as existing, so a
  // mid-file failure cannot leave the in-memory view claiming a row exists.
  const committedIds = new Set();
  for (let i = 0; i < inserts.length; i += INSERT_CHUNK) {
    const chunk = inserts.slice(i, i + INSERT_CHUNK);
    await prisma.plate.createMany({ data: chunk });
    for (const row of chunk) committedIds.add(row.listingId);
  }
  counters.added += inserts.length;

  for (let i = 0; i < newHistory.length; i += INSERT_CHUNK) {
    await prisma.plateHistory.createMany({ data: newHistory.slice(i, i + INSERT_CHUNK) });
  }

  // An unchanged plate costs no SQL at all, so a re-import that finds nothing new
  // finishes without touching the database.
  if (!inserts.length && !newHistory.length && !updates.size) {
    return { statements: 0, committedIds };
  }

  let statements = 0;
  for (const { data, ids } of updates.values()) {
    // A duplicate that filled a gap can move a listing to another change-set,
    // leaving its first group empty.
    if (!ids.length) continue;
    for (let i = 0; i < ids.length; i += UPDATE_CHUNK) {
      const chunk = ids.slice(i, i + UPDATE_CHUNK);
      await prisma.plate.updateMany({ where: { listingId: { in: chunk } }, data });
      counters.updated += chunk.length;
      statements++;
    }
  }
  return { statements, committedIds };
}

async function main() {
  const started = Date.now();
  await fs.mkdir(processedDir, { recursive: true });
  await fs.mkdir(unprocessedDir, { recursive: true });

  const allFiles = await fs.readdir(unprocessedDir);
  const files = allFiles
    .filter((file) => path.extname(file) === '.json')
    .sort((a, b) => (fileTimestampFromName(a)?.getTime() || 0) - (fileTimestampFromName(b)?.getTime() || 0));

  const existingCount = await prisma.plate.count();
  console.log(`Total plates in the database: ${existingCount}`);
  if (!files.length) {
    console.log('Nothing to process - unprocessed/ contains no .json files.');
    return;
  }
  console.log(`Found ${files.length} file(s) to process.`);

  // Read every queued file up front so we know exactly which plates we need.
  const queued = [];
  const wantedIds = new Set();
  let totalRecords = 0;
  for (const file of files) {
    const fileTimestamp = fileTimestampFromName(file);
    if (!fileTimestamp) {
      console.warn(`Skipping ${file}: could not parse a timestamp from the filename.`);
      continue;
    }
    const plates = JSON.parse(await fs.readFile(path.join(unprocessedDir, file), 'utf-8'));
    queued.push({ file, fileTimestamp, plates });
    totalRecords += plates.length;
    for (const plate of plates) if (plate && plate.listingId) wantedIds.add(plate.listingId);
  }
  if (!queued.length) {
    console.log('No processable files (all filenames lacked a timestamp).');
    return;
  }
  console.log(`Queued ${totalRecords} records across ${queued.length} file(s), ${wantedIds.size} distinct listings.`);

  // Load ONLY the rows these files could affect, instead of the whole table.
  // Chunked to stay well inside SQLite's bound-parameter limit.
  console.log('Loading matching existing rows...');
  const tRead = Date.now();
  const existingById = new Map();
  const ids = [...wantedIds];
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const chunk = ids.slice(i, i + LOOKUP_CHUNK);
    const rows = await prisma.plate.findMany({ where: { listingId: { in: chunk } } });
    for (const row of rows) existingById.set(row.listingId, row);
  }
  console.log(`  loaded ${existingById.size} existing rows in ${((Date.now() - tRead) / 1000).toFixed(1)}s`);

  const counters = { added: 0, updated: 0 };
  const totalUnchanged = { value: 0 };
  const totalSkipped = { value: 0 };
  const totalDuplicates = { value: 0 };
  const completed = [];

  for (const { file, fileTimestamp, plates } of queued) {
    console.log(`\nProcessing ${file}, found ${plates.length} records.`);

    const before = { ...counters };
    const plan = planFile(plates, fileTimestamp, existingById);
    const { statements, committedIds } = await flush(plan, counters);
    totalUnchanged.value += plan.unchanged;
    totalSkipped.value += plan.skipped;
    totalDuplicates.value += plan.inFileDuplicates;

    // Keep the in-memory view current so later (newer) files compare correctly.
    for (const row of plan.inserts) {
      if (committedIds.has(row.listingId)) existingById.set(row.listingId, row);
    }
    for (const { data, ids: groupIds } of plan.updates.values()) {
      for (const id of groupIds) {
        const prev = existingById.get(id);
        if (!prev) continue;
        existingById.set(id, { ...prev, ...data });
      }
    }

    completed.push(file);
    console.log(`Finished processing ${file}:`);
    console.log(`  - Added: ${counters.added - before.added} new plates`);
    console.log(`  - Updated: ${counters.updated - before.updated} existing plates`);
    console.log(`  - No changes: ${plan.unchanged} plates (already up to date)`);
    console.log(`  - Skipped: ${plan.skipped} plates (not newer than stored)`);
    if (plan.inFileDuplicates) {
      console.log(`  - Duplicate listings in this file: ${plan.inFileDuplicates} (merged)`);
    }
    console.log(`  - SQL statements used: ${statements}`);
  }

  // Move files across only after their rows are committed.
  for (const file of completed) {
    await fs.rename(path.join(unprocessedDir, file), path.join(processedDir, file));
  }

  const finalCount = await prisma.plate.count();
  console.log(`\n--- Summary ---`);
  console.log(`Files processed : ${completed.length}`);
  console.log(`Added           : ${counters.added}`);
  console.log(`Updated         : ${counters.updated}`);
  console.log(`No changes      : ${totalUnchanged.value}`);
  console.log(`Skipped         : ${totalSkipped.value} (older than stored data)`);
  console.log(`Merged repeats  : ${totalDuplicates.value} (same listing twice in one file)`);
  console.log(`Total in DB     : ${finalCount}`);
  console.log(`Duration        : ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

main()
  .catch((error) => {
    console.error('An error occurred:', error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

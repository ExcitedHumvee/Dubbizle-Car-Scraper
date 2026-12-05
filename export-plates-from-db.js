const fs = require('fs');
const path = require('path');
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

// Write every plate to json (consumed by update-index-html-with-new-cars.js).
//
// Same normalisation as the car export so the two payloads behave identically in
// the browser: Date -> epoch ms, boolean -> 1/0, recursively for arrays/objects.
const prisma = new PrismaClient();

async function exportAllPlates() {
    try {
        console.log('Fetching all plates from the database...');
        const plates = await prisma.plate.findMany({
            orderBy: {
                last_updated: 'desc'
            }
        });

        function normalizeValue(val) {
            if (val === null || val === undefined) return val;
            if (val instanceof Date) return val.getTime();
            if (Array.isArray(val)) return val.map(normalizeValue);
            if (typeof val === 'boolean') return val ? 1 : 0;
            if (typeof val === 'object') {
                const out = {};
                for (const [k, v] of Object.entries(val)) {
                    out[k] = normalizeValue(v);
                }
                return out;
            }
            return val;
        }

        const normalized = plates.map((p) => normalizeValue(p));

        const out = { Plate: normalized };

        const outPath = path.join(__dirname, 'all-plates-from-db.json');
        fs.writeFileSync(outPath, JSON.stringify(out), 'utf8');
        console.log(`Wrote ${normalized.length} plates to ${outPath}`);
    } catch (err) {
        console.error('Failed to export plates:', err);
        process.exitCode = 1;
    } finally {
        await prisma.$disconnect();
    }
}

exportAllPlates();

/* Replace product images based on filename resolver.

Goal:
- Replace fallback/placeholder images with real images found in public/images/products
  by matching product slug/name to filenames.

Default behavior:
- Only updates products whose imageUrl is missing/placeholder OR is a fallback image.

Flags:
- --force: also overwrite non-upload images (won't overwrite /uploads/ by default)
- --dry-run: print changes without writing to DB

Usage:
  node scripts/replace-product-images-by-resolver.js
  node scripts/replace-product-images-by-resolver.js --dry-run
  node scripts/replace-product-images-by-resolver.js --force
*/

const path = require('path');

const { sequelize, models } = require('../models');
const { createResolver } = require('../services/productImageResolver');

function parseArgs(argv) {
  const args = new Set((argv || []).slice(2));
  return {
    dryRun: args.has('--dry-run') || args.has('-n'),
    force: args.has('--force') || args.has('-f')
  };
}

function isPlaceholderOrEmpty(v) {
  const s = String(v || '').trim();
  return !s || s === '/images/placeholder.svg';
}

function isFallback(v) {
  const s = String(v || '').trim();
  return s.startsWith('/images/products/fallback-');
}

function isUpload(v) {
  const s = String(v || '').trim();
  return s.startsWith('/uploads/');
}

function isReplaceable(v, { force }) {
  const s = String(v || '').trim();
  if (isPlaceholderOrEmpty(s) || isFallback(s)) return true;
  if (!force) return false;

  // In force mode: do not overwrite uploaded images.
  if (isUpload(s)) return false;

  // Allow overwriting other /images/products/* values.
  return true;
}

async function main() {
  const { dryRun, force } = parseArgs(process.argv);

  const publicDir = path.join(__dirname, '..', 'public');
  const resolver = createResolver({ publicDir });

  try {
    await sequelize.authenticate();

    const products = await models.Product.findAll({
      include: [{ model: models.Category }],
      order: [['id', 'ASC']]
    });

    let scanned = 0;
    let updated = 0;
    let skippedNoMatch = 0;
    let skippedNotReplaceable = 0;

    for (const p of products) {
      scanned++;

      const current = String(p.imageUrl || '').trim();
      if (!isReplaceable(current, { force })) {
        skippedNotReplaceable++;
        continue;
      }

      const resolved = resolver.resolve({ slug: p.slug, name: p.name });
      if (!resolved) {
        skippedNoMatch++;
        continue;
      }

      if (resolved === current) continue;

      if (dryRun) {
        // eslint-disable-next-line no-console
        console.log(`DRY-RUN: [${p.id}] ${p.name} (${p.slug})\n  from: ${current || '(empty)'}\n  to:   ${resolved}`);
        updated++;
        continue;
      }

      await p.update({ imageUrl: resolved });
      updated++;
    }

    // eslint-disable-next-line no-console
    console.log(
      `Replace complete. scanned=${scanned} updated=${updated} skippedNoMatch=${skippedNoMatch} skippedNotReplaceable=${skippedNotReplaceable} (dryRun=${dryRun} force=${force})`
    );
  } finally {
    await sequelize.close().catch(() => {});
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Replace images failed:', err);
  process.exit(1);
});

/* Remove fallback product images from DB.

This helps when you want to delete fallback-* files and stop using fallback logic.
- Any imageUrl starting with /images/products/fallback- will be replaced with /images/placeholder.svg

Usage:
  node scripts/remove-fallback-product-images.js
  node scripts/remove-fallback-product-images.js --dry-run
*/

const { sequelize, models } = require('../models');

function parseArgs(argv) {
  const args = new Set((argv || []).slice(2));
  return { dryRun: args.has('--dry-run') || args.has('-n') };
}

function isFallbackUrl(v) {
  const s = String(v || '').trim();
  return s.startsWith('/images/products/fallback-');
}

async function main() {
  const { dryRun } = parseArgs(process.argv);

  try {
    await sequelize.authenticate();

    const products = await models.Product.findAll({ order: [['id', 'ASC']] });

    let scanned = 0;
    let updated = 0;

    for (const p of products) {
      scanned++;
      if (!isFallbackUrl(p.imageUrl)) continue;

      if (dryRun) {
        // eslint-disable-next-line no-console
        console.log(`DRY-RUN: [${p.id}] ${p.name} (${p.slug}) from ${p.imageUrl} -> /images/placeholder.svg`);
        updated++;
        continue;
      }

      await p.update({ imageUrl: '/images/placeholder.svg' });
      updated++;
    }

    // eslint-disable-next-line no-console
    console.log(`Fallback cleanup complete. scanned=${scanned} updated=${updated} (dryRun=${dryRun})`);
  } finally {
    await sequelize.close().catch(() => {});
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Remove fallback images failed:', err);
  process.exit(1);
});

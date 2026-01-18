const path = require('path');

const { sequelize, models } = require('../models');
const { createResolver } = require('../services/productImageResolver');

function isMissingImage(v) {
  const s = String(v || '').trim();
  return !s || s === '/images/placeholder.svg' || s.startsWith('/images/products/fallback-');
}

async function main() {
  const publicDir = path.join(__dirname, '..', 'public');
  const resolver = createResolver({ publicDir });

  try {
    await sequelize.authenticate();

    const products = await models.Product.findAll({ order: [['id', 'ASC']] });
    let updated = 0;

    for (const p of products) {
      if (!isMissingImage(p.imageUrl)) continue;

      const resolved = resolver.resolve({ slug: p.slug, name: p.name });
      if (!resolved) continue;

      await p.update({ imageUrl: resolved });
      updated++;
    }

    // eslint-disable-next-line no-console
    console.log(`Backfill complete. Updated ${updated} product(s).`);
  } finally {
    await sequelize.close().catch(() => {});
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Backfill failed:', err);
    process.exit(1);
  });

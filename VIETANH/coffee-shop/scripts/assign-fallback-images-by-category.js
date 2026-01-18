/* Assign fallback images for products still missing images.

This script is meant to complement the name/slug resolver:
- Step 1: run `npm run backfill-images` (uses resolver)
- Step 2: run this script to assign category fallbacks for remaining missing items

Usage:
  node scripts/assign-fallback-images-by-category.js
*/

const path = require('path');

const { sequelize, models } = require('../models');
const { normalizeKey } = require('../services/productImageResolver');

function isMissingImage(v) {
  const s = String(v || '').trim();
  return !s || s === '/images/placeholder.svg';
}

function pickFallbackForCategory(categoryName) {
  const key = normalizeKey(categoryName || '');

  // Keep filenames ASCII-only so URLs are stable.
  // You can replace these with real photos later.
  const map = {
    topping: 'fallback-topping.svg',
    'do-nuong': 'fallback-snack.svg',
    'do-chien': 'fallback-snack.svg',
    'do-uong-nong': 'fallback-hot.svg',
    healthy: 'fallback-healthy.svg',

    // Drinks (cold or mixed): generic fallback
    'ca-phe': 'fallback-drink.svg',
    tra: 'fallback-drink.svg',
    'tra-sua': 'fallback-drink.svg',
    matcha: 'fallback-drink.svg',

    // Sauces / base ingredients: treat similarly to topping
    'sot-moc-nguyen-vi': 'fallback-topping.svg'
  };

  return map[key] || null;
}

async function main() {
  try {
    await sequelize.authenticate();

    const products = await models.Product.findAll({
      include: [{ model: models.Category }],
      order: [['id', 'ASC']]
    });

    let updated = 0;

    for (const p of products) {
      if (!isMissingImage(p.imageUrl)) continue;

      const categoryName = p.Category ? p.Category.name : '';
      const fallback = pickFallbackForCategory(categoryName);
      if (!fallback) continue;

      await p.update({ imageUrl: `/images/products/${fallback}` });
      updated++;
    }

    // eslint-disable-next-line no-console
    console.log(`Assigned fallback images to ${updated} product(s).`);
  } finally {
    await sequelize.close().catch(() => {});
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Assign fallback images failed:', err);
  process.exit(1);
});

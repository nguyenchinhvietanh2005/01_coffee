/* List products missing images.

Criteria (missing):
- imageUrl is empty OR equals /images/placeholder.svg
- OR imageUrl points to a local file under /images/products or /uploads but the file does not exist
- OR (optional) resolver cannot find an image match in public/images/products

Usage:
  node scripts/list-missing-product-images.js
*/

const fs = require('fs');
const path = require('path');

const { sequelize, models } = require('../models');
const { createResolver } = require('../services/productImageResolver');

function isPlaceholderOrEmpty(v) {
  const s = String(v || '').trim();
  return !s || s === '/images/placeholder.svg';
}

function existsPublicFile(publicDir, urlPath) {
  const s = String(urlPath || '').trim();
  if (!s.startsWith('/')) return null;

  // Only validate local static paths we serve.
  if (!(s.startsWith('/images/') || s.startsWith('/uploads/'))) return null;

  // URL paths may be percent-encoded (spaces/unicode). Decode for filesystem lookup.
  let rel = s.replace(/^\//, '');
  try { rel = decodeURIComponent(rel); } catch (e) { /* ignore */ }
  const abs = path.join(publicDir, rel);
  return fs.existsSync(abs);
}

async function main() {
  const publicDir = path.join(__dirname, '..', 'public');
  const resolver = createResolver({ publicDir });

  try {
    await sequelize.authenticate();

    const products = await models.Product.findAll({
      include: [{ model: models.Category }],
      order: [['id', 'ASC']]
    });

    const missing = [];

    for (const p of products) {
      const imageUrl = p.imageUrl;
      const isEmpty = isPlaceholderOrEmpty(imageUrl);

      let localMissing = false;
      const localCheck = existsPublicFile(publicDir, imageUrl);
      if (localCheck === false) localMissing = true;

      const inferred = resolver.resolve({ slug: p.slug, name: p.name });
      const hasInferred = !!inferred;

      // Missing if empty/placeholder and no inferred match.
      // Also missing if it points to a local file that doesn't exist.
      if ((isEmpty && !hasInferred) || localMissing) {
        missing.push({
          id: p.id,
          name: p.name,
          slug: p.slug,
          category: p.Category ? p.Category.name : '',
          imageUrl: String(imageUrl || '').trim(),
          reason: localMissing
            ? 'local-file-not-found'
            : 'no-image-match'
        });
      }
    }

    if (!missing.length) {
      // eslint-disable-next-line no-console
      console.log('All products have images (or resolvable matches).');
      return;
    }

    // eslint-disable-next-line no-console
    console.log(`Missing images: ${missing.length} product(s)`);
    for (const it of missing) {
      // eslint-disable-next-line no-console
      console.log(`- [${it.id}] ${it.name} (${it.slug}) | ${it.category} | imageUrl="${it.imageUrl}" | ${it.reason}`);
    }
  } finally {
    await sequelize.close().catch(() => {});
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('List missing images failed:', err);
  process.exit(1);
});

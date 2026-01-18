const express = require('express');
const router = express.Router();
const { models, sequelize } = require('../models');
const { Op } = require('sequelize');

function stripSizeSuffixFromName(name) {
  return String(name || '').replace(/\s*\((M|L)\)\s*$/i, '').trim();
}

function getSizeFromName(name) {
  const m = String(name || '').match(/\((M|L)\)\s*$/i);
  return m ? m[1].toUpperCase() : null;
}

function groupSizeVariants(products) {
  // Detect legacy seed variants like "Hồng trà (M)" / "Hồng trà (L)" and group them.
  const groups = new Map();
  const passthrough = [];

  for (const p of products || []) {
    const size = getSizeFromName(p.name);
    if (!size) {
      passthrough.push(p);
      continue;
    }

    const baseName = stripSizeSuffixFromName(p.name);
    // base slug: remove trailing -m / -l only for these detected variants
    const baseSlug = String(p.slug || '').replace(/-(m|l)$/i, '');
    const key = `${p.categoryId || ''}::${baseSlug || baseName}`;
    if (!groups.has(key)) groups.set(key, { baseName, baseSlug, category: p.Category, imageUrl: p.imageUrl, bySize: {} });
    const g = groups.get(key);
    g.bySize[size] = p;
    // prefer any non-empty image
    if (!g.imageUrl && p.imageUrl) g.imageUrl = p.imageUrl;
    if (!g.category && p.Category) g.category = p.Category;
  }

  const out = [];
  for (const p of passthrough) out.push(p);

  for (const g of groups.values()) {
    const mProd = g.bySize.M || null;
    const lProd = g.bySize.L || null;
    const rep = mProd || lProd;
    if (!rep) continue;

    // Sequelize instances don't spread reliably; always convert to plain object.
    const repPlain = (rep && typeof rep.toJSON === 'function') ? rep.toJSON() : (rep && typeof rep.get === 'function' ? rep.get({ plain: true }) : rep);

    const prices = [mProd, lProd].filter(Boolean).map(x => parseFloat(x.price) || 0).filter(n => n > 0);
    const minPrice = prices.length ? Math.min(...prices) : (parseFloat(rep.price) || 0);
    const maxPrice = prices.length ? Math.max(...prices) : (parseFloat(rep.price) || 0);
    const priceLabel = (minPrice && maxPrice && minPrice !== maxPrice)
      ? `${Math.round(minPrice).toLocaleString('vi-VN')} - ${Math.round(maxPrice).toLocaleString('vi-VN')} VND`
      : `${Math.round(minPrice || 0).toLocaleString('vi-VN')} VND`;

    out.push({
      ...repPlain,
      // Keep original fields (id/slug/price) from representative for compatibility.
      id: rep.id,
      slug: rep.slug,
      price: rep.price,
      Category: (repPlain && repPlain.Category) ? repPlain.Category : (rep.Category || g.category || null),
      displayName: g.baseName,
      priceLabel,
      hasSizeVariants: !!(mProd && lProd)
    });
  }

  // stable-ish order: by id ASC of representative
  out.sort((a, b) => (a.id || 0) - (b.id || 0));
  return out;
}

router.get('/', async (req, res) => {
  const categorySlug = req.query.category || 'all';
  const search = req.query.search ? String(req.query.search).trim() : null;
  let where = {};
  if (categorySlug !== 'all') {
    const cat = await models.Category.findOne({ where: { slug: categorySlug } });
    if (cat) where.categoryId = cat.id;
    else where.categoryId = null; // no results
  }
  if (search) {
    const Op = require('sequelize').Op;
    // use substring for case-insensitive-ish match across dialects
    where = { ...where, name: { [Op.substring]: search } };
  }
  let page = Math.max(parseInt(req.query.page || '1', 10), 1);
  let pageSize = Math.max(parseInt(req.query.pageSize || '16', 10), 4);
  let products = [];
  let totalCount = 0;
  let totalPages = 1;
  if (categorySlug === 'all') {
    const offset = (page - 1) * pageSize;
    const result = await models.Product.findAndCountAll({ where, include: models.Category, limit: pageSize, offset, order: [['id','ASC']] });
    products = groupSizeVariants(result.rows);
    totalCount = result.count;
    totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  } else {
    // for specific category show all items (no pagination controls)
    products = groupSizeVariants(await models.Product.findAll({ where, include: models.Category, order: [['id','ASC']] }));
    totalCount = products.length;
    page = 1;
    pageSize = totalCount || 1;
    totalPages = 1;
  }
  // determine friendly category label
  let categoryLabel = categorySlug;
  if (categorySlug === 'all') categoryLabel = 'Tất cả';
  else {
    const c = await models.Category.findOne({ where: { slug: categorySlug } });
    if (c) categoryLabel = c.name;
  }
  const categories = await models.Category.findAll({ order: [['id','ASC']] });
  res.render('products', { products, category: categoryLabel, categorySlug, categories, search, page, pageSize, totalPages, totalCount });
});

router.get('/:slug', async (req, res) => {
  const p = await models.Product.findOne({ where: { slug: req.params.slug }, include: models.Category });
  if (!p) return res.status(404).render('error', { status: 404, message: 'Sản phẩm không tìm thấy' });

  // Legacy size variants support: "Tên (M)" / "Tên (L)" seeded as separate products.
  const sizeVariants = [];
  try {
    const name = String(p.name || '');
    const mName = name.match(/\((M|L)\)\s*$/i);
    if (mName) {
      const baseSlug = String(p.slug || '').replace(/-(m|l)$/i, '');
      const candidates = await models.Product.findAll({
        where: {
          slug: { [Op.in]: [baseSlug + '-m', baseSlug + '-l'] }
        },
        limit: 2,
        order: [['id', 'ASC']]
      }).catch(() => []);

      for (const c of candidates) {
        const szMatch = String(c.name || '').match(/\((M|L)\)\s*$/i);
        const sz = szMatch ? szMatch[1].toUpperCase() : null;
        if (!sz) continue;
        sizeVariants.push({
          size: sz,
          productId: c.id,
          price: parseFloat(c.price) || 0,
          slug: c.slug
        });
      }
      sizeVariants.sort((a, b) => (a.size === 'M' ? -1 : 1));
    }
  } catch (e) {
    // ignore
  }
  // find related products from same category
  let related = [];
  if (p.categoryId) {
    related = await models.Product.findAll({ where: { categoryId: p.categoryId, id: { [require('sequelize').Op.ne]: p.id } }, include: models.Category, limit: 4 });
  }

  // Toppings catalog (price + display name) for add-on suggestions and price calculation
  let toppingsCatalog = [];
  try {
    const toppingCategory = await models.Category.findOne({ where: { slug: 'topping' } });
    if (toppingCategory) {
      const tops = await models.Product.findAll({
        where: { categoryId: toppingCategory.id },
        order: [['price', 'ASC'], ['id', 'ASC']]
      });
      toppingsCatalog = tops.map(t => ({
        id: t.id,
        slug: t.slug,
        name: t.name,
        price: parseFloat(t.price) || 0
      }));
    }
  } catch (e) {
    toppingsCatalog = [];
  }

  // Best seller stats
  let soldQty = 0;
  try {
    const rows = await models.OrderItem.findAll({
      attributes: [[sequelize.fn('SUM', sequelize.col('quantity')), 'totalQty']],
      where: { productId: p.id }
    });
    soldQty = parseInt(rows?.[0]?.get?.('totalQty'), 10) || 0;
  } catch (e) {
    soldQty = 0;
  }

  // Simple rating heuristic (deterministic enough, improves with sales)
  const base = 4.2;
  const boost = Math.min(0.7, Math.log10(soldQty + 1) * 0.35);
  const ratingAvg = Math.round((base + boost) * 10) / 10;
  const ratingCount = Math.max(0, soldQty * 3);

  // Global best-sellers (for upsell section)
  const MIN_PURCHASES_FOR_POPULAR = 50;
  let bestSellers = [];
  try {
    const rows = await models.OrderItem.findAll({
      attributes: [
        'productId',
        [sequelize.fn('SUM', sequelize.col('quantity')), 'totalQty']
      ],
      include: [{ model: models.Product, include: [models.Category] }],
      group: ['productId', 'Product.id', 'Product->Category.id'],
      having: sequelize.where(sequelize.fn('SUM', sequelize.col('quantity')), { [Op.gt]: MIN_PURCHASES_FOR_POPULAR }),
      order: [[sequelize.literal('totalQty'), 'DESC']],
      limit: 6
    });
    bestSellers = rows
      .map(r => {
        const prod = r.Product;
        if (!prod || prod.id === p.id) return null;
        prod.dataValues.totalSold = parseInt(r.get('totalQty'), 10) || 0;
        return prod;
      })
      .filter(Boolean)
      .slice(0, 4);
  } catch (e) {
    bestSellers = [];
  }
  if (!bestSellers.length) {
    const orderItemsCount = await models.OrderItem.count().catch(() => 0);
    if (orderItemsCount > 0) {
      bestSellers = [];
    } else {
    bestSellers = await models.Product.findAll({
      where: { id: { [require('sequelize').Op.ne]: p.id } },
      include: models.Category,
      order: [['salesCount', 'DESC'], ['id', 'ASC']],
      limit: 4
    });
    }
  }

  // Map toppings slug -> display name (from DB catalog)
  const toppingsMap = {};
  for (const t of toppingsCatalog) toppingsMap[t.slug] = t.name;

  res.render('product', {
    product: p,
    related,
    bestSellers,
    toppingsCatalog,
    toppingsMap,
    soldQty,
    ratingAvg,
    ratingCount,
    sizeVariants
  });
});

module.exports = router;

const express = require('express');
const router = express.Router();
const { models } = require('../models');

function normalizeBaseName(name) {
  // remove size markers like (M) or (L)
  return name.replace(/\s*\(M\)|\s*\(L\)/gi, '').trim();
}

router.get('/', async (req, res) => {
  // top groups: all, do-an-vat (snacks), do-uong (drinks)
  const allProducts = await models.Product.findAll({ include: [models.Category], order: [['name','ASC']] });

  // snacks
  const snackCat = await models.Category.findOne({ where: { slug: 'do-an-vat' } });
  const snacks = snackCat ? await models.Product.findAll({ where: { categoryId: snackCat.id }, order: [['name','ASC']] }) : [];

  // drinks - group by subcategories
  const drinkSlugs = ['ca-phe','sua-chua','tra-sua','tra','matcha','healthy','do-nong'];
  const drinkGroups = [];
  for (const slug of drinkSlugs) {
    const cat = await models.Category.findOne({ where: { slug } });
    if (!cat) continue;
    const products = await models.Product.findAll({ where: { categoryId: cat.id }, order: [['name','ASC']] });
    // group items by base name to collect M/L
    const grouped = {};
    for (const p of products) {
      const base = normalizeBaseName(p.name);
      if (!grouped[base]) grouped[base] = { name: base, sizes: {}, items: [] };
      if (/\(M\)/i.test(p.name)) grouped[base].sizes.M = p.price;
      else if (/\(L\)/i.test(p.name)) grouped[base].sizes.L = p.price;
      else grouped[base].price = p.price;
      grouped[base].items.push(p);
    }
    drinkGroups.push({ slug, name: cat.name, products: Object.values(grouped) });
  }

  res.render('catalog', { allProducts, snacks, drinkGroups });
});

module.exports = router;

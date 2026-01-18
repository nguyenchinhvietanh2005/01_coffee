const express = require('express');
const router = express.Router();
const { models, sequelize } = require('../models');
const { Op } = require('sequelize');

router.get('/about', (req, res) => {
  return res.render('about', { title: 'Về tiệm • 0.1 Coffee' });
});

router.get('/wishlist', (req, res) => {
  return res.render('wishlist', { title: 'Yêu thích • 0.1 Coffee' });
});

router.get('/', async (req, res) => {
  try {
    // Best sellers (top products by total ordered quantity)
    // Fallback: isFeatured/newest if there are no orders yet.
    const MIN_PURCHASES_FOR_POPULAR = 50;
    let bestSellers = [];
    try {
      const rows = await models.OrderItem.findAll({
        attributes: [
          'productId',
          [sequelize.fn('SUM', sequelize.col('quantity')), 'totalQty']
        ],
        include: [{
          model: models.Product,
          include: [models.Category]
        }],
        group: ['productId', 'Product.id', 'Product->Category.id'],
        having: sequelize.where(sequelize.fn('SUM', sequelize.col('quantity')), { [Op.gt]: MIN_PURCHASES_FOR_POPULAR }),
        order: [[sequelize.literal('totalQty'), 'DESC']],
        limit: 6
      });
      bestSellers = rows
        .map(r => {
          const p = r.Product;
          if (!p) return null;
          // expose total sold to views if needed later
          p.dataValues.totalSold = parseInt(r.get('totalQty'), 10) || 0;
          return p;
        })
        .filter(Boolean);
    } catch (e) {
      bestSellers = [];
    }

    // Only show fallback products when there are no orders at all.
    // If there are orders but none cross the threshold, keep empty.
    if (!bestSellers.length) {
      const orderItemsCount = await models.OrderItem.count().catch(() => 0);
      if (orderItemsCount > 0) {
        return res.render('index', { bestSellers: [] });
      }
      bestSellers = await models.Product.findAll({
        include: [models.Category],
        order: [['isFeatured', 'DESC'], ['salesCount', 'DESC'], ['id', 'ASC']],
        limit: 6
      });
    }

    return res.render('index', { bestSellers });
  } catch (err) {
    console.error('Error building homepage lists:', err);
    return res.render('index', { bestSellers: [] });
  }
});

module.exports = router;

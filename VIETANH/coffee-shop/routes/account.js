const express = require('express');
const router = express.Router();
const { models } = require('../models');
const { ensureAuthenticated } = require('../middleware/auth');

router.get('/', ensureAuthenticated, async (req, res) => {
  const user = await models.User.findByPk(req.session.user.id);
  res.render('account', { user });
});

router.get('/edit', ensureAuthenticated, async (req, res) => {
  const user = await models.User.findByPk(req.session.user.id);
  res.render('account_edit', { user });
});

router.post('/edit', ensureAuthenticated, async (req, res) => {
  const { name, phone, address, email } = req.body;
  // check email uniqueness if changed
  const user = await models.User.findByPk(req.session.user.id);
  if (!user) return res.redirect('/auth/login');
  if (email && email !== user.email) {
    const existing = await models.User.findOne({ where: { email } });
    if (existing) {
      return res.status(400).render('account_edit', { user: Object.assign({}, user.get(), req.body), error: 'Email đã có người sử dụng' });
    }
  }
  await models.User.update({ name, phone, address, email }, { where: { id: req.session.user.id } });
  req.session.user.name = name;
  req.session.user.email = email || req.session.user.email;
  res.redirect('/account');
});

router.get('/orders', ensureAuthenticated, async (req, res) => {
  const orders = await models.Order.findAll({ where: { userId: req.session.user.id }, include: [{ model: models.OrderItem, include: [models.Product] }], order: [['createdAt','DESC']] });
  res.render('orders', { orders });
});

router.post('/delete', ensureAuthenticated, async (req, res) => {
  await models.User.destroy({ where: { id: req.session.user.id } });
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;

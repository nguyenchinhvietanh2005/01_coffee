const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const { body, validationResult } = require('express-validator');
const { models } = require('../models');

function safeRedirectPath(p) {
  if (!p || typeof p !== 'string') return null;
  // only allow relative paths
  if (!p.startsWith('/')) return null;
  if (p.startsWith('//')) return null;
  // avoid bouncing back into auth flows
  if (p.startsWith('/auth')) return null;
  return p;
}

router.get('/login', (req, res) => {
  res.render('login', {
    data: {},
    errors: [],
    next: safeRedirectPath(req.query.next) || '',
    admin: req.query.admin === '1' || req.query.admin === 'true'
  });
});

router.get('/register', (req, res) => {
  res.render('register', { data: {}, errors: [], next: safeRedirectPath(req.query.next) || '' });
});

router.post('/register', [
  body('email').isEmail().withMessage('Email không hợp lệ'),
  body('password').isLength({ min: 6 }).withMessage('Mật khẩu ít nhất 6 ký tự')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).render('register', { errors: errors.array(), data: req.body, next: safeRedirectPath(req.body.next) || '' });
  }
  const { name, email, password } = req.body;
  const existing = await models.User.findOne({ where: { email } });
  if (existing) {
    return res.status(400).render('register', { errors: [{ msg: 'Email đã được sử dụng' }], data: req.body, next: safeRedirectPath(req.body.next) || '' });
  }
  const hash = await bcrypt.hash(password, 10);
  const user = await models.User.create({ name: name || email.split('@')[0], email, passwordHash: hash });
  req.session.user = { id: user.id, name: user.name, email: user.email, role: user.role };
  const nextPath = safeRedirectPath(req.body.next);
  res.redirect(nextPath || '/');
});

router.post('/login', [
  body('email').isEmail().withMessage('Email không hợp lệ'),
  body('password').notEmpty().withMessage('Mật khẩu bắt buộc')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).render('login', {
      errors: errors.array(),
      data: req.body,
      next: safeRedirectPath(req.body.next) || '',
      admin: req.body.admin === '1' || req.body.admin === 'true'
    });
  }
  const { email, password } = req.body;
  const user = await models.User.findOne({ where: { email } });
  if (!user) {
    return res.status(400).render('login', {
      errors: [{ msg: 'Email hoặc mật khẩu không đúng' }],
      data: req.body,
      next: safeRedirectPath(req.body.next) || '',
      admin: req.body.admin === '1' || req.body.admin === 'true'
    });
  }
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    return res.status(400).render('login', {
      errors: [{ msg: 'Email hoặc mật khẩu không đúng' }],
      data: req.body,
      next: safeRedirectPath(req.body.next) || '',
      admin: req.body.admin === '1' || req.body.admin === 'true'
    });
  }

  const adminOnly = req.body.admin === '1' || req.body.admin === 'true';
  if (adminOnly && user.role !== 'admin') {
    return res.status(403).render('login', {
      errors: [{ msg: 'Tài khoản này không có quyền admin.' }],
      data: { email },
      next: safeRedirectPath(req.body.next) || '',
      admin: true
    });
  }
    req.session.user = { id: user.id, name: user.name, email: user.email, role: user.role };

    // merge session cart into DB cart for authenticated users
    try {
      const sessionCart = req.session.cartVariants || {};
      if (Object.keys(sessionCart).length > 0) {
        // find or create cart
        let cart = await models.Cart.findOne({ where: { userId: user.id }, include: [{ model: models.CartItem, as: 'items' }] });
        if (!cart) cart = await models.Cart.create({ userId: user.id });

        for (const key of Object.keys(sessionCart)) {
          const item = sessionCart[key];
          // item shape: { productId, quantity, size, toppings, sweetness }
          // try to find existing CartItem with same product + variants
          const existing = await models.CartItem.findOne({ where: { cartId: cart.id, productId: item.productId, size: item.size, sweetness: item.sweetness, toppings: JSON.stringify(item.toppings || []) } });
          if (existing) {
            existing.quantity = (existing.quantity || 0) + (item.quantity || 1);
            await existing.save();
          } else {
            await models.CartItem.create({ cartId: cart.id, productId: item.productId, quantity: item.quantity || 1, size: item.size, toppings: JSON.stringify(item.toppings || []), sweetness: item.sweetness });
          }
        }

        // clear session cart after merge
        delete req.session.cartVariants;
      }
    } catch (mergeErr) {
      console.error('Error merging session cart to DB:', mergeErr);
    }

    const nextPath = safeRedirectPath(req.body.next);
    if (nextPath) return res.redirect(nextPath);
    if (user.role === 'admin') return res.redirect('/admin');
    res.redirect('/');
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

router.get('/forgot', (req, res) => {
  res.render('forgot', { message: null });
});

router.post('/forgot', async (req, res) => {
  const { email } = req.body;
  // In a real app we would send an email with a reset link.
  // Here we simulate success whether or not email exists.
  res.render('forgot', { message: 'Nếu email tồn tại trong hệ thống, chúng tôi đã gửi hướng dẫn khôi phục.' });
});

module.exports = router;

const express = require('express');
const router = express.Router();
const { models } = require('../models');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');

const VOUCHERS = {
  COFFEE11: { code: 'COFFEE11', label: 'Giảm 10% (tối đa 30k)', type: 'percent', value: 10, maxDiscount: 30000, minSubtotal: 100000 },
  WELCOME: { code: 'WELCOME', label: 'Giảm 20k', type: 'amount', value: 20000, minSubtotal: 150000 },
  FREESHIP: { code: 'FREESHIP', label: 'Miễn phí ship', type: 'freeship', value: 0, minSubtotal: 120000 }
};

const SHIPPING_METHODS = {
  standard: { key: 'standard', label: 'Giao thường', fee: 15000 },
  express: { key: 'express', label: 'Giao nhanh', fee: 25000 }
};

const FREE_SHIP_THRESHOLD = 200000;

async function getToppingsPriceMap() {
  try {
    const toppingCategory = await models.Category.findOne({ where: { slug: 'topping' } });
    if (!toppingCategory) return {};
    const tops = await models.Product.findAll({ where: { categoryId: toppingCategory.id } });
    const map = {};
    for (const t of tops) map[t.slug] = { name: t.name, price: parseFloat(t.price) || 0 };
    return map;
  } catch (e) {
    return {};
  }
}

function calcToppingsTotal(toppingSlugs, toppingMap) {
  if (!toppingSlugs || !toppingSlugs.length) return 0;
  let sum = 0;
  for (const slug of toppingSlugs) sum += (toppingMap[slug]?.price || 0);
  return sum;
}

function formatVariant(variant, toppingMap) {
  if (!variant) return '';
  const parts = [];
  if (variant.size) parts.push(`Size: ${variant.size}`);
  if (variant.sweetness) parts.push(`Ngọt: ${variant.sweetness}`);
  if (variant.toppings && variant.toppings.length) {
    const names = variant.toppings.map(s => toppingMap[s]?.name || s);
    parts.push(`Topping: ${names.join(', ')}`);
  }
  return parts.join(' • ');
}

function getCartPricingSession(req) {
  if (!req.session.cartPricing || typeof req.session.cartPricing !== 'object') {
    req.session.cartPricing = { voucherCode: '', shippingMethod: 'standard' };
  }
  if (!req.session.cartPricing.shippingMethod) req.session.cartPricing.shippingMethod = 'standard';
  if (typeof req.session.cartPricing.voucherCode !== 'string') req.session.cartPricing.voucherCode = '';
  return req.session.cartPricing;
}

function normalizeVoucherCode(raw) {
  const code = String(raw || '').trim().toUpperCase();
  return code.replace(/\s+/g, '');
}

function computeDiscount(subtotal, voucherCode) {
  const s = Math.max(0, Math.round(parseFloat(subtotal) || 0));
  const code = normalizeVoucherCode(voucherCode);
  if (!code) return { code: '', discount: 0, freeship: false, message: '' };

  const v = VOUCHERS[code];
  if (!v) return { code: '', discount: 0, freeship: false, message: 'Mã giảm giá không hợp lệ.' };
  if (v.minSubtotal && s < v.minSubtotal) {
    return { code: '', discount: 0, freeship: false, message: `Đơn tối thiểu ${v.minSubtotal.toLocaleString('vi-VN')} VND để dùng mã.` };
  }

  if (v.type === 'freeship') {
    return { code: v.code, discount: 0, freeship: true, message: `Đã áp dụng: ${v.label}` };
  }

  let discount = 0;
  if (v.type === 'amount') discount = Math.round(v.value || 0);
  if (v.type === 'percent') {
    discount = Math.round((s * (parseFloat(v.value) || 0)) / 100);
    if (v.maxDiscount) discount = Math.min(discount, Math.round(v.maxDiscount));
  }

  discount = Math.max(0, Math.min(discount, s));
  return { code: v.code, discount, freeship: false, message: `Đã áp dụng: ${v.label}` };
}

function computeShippingFee(subtotalAfterDiscount, shippingMethod, hasFreeShipVoucher) {
  const mKey = String(shippingMethod || 'standard');
  const method = SHIPPING_METHODS[mKey] || SHIPPING_METHODS.standard;
  const s = Math.max(0, Math.round(parseFloat(subtotalAfterDiscount) || 0));
  if (hasFreeShipVoucher) return { methodKey: method.key, fee: 0, reason: 'voucher' };
  if (s >= FREE_SHIP_THRESHOLD) return { methodKey: method.key, fee: 0, reason: 'threshold' };
  return { methodKey: method.key, fee: Math.round(method.fee || 0), reason: '' };
}

function computeTotals(items, pricing) {
  const subtotal = Math.round((items || []).reduce((s, i) => s + (parseFloat(i.subtotal) || 0), 0));
  const disc = computeDiscount(subtotal, pricing && pricing.voucherCode);
  const afterDiscount = Math.max(0, subtotal - (disc.discount || 0));
  const ship = computeShippingFee(afterDiscount, pricing && pricing.shippingMethod, !!disc.freeship);
  const totalPayable = Math.max(0, afterDiscount + (ship.fee || 0));
  return {
    subtotal,
    discountAmount: disc.discount || 0,
    voucherCode: disc.code || '',
    voucherMessage: disc.message || '',
    shippingMethod: ship.methodKey,
    shippingFee: ship.fee || 0,
    freeShipReason: ship.reason || '',
    totalPayable
  };
}

function buildPaymentRef(req) {
  const uid = req && req.session && req.session.user ? String(req.session.user.id) : 'guest';
  return `COFFEE11-${uid}-${Date.now()}`;
}

function buildQrPayload({ amount, ref }) {
  // Default payload is a simple text that can be encoded as QR.
  // You can override fully via env var PAYMENT_QR_PAYLOAD.
  const fixed = process.env.PAYMENT_QR_PAYLOAD;
  if (fixed && String(fixed).trim()) return String(fixed).trim();

  const account = process.env.PAYMENT_QR_ACCOUNT ? String(process.env.PAYMENT_QR_ACCOUNT).trim() : '';
  const bank = process.env.PAYMENT_QR_BANK ? String(process.env.PAYMENT_QR_BANK).trim() : '';
  const name = process.env.PAYMENT_QR_NAME ? String(process.env.PAYMENT_QR_NAME).trim() : '';
  const a = Math.max(0, Math.round(parseFloat(amount) || 0));
  // Keep it short for QR reliability.
  return [
    'PAY',
    bank ? `BANK=${bank}` : null,
    account ? `ACC=${account}` : null,
    name ? `NAME=${name}` : null,
    `AMOUNT=${a}`,
    ref ? `REF=${String(ref).slice(0, 40)}` : null
  ].filter(Boolean).join('|');
}

async function buildQrDataUrl(payload) {
  const text = String(payload || '').trim();
  if (!text) return '';
  try {
    return await QRCode.toDataURL(text, { margin: 1, width: 280, errorCorrectionLevel: 'M' });
  } catch (e) {
    return '';
  }
}

function getStaticQrUrl() {
  const envUrl = process.env.PAYMENT_QR_IMAGE_URL ? String(process.env.PAYMENT_QR_IMAGE_URL).trim() : '';
  if (envUrl) return envUrl;

  // default locations if user drops the file into public/images
  const publicDir = path.join(__dirname, '..', 'public');
  const candidates = [
    { file: path.join(publicDir, 'images', 'payment-qr.jpg'), url: '/images/payment-qr.jpg' },
    { file: path.join(publicDir, 'images', 'payment-qr.png'), url: '/images/payment-qr.png' },
    { file: path.join(publicDir, 'images', 'vietqr.jpg'), url: '/images/vietqr.jpg' },
    { file: path.join(publicDir, 'images', 'vietqr.png'), url: '/images/vietqr.png' }
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c.file)) return c.url;
    } catch (e) {
      // ignore
    }
  }
  return '';
}

function getPendingCheckout(req) {
  if (!req.session) return null;
  const pc = req.session.pendingCheckout;
  if (!pc || typeof pc !== 'object') return null;
  return pc;
}

function clearPendingCheckout(req) {
  if (req.session && req.session.pendingCheckout) delete req.session.pendingCheckout;
}

// initialize cart in session (variants)
function ensureCart(req, res, next) {
  if (!req.session.cartVariants) req.session.cartVariants = {};
  next();
}

router.use(ensureCart);

// view cart
router.get('/', async (req, res) => {
  const toppingMap = await getToppingsPriceMap();
  const pricing = getCartPricingSession(req);
  // if user authenticated, load from DB-backed cart
  if (req.session.user) {
    const cart = await models.Cart.findOne({ where: { userId: req.session.user.id }, include: [{ model: models.CartItem, as: 'items', include: [models.Product] }] });
    const items = [];
    if (cart && cart.items) {
      for (const ci of cart.items) {
        const p = ci.Product;
        const qty = ci.quantity || 0;
        let toppings = [];
        try { toppings = JSON.parse(ci.toppings || '[]'); } catch (e) { toppings = []; }
        const unitBase = parseFloat(p.price) || 0;
        const toppingsTotal = calcToppingsTotal(toppings, toppingMap);
        const unit = unitBase + toppingsTotal;
        const subtotal = unit * qty;
        const variant = { size: ci.size, toppings, sweetness: ci.sweetness };
        items.push({ id: ci.id, product: p, quantity: qty, unitPrice: unit, subtotal, variant, variantText: formatVariant(variant, toppingMap) });
      }
    }
    const totals = computeTotals(items, pricing);
    return res.render('cart', {
      items,
      total: totals.totalPayable,
      subtotal: totals.subtotal,
      discountAmount: totals.discountAmount,
      shippingFee: totals.shippingFee,
      voucherCode: totals.voucherCode,
      voucherMessage: totals.voucherMessage,
      shippingMethod: totals.shippingMethod,
      shippingMethods: Object.values(SHIPPING_METHODS),
      freeShipReason: totals.freeShipReason
    });
  }

  // anonymous session cart (existing behavior)
  const cartVariants = req.session.cartVariants || {};
  let items = [];
  const keys = Object.keys(cartVariants);
  if (keys.length) {
    const ids = [...new Set(keys.map(k => parseInt(k.split('::')[0])) )].filter(Boolean);
    const products = await models.Product.findAll({ where: { id: ids } });
    const prodMap = {};
    for (const p of products) prodMap[p.id] = p;
    for (const k of keys) {
      const parts = k.split('::');
      const pid = parseInt(parts[0]);
      const size = parts[1] || null;
      const toppingsRaw = parts[2] || '';
      const toppings = toppingsRaw ? toppingsRaw.split('|') : [];
      const sweetness = parts[3] || null;
      const qty = cartVariants[k] || 0;
      const p = prodMap[pid];
      if (!p) continue;
      const unitBase = parseFloat(p.price) || 0;
      const toppingsTotal = calcToppingsTotal(toppings, toppingMap);
      const unit = unitBase + toppingsTotal;
      const subtotal = unit * qty;
      const variant = { size, toppings, sweetness };
      items.push({ key: k, product: p, quantity: qty, unitPrice: unit, subtotal, variant, variantText: formatVariant(variant, toppingMap) });
    }
  }
  const totals = computeTotals(items, pricing);
  res.render('cart', {
    items,
    total: totals.totalPayable,
    subtotal: totals.subtotal,
    discountAmount: totals.discountAmount,
    shippingFee: totals.shippingFee,
    voucherCode: totals.voucherCode,
    voucherMessage: totals.voucherMessage,
    shippingMethod: totals.shippingMethod,
    shippingMethods: Object.values(SHIPPING_METHODS),
    freeShipReason: totals.freeShipReason
  });
});

router.post('/voucher', (req, res) => {
  const pricing = getCartPricingSession(req);
  const raw = req.body && (req.body.voucherCode || req.body.code);
  const code = normalizeVoucherCode(raw);
  if (!code) {
    pricing.voucherCode = '';
    if (req.session) req.session.flash = { type: 'success', message: 'Đã xoá mã giảm giá.' };
    return res.redirect('/cart');
  }

  if (!VOUCHERS[code]) {
    pricing.voucherCode = '';
    if (req.session) req.session.flash = { type: 'danger', message: 'Mã giảm giá không hợp lệ.' };
    return res.redirect('/cart');
  }
  pricing.voucherCode = code;
  if (req.session) req.session.flash = { type: 'success', message: `Đã lưu mã: ${code}` };
  return res.redirect('/cart');
});

router.post('/shipping', (req, res) => {
  const pricing = getCartPricingSession(req);
  const method = String((req.body && req.body.shippingMethod) || 'standard');
  pricing.shippingMethod = SHIPPING_METHODS[method] ? method : 'standard';
  if (req.session) req.session.flash = { type: 'success', message: 'Đã cập nhật phương thức giao hàng.' };
  return res.redirect('/cart');
});

// add to cart (supports size, toppings, sweetness)
router.post('/add/:id', async (req, res) => {
  let id = parseInt(req.params.id);
  const variantProductId = parseInt(req.body.variantProductId || '', 10);
  if (Number.isFinite(variantProductId) && variantProductId > 0) {
    id = variantProductId;
  }
  const qty = parseInt(req.body.qty) || 1;
  const size = req.body.size || '';
  const toppings = req.body.toppings ? (Array.isArray(req.body.toppings) ? req.body.toppings : [req.body.toppings]) : [];
  const sweetness = req.body.sweetness || '';
  const buyNow = req.body.buyNow === '1' || req.body.buyNow === 'true';
  const accept = (req.get('Accept') || '').toLowerCase();
  const wantsJson = req.xhr || accept.includes('application/json');
  const redirectTarget = buyNow ? '/cart' : 'back';
  // persist to DB if authenticated
  if (req.session.user) {
    let cart = await models.Cart.findOne({ where: { userId: req.session.user.id }, include: [{ model: models.CartItem, as: 'items' }] });
    if (!cart) cart = await models.Cart.create({ userId: req.session.user.id });
    const toppingsJson = JSON.stringify(toppings || []);
    const existing = await models.CartItem.findOne({ where: { cartId: cart.id, productId: id, size: size || null, sweetness: sweetness || null, toppings: toppingsJson } });
    if (existing) {
      existing.quantity = (existing.quantity || 0) + qty;
      await existing.save();
    } else {
      await models.CartItem.create({ cartId: cart.id, productId: id, quantity: qty, size: size || null, toppings: toppingsJson, sweetness: sweetness || null });
    }
    if (req.session) req.session.flash = { type: 'success', message: 'Đã thêm vào giỏ hàng thành công.' };
    if (wantsJson) return res.json({ ok: true, message: 'Đã thêm vào giỏ hàng thành công.', redirect: buyNow ? '/cart' : null });
    return res.redirect(redirectTarget);
  }

  const keyParts = [id, size || '', (toppings||[]).join('|'), sweetness || ''];
  const key = keyParts.join('::');
  req.session.cartVariants[key] = (req.session.cartVariants[key] || 0) + qty;
  if (req.session) req.session.flash = { type: 'success', message: 'Đã thêm vào giỏ hàng thành công.' };
  if (wantsJson) return res.json({ ok: true, message: 'Đã thêm vào giỏ hàng thành công.', redirect: buyNow ? '/cart' : null });
  return res.redirect(redirectTarget);
});

// update quantity for a variant (expects key in body)
router.post('/update', async (req, res) => {
  const key = req.body.key;
  const qty = parseInt(req.body.qty) || 0;
  if (!key) return res.redirect('/cart');
  // if authenticated and key is actually a DB cart item id
  if (req.session.user && key.startsWith('db:')) {
    const id = parseInt(key.split(':')[1]);
    if (!isNaN(id)) {
      const ci = await models.CartItem.findByPk(id);
      if (ci) {
        if (qty <= 0) await ci.destroy(); else { ci.quantity = qty; await ci.save(); }
      }
    }
    return res.redirect('/cart');
  }

  if (qty <= 0) delete req.session.cartVariants[key]; else req.session.cartVariants[key] = qty;
  res.redirect('/cart');
});

// remove variant by key
router.post('/remove', async (req, res) => {
  const key = req.body.key;
  if (!key) return res.redirect('/cart');
  if (req.session.user && key.startsWith('db:')) {
    const id = parseInt(key.split(':')[1]);
    if (!isNaN(id)) {
      try {
        const ci = await models.CartItem.findByPk(id);
        if (ci) await ci.destroy();
      } catch (e) { /* ignore */ }
    }
    return res.redirect('/cart');
  }
  if (key) delete req.session.cartVariants[key];
  res.redirect('/cart');
});

// clear cart
router.post('/clear', async (req, res) => {
  const accept = (req.get('Accept') || '').toLowerCase();
  const wantsJson = req.xhr || accept.includes('application/json');
  try {
    if (req.session && req.session.cartVariants) req.session.cartVariants = {};
    if (req.session && req.session.cart) req.session.cart = {};
    if (req.session && req.session.cartPricing) req.session.cartPricing = { voucherCode: '', shippingMethod: 'standard' };

    if (req.session && req.session.user) {
      const cart = await models.Cart.findOne({ where: { userId: req.session.user.id } }).catch(() => null);
      if (cart) {
        await models.CartItem.destroy({ where: { cartId: cart.id } }).catch(() => null);
      }
    }

    const message = 'Đã xoá giỏ hàng.';
    if (req.session) req.session.flash = { type: 'success', message };
    if (wantsJson) return res.json({ ok: true, message });
    return res.redirect('/cart');
  } catch (e) {
    const message = 'Không thể xoá giỏ hàng. Bạn thử lại nhé.';
    if (wantsJson) return res.status(500).json({ ok: false, error: message });
    if (req.session) req.session.flash = { type: 'danger', message };
    return res.redirect('/cart');
  }
});

// checkout (create Order)
router.post('/checkout', async (req, res) => {
  if (!req.session.user) return res.redirect('/auth/login');
  const toppingMap = await getToppingsPriceMap();
  const pricing = getCartPricingSession(req);
  // support checkout from DB-backed cart if authenticated
  let items = [];
  if (req.session.user) {
    const cart = await models.Cart.findOne({ where: { userId: req.session.user.id }, include: [{ model: models.CartItem, as: 'items', include: [models.Product] }] });
    if (!cart || !cart.items || !cart.items.length) return res.redirect('/cart');
    for (const ci of cart.items) {
      const p = ci.Product;
      const qty = ci.quantity || 0;
      if (!p || qty <= 0) continue;
      let toppings = [];
      try { toppings = JSON.parse(ci.toppings || '[]'); } catch (e) { toppings = []; }
      const unitBase = parseFloat(p.price) || 0;
      const unit = unitBase + calcToppingsTotal(toppings, toppingMap);
      items.push({ product: p, quantity: qty, size: ci.size, toppings, sweetness: ci.sweetness, unitPrice: unit });
    }
  } else {
    const cartVariants = req.session.cartVariants || {};
    const keys = Object.keys(cartVariants);
    if (!keys.length) return res.redirect('/cart');
    const ids = [...new Set(keys.map(k => parseInt(k.split('::')[0])) )].filter(Boolean);
    const products = await models.Product.findAll({ where: { id: ids } });
    const prodMap = {};
    for (const p of products) prodMap[p.id] = p;
    for (const k of keys) {
      const pid = parseInt(k.split('::')[0]);
      const parts = k.split('::');
      const size = parts[1] || null;
      const toppingsRaw = parts[2] || '';
      const toppings = toppingsRaw ? toppingsRaw.split('|') : [];
      const sweetness = parts[3] || null;
      const q = cartVariants[k] || 0;
      const p = prodMap[pid];
      if (!p || q <= 0) continue;
      const unitBase = parseFloat(p.price) || 0;
      const unit = unitBase + calcToppingsTotal(toppings, toppingMap);
      items.push({ product: p, quantity: q, size, toppings, sweetness, unitPrice: unit });
    }
  }

  // compute totals and go to QR step (do NOT create order yet)
  const subtotal = Math.round(items.reduce((s,i)=> s + ((parseFloat(i.unitPrice) || 0) * (parseInt(i.quantity, 10) || 0)), 0));
  const disc = computeDiscount(subtotal, pricing && pricing.voucherCode);
  const afterDiscount = Math.max(0, subtotal - (disc.discount || 0));
  const ship = computeShippingFee(afterDiscount, pricing && pricing.shippingMethod, !!disc.freeship);
  const totalPayable = Math.max(0, afterDiscount + (ship.fee || 0));

  const address = String(req.body.address || '').trim();
  const phone = String(req.body.phone || '').trim();
  if (!address || !phone) return res.redirect('/cart');

  const ref = buildPaymentRef(req);
  const qrPayload = buildQrPayload({ amount: totalPayable, ref });
  const staticQrUrl = getStaticQrUrl();
  const qrDataUrl = staticQrUrl ? '' : await buildQrDataUrl(qrPayload);

  // snapshot in session so user must confirm after scanning QR
  req.session.pendingCheckout = {
    createdAt: Date.now(),
    ref,
    address,
    phone,
    totals: {
      subtotal,
      discountAmount: disc.discount || 0,
      shippingFee: ship.fee || 0,
      voucherCode: disc.code || null,
      totalPayable
    },
    items: items.map(it => ({
      productId: it.product && it.product.id,
      name: it.product && it.product.name,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      subtotal: (parseFloat(it.unitPrice) || 0) * (parseInt(it.quantity, 10) || 0),
      size: it.size || null,
      toppings: it.toppings || [],
      sweetness: it.sweetness || null
    })),
    qr: { payload: qrPayload, dataUrl: qrDataUrl, staticUrl: staticQrUrl }
  };

  return res.redirect('/cart/checkout/qr');
});

router.get('/checkout/qr', async (req, res) => {
  if (!req.session.user) return res.redirect('/auth/login');
  const pending = getPendingCheckout(req);
  if (!pending) return res.redirect('/cart');
  // expire after 15 minutes
  const ageMs = Date.now() - (pending.createdAt || 0);
  if (!Number.isFinite(ageMs) || ageMs > 15 * 60 * 1000) {
    clearPendingCheckout(req);
    if (req.session) req.session.flash = { type: 'danger', message: 'Phiên thanh toán QR đã hết hạn. Vui lòng checkout lại.' };
    return res.redirect('/cart');
  }
  // If user added a static QR after starting checkout, pick it up.
  if (pending.qr && !pending.qr.staticUrl) {
    const staticUrl = getStaticQrUrl();
    if (staticUrl) pending.qr.staticUrl = staticUrl;
  }
  return res.render('checkout_qr', { pending });
});

router.post('/checkout/confirm', async (req, res) => {
  if (!req.session.user) return res.redirect('/auth/login');
  const pending = getPendingCheckout(req);
  if (!pending || !pending.items || !pending.items.length) return res.redirect('/cart');

  // create order from snapshot (assumes user has scanned and paid)
  const order = await models.Order.create({
    userId: req.session.user.id,
    totalAmount: pending.totals && pending.totals.totalPayable ? pending.totals.totalPayable : 0,
    subtotalAmount: pending.totals && pending.totals.subtotal ? pending.totals.subtotal : 0,
    discountAmount: pending.totals && pending.totals.discountAmount ? pending.totals.discountAmount : 0,
    shippingFee: pending.totals && pending.totals.shippingFee ? pending.totals.shippingFee : 0,
    voucherCode: pending.totals && pending.totals.voucherCode ? pending.totals.voucherCode : null,
    status: 'paid',
    address: pending.address || '',
    phone: pending.phone || ''
  });

  for (const it of pending.items) {
    const pid = parseInt(it.productId, 10);
    const qty = Math.max(1, Math.min(parseInt(it.quantity, 10) || 1, 50));
    const unitPrice = parseFloat(it.unitPrice) || 0;
    await models.OrderItem.create({
      orderId: order.id,
      productId: pid,
      quantity: qty,
      unitPrice,
      subtotal: unitPrice * qty,
      size: it.size,
      toppings: JSON.stringify(it.toppings || []),
      sweetness: it.sweetness
    });
    try {
      await models.Product.increment({ salesCount: qty }, { where: { id: pid } });
    } catch (e) {
      // ignore
    }
  }

  // clear DB cart or session cart
  try {
    const cart = await models.Cart.findOne({ where: { userId: req.session.user.id } }).catch(() => null);
    if (cart) await models.CartItem.destroy({ where: { cartId: cart.id } }).catch(() => null);
  } catch (e) {
    // ignore
  }

  // clear pricing selections after successful checkout
  if (req.session && req.session.cartPricing) req.session.cartPricing = { voucherCode: '', shippingMethod: 'standard' };

  clearPendingCheckout(req);
  return res.render('checkout_success', { order });
});

router.post('/checkout/cancel', (req, res) => {
  clearPendingCheckout(req);
  return res.redirect('/cart');
});

module.exports = router;


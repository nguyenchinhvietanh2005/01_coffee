const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const router = require('express').Router();
const { body, validationResult } = require('express-validator');
const { Op } = require('sequelize');
const { models, sequelize } = require('../models');
const { ensureAuthenticated, ensureAdmin } = require('../middleware/auth');
const { createResolver } = require('../services/productImageResolver');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads');
try { fs.mkdirSync(uploadDir, { recursive: true }); } catch (e) { /* ignore */ }

function pickImageExtension(file) {
  const ext = String(path.extname(file.originalname || '') || '').toLowerCase();
  if (ext && ext.length <= 6) return ext;
  const mime = String(file.mimetype || '').toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg';
  if (mime === 'image/png') return '.png';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/avif') return '.avif';
  return '';
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const ext = pickImageExtension(file);
      const rand = Math.random().toString(16).slice(2);
      cb(null, `p-${Date.now()}-${rand}${ext}`);
    }
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const mime = String(file.mimetype || '').toLowerCase();
    const ok = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/avif'
    ].includes(mime);
    cb(ok ? null : new Error('Chỉ cho phép upload ảnh JPG/PNG/WebP/GIF/AVIF.'), ok);
  }
});

const productImageResolver = createResolver({ publicDir: path.join(__dirname, '..', 'public') });
const normalizeMissingImage = (v) => {
  const s = String(v || '').trim();
  return !s || s === '/images/placeholder.svg' ? null : s;
};

const chatbotConfigPath = path.join(__dirname, '..', 'config', 'chatbot.json');

function toLocalYmd(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function toLocalYm(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

async function getRevenueSeries({ days = 14, months = 12, statusFilter = 'completed' }) {
  const safeDays = Math.max(7, Math.min(90, parseInt(days, 10) || 14));
  const safeMonths = Math.max(3, Math.min(24, parseInt(months, 10) || 12));
  const safeStatus = (statusFilter === 'all' || statusFilter === 'completed') ? statusFilter : 'completed';

  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);

  const dayFrom = new Date(todayStart);
  dayFrom.setDate(dayFrom.getDate() - (safeDays - 1));
  const dayToExclusive = new Date(todayStart);
  dayToExclusive.setDate(dayToExclusive.getDate() + 1);

  const monthToExclusive = new Date(todayStart);
  monthToExclusive.setMonth(monthToExclusive.getMonth() + 1);
  monthToExclusive.setDate(1);
  monthToExclusive.setHours(0, 0, 0, 0);

  const monthFrom = new Date(monthToExclusive);
  monthFrom.setMonth(monthFrom.getMonth() - safeMonths);
  monthFrom.setDate(1);
  monthFrom.setHours(0, 0, 0, 0);

  const whereStatusSql = safeStatus === 'completed' ? "AND status = 'completed'" : '';

  // SQLite: group by day/month using strftime.
  const dailyRows = await sequelize.query(
    `SELECT
      strftime('%Y-%m-%d', createdAt) AS bucket,
      COUNT(*) AS orders,
      SUM(CAST(totalAmount AS REAL)) AS revenue
    FROM Orders
    WHERE createdAt >= :from AND createdAt < :to
      ${whereStatusSql}
    GROUP BY bucket
    ORDER BY bucket ASC`,
    {
      replacements: { from: dayFrom.toISOString(), to: dayToExclusive.toISOString() },
      type: sequelize.QueryTypes.SELECT
    }
  ).catch(() => []);

  const monthlyRows = await sequelize.query(
    `SELECT
      strftime('%Y-%m', createdAt) AS bucket,
      COUNT(*) AS orders,
      SUM(CAST(totalAmount AS REAL)) AS revenue
    FROM Orders
    WHERE createdAt >= :from AND createdAt < :to
      ${whereStatusSql}
    GROUP BY bucket
    ORDER BY bucket ASC`,
    {
      replacements: { from: monthFrom.toISOString(), to: monthToExclusive.toISOString() },
      type: sequelize.QueryTypes.SELECT
    }
  ).catch(() => []);

  const dailyMap = new Map();
  for (const r of dailyRows) {
    dailyMap.set(String(r.bucket), {
      revenue: parseFloat(r.revenue || 0) || 0,
      orders: parseInt(r.orders || 0, 10) || 0
    });
  }

  const dailyLabels = [];
  const dailyRevenue = [];
  const dailyOrders = [];
  for (let i = 0; i < safeDays; i++) {
    const d = new Date(dayFrom);
    d.setDate(dayFrom.getDate() + i);
    const key = toLocalYmd(d);
    const row = dailyMap.get(key) || { revenue: 0, orders: 0 };
    dailyLabels.push(key);
    dailyRevenue.push(row.revenue);
    dailyOrders.push(row.orders);
  }

  const monthlyMap = new Map();
  for (const r of monthlyRows) {
    monthlyMap.set(String(r.bucket), {
      revenue: parseFloat(r.revenue || 0) || 0,
      orders: parseInt(r.orders || 0, 10) || 0
    });
  }

  const monthlyLabels = [];
  const monthlyRevenue = [];
  const monthlyOrders = [];
  for (let i = 0; i < safeMonths; i++) {
    const d = new Date(monthFrom);
    d.setMonth(monthFrom.getMonth() + i);
    const key = toLocalYm(d);
    const row = monthlyMap.get(key) || { revenue: 0, orders: 0 };
    monthlyLabels.push(key);
    monthlyRevenue.push(row.revenue);
    monthlyOrders.push(row.orders);
  }

  return {
    statusFilter: safeStatus,
    daily: {
      days: safeDays,
      labels: dailyLabels,
      revenue: dailyRevenue,
      orders: dailyOrders,
      totalRevenue: dailyRevenue.reduce((s, n) => s + (parseFloat(n) || 0), 0)
    },
    monthly: {
      months: safeMonths,
      labels: monthlyLabels,
      revenue: monthlyRevenue,
      orders: monthlyOrders,
      totalRevenue: monthlyRevenue.reduce((s, n) => s + (parseFloat(n) || 0), 0)
    }
  };
}

function loadChatbotConfig() {
  try {
    const raw = fs.readFileSync(chatbotConfigPath, 'utf8');
    const cfg = JSON.parse(raw);
    const faqItems = Array.isArray(cfg.faqItems) ? cfg.faqItems : [];
    return {
      scope: {
        allowOffTopic: !!(cfg.scope && cfg.scope.allowOffTopic),
        allowExpertAdvice: !!(cfg.scope && cfg.scope.allowExpertAdvice),
        commerceMode: (cfg.scope && typeof cfg.scope.commerceMode === 'string') ? cfg.scope.commerceMode : 'add_to_cart',
        aiMode: (cfg.scope && typeof cfg.scope.aiMode === 'string') ? cfg.scope.aiMode : 'on_topic_only'
      },
      policies: {
        shippingText: (cfg.policies && cfg.policies.shippingText) ? String(cfg.policies.shippingText) : '',
        paymentText: (cfg.policies && cfg.policies.paymentText) ? String(cfg.policies.paymentText) : '',
        returnText: (cfg.policies && cfg.policies.returnText) ? String(cfg.policies.returnText) : '',
        privacyText: (cfg.policies && cfg.policies.privacyText) ? String(cfg.policies.privacyText) : ''
      },
      introText: cfg.introText || 'Chào bạn! Mình là chatbot của 0.1 Coffee. Mình có thể giúp bạn xem menu, gợi ý món, và hỗ trợ đặt món nhanh.',
      addressText: cfg.addressText || 'Bạn ghé quán tại: (cập nhật địa chỉ tại Admin → Chatbot).',
      phoneText: cfg.phoneText || 'SĐT liên hệ: (cập nhật số điện thoại tại Admin → Chatbot).',
      wifiText: cfg.wifiText || 'Quán có WiFi miễn phí. Bạn có thể hỏi nhân viên để lấy mật khẩu WiFi.',
      seatingText: cfg.seatingText || 'Quán có chỗ ngồi trong nhà và khu vực phù hợp làm việc/học tập tuỳ thời điểm.',
      hoursText: cfg.hoursText || 'Quán mở cửa mỗi ngày 07:00–22:00 (có thể thay đổi theo ngày lễ).',
      promoText: cfg.promoText || 'Bạn có thể theo dõi ưu đãi tại mục Tin tức.',
      enableUpsell: cfg.enableUpsell !== false,
      enableSuggestions: cfg.enableSuggestions !== false,
      faqItems
    };
  } catch (e) {
    return {
      scope: {
        allowOffTopic: false,
        allowExpertAdvice: false,
        commerceMode: 'add_to_cart',
        aiMode: 'on_topic_only'
      },
      policies: {
        shippingText: '',
        paymentText: '',
        returnText: '',
        privacyText: ''
      },
      introText: 'Chào bạn! Mình là chatbot của 0.1 Coffee. Mình có thể giúp bạn xem menu, gợi ý món, và hỗ trợ đặt món nhanh.',
      addressText: 'Bạn ghé quán tại: (cập nhật địa chỉ tại Admin → Chatbot).',
      phoneText: 'SĐT liên hệ: (cập nhật số điện thoại tại Admin → Chatbot).',
      wifiText: 'Quán có WiFi miễn phí. Bạn có thể hỏi nhân viên để lấy mật khẩu WiFi.',
      seatingText: 'Quán có chỗ ngồi trong nhà và khu vực phù hợp làm việc/học tập tuỳ thời điểm.',
      hoursText: 'Quán mở cửa mỗi ngày 07:00–22:00 (có thể thay đổi theo ngày lễ).',
      promoText: 'Bạn có thể theo dõi ưu đãi tại mục Tin tức.',
      enableUpsell: true,
      enableSuggestions: true,
      faqItems: []
    };
  }
}

function sanitizeFaqItems(items) {
  const out = [];
  const list = Array.isArray(items) ? items : [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const question = String(it.question || '').trim();
    const answer = String(it.answer || '').trim();
    if (!question || !answer) continue;
    const keywords = Array.isArray(it.keywords)
      ? it.keywords.map(s => String(s || '').trim()).filter(Boolean).slice(0, 30)
      : [];
    const actions = Array.isArray(it.actions) ? it.actions.slice(0, 8) : [];
    out.push({ question: question.slice(0, 160), keywords, answer: answer.slice(0, 1200), actions });
  }
  return out.slice(0, 60);
}

function saveChatbotConfig(cfg) {
  const faqItems = sanitizeFaqItems(cfg.faqItems);
  const cm = String((cfg.scope && cfg.scope.commerceMode) || cfg.commerceMode || 'add_to_cart');
  const commerceMode = ['suggest_only', 'add_to_cart', 'create_order'].includes(cm) ? cm : 'add_to_cart';
  const am = String((cfg.scope && cfg.scope.aiMode) || cfg.aiMode || 'on_topic_only');
  const aiMode = ['off', 'on_topic_only', 'on_topic_and_offtopic'].includes(am) ? am : 'on_topic_only';
  const safe = {
    scope: {
      allowOffTopic: !!(cfg.scope ? cfg.scope.allowOffTopic : cfg.allowOffTopic),
      allowExpertAdvice: !!(cfg.scope ? cfg.scope.allowExpertAdvice : cfg.allowExpertAdvice),
      commerceMode,
      aiMode
    },
    policies: {
      shippingText: String((cfg.policies && cfg.policies.shippingText) || cfg.shippingText || '').trim().slice(0, 800),
      paymentText: String((cfg.policies && cfg.policies.paymentText) || cfg.paymentText || '').trim().slice(0, 800),
      returnText: String((cfg.policies && cfg.policies.returnText) || cfg.returnText || '').trim().slice(0, 1000),
      privacyText: String((cfg.policies && cfg.policies.privacyText) || cfg.privacyText || '').trim().slice(0, 1200)
    },
    introText: String(cfg.introText || '').trim() || 'Chào bạn! Mình là chatbot của 0.1 Coffee. Mình có thể giúp bạn xem menu, gợi ý món, và hỗ trợ đặt món nhanh.',
    addressText: String(cfg.addressText || '').trim() || 'Bạn ghé quán tại: (cập nhật địa chỉ tại Admin → Chatbot).',
    phoneText: String(cfg.phoneText || '').trim() || 'SĐT liên hệ: (cập nhật số điện thoại tại Admin → Chatbot).',
    wifiText: String(cfg.wifiText || '').trim() || 'Quán có WiFi miễn phí. Bạn có thể hỏi nhân viên để lấy mật khẩu WiFi.',
    seatingText: String(cfg.seatingText || '').trim() || 'Quán có chỗ ngồi trong nhà và khu vực phù hợp làm việc/học tập tuỳ thời điểm.',
    hoursText: String(cfg.hoursText || '').trim() || 'Quán mở cửa mỗi ngày 07:00–22:00 (có thể thay đổi theo ngày lễ).',
    promoText: String(cfg.promoText || '').trim() || 'Bạn có thể theo dõi ưu đãi tại mục Tin tức.',
    enableUpsell: !!cfg.enableUpsell,
    enableSuggestions: !!cfg.enableSuggestions,
    faqItems
  };
  fs.mkdirSync(path.dirname(chatbotConfigPath), { recursive: true });
  fs.writeFileSync(chatbotConfigPath, JSON.stringify(safe, null, 2), 'utf8');
  return safe;
}

router.use(ensureAuthenticated, ensureAdmin);

router.get('/account', async (req, res) => {
  return res.render('admin_account');
});

router.get('/chatbot', async (req, res) => {
  const config = loadChatbotConfig();
  return res.render('admin_chatbot', { config, saved: req.query.saved === '1', error: null });
});

router.post(
  '/chatbot',
  [
    body('introText').optional().isString().isLength({ max: 600 }).withMessage('Nội dung giới thiệu không hợp lệ.'),
    body('addressText').optional().isString().isLength({ max: 400 }).withMessage('Địa chỉ không hợp lệ.'),
    body('phoneText').optional().isString().isLength({ max: 200 }).withMessage('Số điện thoại không hợp lệ.'),
    body('wifiText').optional().isString().isLength({ max: 400 }).withMessage('Nội dung WiFi không hợp lệ.'),
    body('seatingText').optional().isString().isLength({ max: 400 }).withMessage('Nội dung chỗ ngồi không hợp lệ.'),
    body('hoursText').isString().isLength({ min: 1, max: 500 }).withMessage('Giờ mở cửa không hợp lệ.'),
    body('promoText').isString().isLength({ min: 1, max: 800 }).withMessage('Nội dung khuyến mãi không hợp lệ.'),
    body('shippingText').optional().isString().isLength({ max: 800 }).withMessage('Chính sách giao hàng không hợp lệ.'),
    body('paymentText').optional().isString().isLength({ max: 800 }).withMessage('Chính sách thanh toán không hợp lệ.'),
    body('returnText').optional().isString().isLength({ max: 1000 }).withMessage('Chính sách đổi trả không hợp lệ.'),
    body('privacyText').optional().isString().isLength({ max: 1200 }).withMessage('Chính sách bảo mật không hợp lệ.'),
    body('commerceMode').optional().isString().isLength({ max: 40 }).withMessage('Chế độ bán hàng không hợp lệ.'),
    body('aiMode').optional().isString().isLength({ max: 40 }).withMessage('Chế độ AI không hợp lệ.'),
    body('faqJson').optional().isString().isLength({ max: 12000 }).withMessage('FAQ JSON quá dài hoặc không hợp lệ.'),
    body('enableUpsell').optional(),
    body('enableSuggestions').optional()
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      const config = {
        scope: {
          allowOffTopic: !!req.body.allowOffTopic,
          allowExpertAdvice: !!req.body.allowExpertAdvice,
          commerceMode: String(req.body.commerceMode || 'add_to_cart'),
          aiMode: String(req.body.aiMode || 'on_topic_only')
        },
        policies: {
          shippingText: String(req.body.shippingText || ''),
          paymentText: String(req.body.paymentText || ''),
          returnText: String(req.body.returnText || ''),
          privacyText: String(req.body.privacyText || '')
        },
        introText: String(req.body.introText || ''),
        addressText: String(req.body.addressText || ''),
        phoneText: String(req.body.phoneText || ''),
        wifiText: String(req.body.wifiText || ''),
        seatingText: String(req.body.seatingText || ''),
        hoursText: String(req.body.hoursText || ''),
        promoText: String(req.body.promoText || ''),
        enableUpsell: !!req.body.enableUpsell,
        enableSuggestions: !!req.body.enableSuggestions,
        faqItems: []
      };
      return res.status(400).render('admin_chatbot', { config, saved: false, error: errors.array()[0].msg });
    }

    // Parse FAQ JSON (optional)
    let faqItems = [];
    const faqRaw = String(req.body.faqJson || '').trim();
    if (faqRaw) {
      try {
        const parsed = JSON.parse(faqRaw);
        faqItems = sanitizeFaqItems(parsed);
      } catch (e) {
        const config = {
          scope: {
            allowOffTopic: !!req.body.allowOffTopic,
            allowExpertAdvice: !!req.body.allowExpertAdvice,
            commerceMode: String(req.body.commerceMode || 'add_to_cart'),
            aiMode: String(req.body.aiMode || 'on_topic_only')
          },
          policies: {
            shippingText: String(req.body.shippingText || ''),
            paymentText: String(req.body.paymentText || ''),
            returnText: String(req.body.returnText || ''),
            privacyText: String(req.body.privacyText || ''),
          },
          introText: String(req.body.introText || ''),
          addressText: String(req.body.addressText || ''),
          phoneText: String(req.body.phoneText || ''),
          wifiText: String(req.body.wifiText || ''),
          seatingText: String(req.body.seatingText || ''),
          hoursText: String(req.body.hoursText || ''),
          promoText: String(req.body.promoText || ''),
          enableUpsell: !!req.body.enableUpsell,
          enableSuggestions: !!req.body.enableSuggestions,
          faqItems: []
        };
        return res.status(400).render('admin_chatbot', { config, saved: false, error: 'FAQ JSON không hợp lệ (không parse được).' });
      }
    } else {
      // keep existing if admin doesn't provide
      const existing = loadChatbotConfig();
      faqItems = Array.isArray(existing.faqItems) ? existing.faqItems : [];
    }

    const config = saveChatbotConfig({
      scope: {
        allowOffTopic: !!req.body.allowOffTopic,
        allowExpertAdvice: !!req.body.allowExpertAdvice,
        commerceMode: req.body.commerceMode,
        aiMode: req.body.aiMode
      },
      policies: {
        shippingText: req.body.shippingText,
        paymentText: req.body.paymentText,
        returnText: req.body.returnText,
        privacyText: req.body.privacyText
      },
      introText: req.body.introText,
      addressText: req.body.addressText,
      phoneText: req.body.phoneText,
      wifiText: req.body.wifiText,
      seatingText: req.body.seatingText,
      hoursText: req.body.hoursText,
      promoText: req.body.promoText,
      enableUpsell: !!req.body.enableUpsell,
      enableSuggestions: !!req.body.enableSuggestions,
      faqItems
    });
    return res.redirect('/admin/chatbot?saved=1');
  }
);

router.get('/', async (req, res) => {
  try {
    const hideSmokeUsers = process.env.HIDE_SMOKE_USERS !== '0';
    const userCountWhere = { role: 'user' };
    if (hideSmokeUsers) {
      // Hide test users created by scripts/smoke-test.js
      userCountWhere.email = { [Op.notLike]: 'smoke%@example.local' };
    }
    const counts = {
      users: await models.User.count({ where: userCountWhere }),
      products: await models.Product.count(),
      orders: await models.Order.count(),
      news: await models.News.count()
    };

    // extra dashboard stats
    let totalRevenue = 0;
    try {
      const sum = await models.Order.sum('totalAmount');
      totalRevenue = parseFloat(sum || 0);
    } catch (e) {
      totalRevenue = 0;
    }

    let pendingOrders = 0;
    let recentOrders = [];
    try {
      pendingOrders = await models.Order.count({ where: { status: 'pending' } });
      recentOrders = await models.Order.findAll({
        include: [{ model: models.User }],
        order: [['createdAt', 'DESC']],
        limit: 5
      });
    } catch (e) {
      pendingOrders = 0;
      recentOrders = [];
    }

    // top products by ordered quantity (fallback to salesCount)
    let topProducts = [];
    try {
      const MIN_PURCHASES_FOR_POPULAR = 50;
      const rows = await models.OrderItem.findAll({
        attributes: [
          'productId',
          [sequelize.fn('SUM', sequelize.col('quantity')), 'totalQty']
        ],
        include: [{ model: models.Product }],
        group: ['productId', 'Product.id'],
        having: sequelize.where(sequelize.fn('SUM', sequelize.col('quantity')), { [Op.gt]: MIN_PURCHASES_FOR_POPULAR }),
        order: [[sequelize.literal('totalQty'), 'DESC']],
        limit: 5
      });
      topProducts = rows
        .map(r => ({
          name: r.Product ? r.Product.name : ('#' + r.productId),
          totalQty: parseInt(r.get('totalQty'), 10) || 0
        }))
        .filter(x => x.totalQty > 0);

      if (!topProducts.length) {
        const orderItemsCount = await models.OrderItem.count().catch(() => 0);
        if (orderItemsCount === 0) {
          const fallback = await models.Product.findAll({ order: [['salesCount', 'DESC'], ['id', 'ASC']], limit: 5 });
          topProducts = fallback.map(p => ({ name: p.name, totalQty: p.salesCount || 0 }));
        }
      }
    } catch (e) {
      try {
        const orderItemsCount = await models.OrderItem.count().catch(() => 0);
        if (orderItemsCount === 0) {
          const fallback = await models.Product.findAll({ order: [['salesCount', 'DESC'], ['id', 'ASC']], limit: 5 });
          topProducts = fallback.map(p => ({ name: p.name, totalQty: p.salesCount || 0 }));
        } else {
          topProducts = [];
        }
      } catch (e2) {
        topProducts = [];
      }
    }

    const charts = await getRevenueSeries({
      days: req.query.days || 14,
      months: req.query.months || 12,
      statusFilter: req.query.status || 'completed'
    });

    return res.render('admin', {
      counts,
      stats: { totalRevenue, pendingOrders },
      recentOrders,
      topProducts,
      charts
    });
  } catch (err) {
    console.error('Admin dashboard error:', err);
    return res.render('admin', {
      counts: { users: 0, products: 0, orders: 0, news: 0 },
      stats: { totalRevenue: 0, pendingOrders: 0 },
      recentOrders: [],
      topProducts: [],
      charts: {
        statusFilter: 'completed',
        daily: { days: 14, labels: [], revenue: [], orders: [], totalRevenue: 0 },
        monthly: { months: 12, labels: [], revenue: [], orders: [], totalRevenue: 0 }
      }
    });
  }
});

// --- Unified Menu Management (Categories + Products) ---
router.get('/menu', async (req, res) => {
  const { categoryId, q } = req.query;
  const categories = await models.Category.findAll({ order: [['id', 'ASC']] });

  const where = {};
  if (categoryId) where.categoryId = categoryId;
  if (q && String(q).trim()) {
    const term = '%' + String(q).trim() + '%';
    where[Op.or] = [{ name: { [Op.like]: term } }, { slug: { [Op.like]: term } }];
  }

  const products = await models.Product.findAll({
    where,
    include: [{ model: models.Category }],
    order: [['id', 'DESC']]
  });

  res.render('admin_menu', {
    categories,
    products,
    activeCategoryId: categoryId ? String(categoryId) : '',
    q: q ? String(q) : ''
  });
});

// --- Products CRUD ---
router.get('/products', async (req, res) => {
  // list page is now merged into /admin/menu
  res.redirect('/admin/menu');
});

router.get('/products/new', async (req, res) => {
  const categories = await models.Category.findAll();
  res.render('admin_product_form', { product: null, categories });
});

router.post('/products/new', upload.single('imageFile'), [
  body('name').trim().notEmpty().withMessage('Tên sản phẩm bắt buộc'),
  body('price').optional().isNumeric().withMessage('Giá phải là số')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const categories = await models.Category.findAll();
    return res.status(400).render('admin_product_form', { product: req.body, categories, errors: errors.array() });
  }
  try {
    const { name, slug, description, price, imageUrl, categoryId, isFeatured, availableSizes, availableToppings } = req.body;
    const inferred = productImageResolver.resolve({ slug, name });
    const imageFromUpload = req.file
      ? ('/uploads/' + req.file.filename)
      : (normalizeMissingImage(imageUrl) || inferred || null);
    const product = await models.Product.create({
      name, slug, description, price: parseFloat(price) || 0, imageUrl: imageFromUpload, isFeatured: isFeatured === 'on',
      availableSizes: availableSizes ? JSON.stringify(Array.isArray(availableSizes) ? availableSizes : availableSizes.split(',').map(s=>s.trim()).filter(Boolean)) : null,
      availableToppings: availableToppings ? JSON.stringify(Array.isArray(availableToppings) ? availableToppings : availableToppings.split(',').map(s=>s.trim()).filter(Boolean)) : null
    });
    if (categoryId) {
      const cat = await models.Category.findByPk(categoryId);
      if (cat) await product.setCategory(cat);
    }
    res.redirect('/admin/products');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error creating product');
  }
});

router.get('/products/:id/edit', async (req, res) => {
  const product = await models.Product.findByPk(req.params.id, { include: [models.Category] });
  const categories = await models.Category.findAll();
  if (!product) return res.status(404).send('Not found');
  res.render('admin_product_form', { product, categories });
});

router.post('/products/:id/edit', upload.single('imageFile'), [
  body('name').trim().notEmpty().withMessage('Tên sản phẩm bắt buộc'),
  body('price').optional().isNumeric().withMessage('Giá phải là số')
], async (req, res) => {
  const errors = validationResult(req);
  const product = await models.Product.findByPk(req.params.id);
  const categories = await models.Category.findAll();
  if (!product) return res.status(404).send('Not found');
  if (!errors.isEmpty()) {
    return res.status(400).render('admin_product_form', { product: Object.assign({}, product.get(), req.body), categories, errors: errors.array() });
  }
  try {
    const { name, slug, description, price, imageUrl, categoryId, isFeatured, availableSizes, availableToppings } = req.body;
    const wantsRemove = String(req.body.removeImage || '').toLowerCase() === 'on' || String(req.body.removeImage || '') === '1';
    const inferred = productImageResolver.resolve({ slug, name });
    const imageFromUpload = wantsRemove
      ? null
      : (req.file
        ? ('/uploads/' + req.file.filename)
        : (normalizeMissingImage(imageUrl) || normalizeMissingImage(product.imageUrl) || inferred || null));
    await product.update({
      name,
      slug,
      description,
      price: parseFloat(price) || 0,
      imageUrl: imageFromUpload,
      isFeatured: isFeatured === 'on',
      availableSizes: availableSizes ? JSON.stringify(Array.isArray(availableSizes) ? availableSizes : availableSizes.split(',').map(s => s.trim()).filter(Boolean)) : null,
      availableToppings: availableToppings ? JSON.stringify(Array.isArray(availableToppings) ? availableToppings : availableToppings.split(',').map(s => s.trim()).filter(Boolean)) : null
    });
    if (categoryId) {
      const cat = await models.Category.findByPk(categoryId);
      if (cat) await product.setCategory(cat);
    }
    res.redirect('/admin/products');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error updating product');
  }
});

router.post('/products/:id/delete', async (req, res) => {
  try {
    const product = await models.Product.findByPk(req.params.id);
    if (!product) return res.status(404).send('Not found');
    await product.destroy();
    res.redirect('/admin/products');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error deleting product');
  }
});

// --- Categories CRUD ---
router.get('/categories', async (req, res) => {
  // list page is now merged into /admin/menu
  res.redirect('/admin/menu');
});

router.get('/categories/new', (req, res) => {
  res.render('admin_category_form', { category: null });
});

router.post('/categories/new', [
  body('name').trim().notEmpty().withMessage('Tên danh mục bắt buộc'),
  body('slug').trim().optional()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).render('admin_category_form', { category: req.body, errors: errors.array() });
  }
  try {
    const { name, slug } = req.body;
    await models.Category.create({ name, slug });
    res.redirect('/admin/categories');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error creating category');
  }
});

router.get('/categories/:id/edit', async (req, res) => {
  const category = await models.Category.findByPk(req.params.id);
  if (!category) return res.status(404).send('Not found');
  res.render('admin_category_form', { category });
});

router.post('/categories/:id/edit', [
  body('name').trim().notEmpty().withMessage('Tên danh mục bắt buộc'),
  body('slug').trim().optional()
], async (req, res) => {
  const errors = validationResult(req);
  const category = await models.Category.findByPk(req.params.id);
  if (!category) return res.status(404).send('Not found');
  if (!errors.isEmpty()) {
    return res.status(400).render('admin_category_form', { category: Object.assign({}, category.get(), req.body), errors: errors.array() });
  }
  try {
    const { name, slug } = req.body;
    await category.update({ name, slug });
    res.redirect('/admin/categories');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error updating category');
  }
});

router.post('/categories/:id/delete', async (req, res) => {
  try {
    const category = await models.Category.findByPk(req.params.id);
    if (!category) return res.status(404).send('Not found');
    await category.destroy();
    res.redirect('/admin/categories');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error deleting category');
  }
});

// --- News CRUD ---
router.get('/news', async (req, res) => {
  const news = await models.News.findAll();
  res.render('admin_news', { news });
});

router.get('/news/new', (req, res) => {
  res.render('admin_news_form', { item: null });
});

router.post('/news/new', [
  body('title').trim().notEmpty().withMessage('Tiêu đề bắt buộc'),
  body('type').isIn(['news', 'announcement']).withMessage('Loại không hợp lệ').optional()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).render('admin_news_form', { item: req.body, errors: errors.array() });
  try {
    const { title, slug, content, imageUrl, type } = req.body;
    await models.News.create({ title, slug, content, imageUrl, type, publishedAt: new Date() });
    res.redirect('/admin/news');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error creating news');
  }
});

router.get('/news/:id/edit', async (req, res) => {
  const item = await models.News.findByPk(req.params.id);
  if (!item) return res.status(404).send('Not found');
  res.render('admin_news_form', { item });
});

router.post('/news/:id/edit', [
  body('title').trim().notEmpty().withMessage('Tiêu đề bắt buộc'),
  body('type').isIn(['news', 'announcement']).withMessage('Loại không hợp lệ').optional()
], async (req, res) => {
  const errors = validationResult(req);
  const item = await models.News.findByPk(req.params.id);
  if (!item) return res.status(404).send('Not found');
  if (!errors.isEmpty()) return res.status(400).render('admin_news_form', { item: Object.assign({}, item.get(), req.body), errors: errors.array() });
  try {
    const { title, slug, content, imageUrl, type } = req.body;
    await item.update({ title, slug, content, imageUrl, type });
    res.redirect('/admin/news');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error updating news');
  }
});

router.post('/news/:id/delete', async (req, res) => {
  try {
    const item = await models.News.findByPk(req.params.id);
    if (!item) return res.status(404).send('Not found');
    await item.destroy();
    res.redirect('/admin/news');
  } catch (err) {
    console.error(err);
    res.status(500).send('Error deleting news');
  }
});

// --- Orders management ---
router.get('/orders', async (req, res) => {
  const orders = await models.Order.findAll({ include: [{ model: models.OrderItem, include: [models.Product] }, { model: models.User }], order: [['createdAt','DESC']] });
  res.render('admin_orders', { orders });
});

router.get('/orders/:id', async (req, res) => {
  const order = await models.Order.findByPk(req.params.id, { include: [{ model: models.OrderItem, include: [models.Product] }, { model: models.User }] });
  if (!order) return res.status(404).send('Not found');
  res.render('admin_order_detail', { order });
});

router.post('/orders/:id/update', async (req, res) => {
  const { status } = req.body;
  const order = await models.Order.findByPk(req.params.id);
  if (!order) return res.status(404).send('Not found');
  await order.update({ status });
  res.redirect('/admin/orders');
});

// --- Users management ---
router.get('/users', async (req, res) => {
  const includeTest = String(req.query.includeTest || '') === '1';
  const where = { role: 'user' };
  const hideSmokeUsers = process.env.HIDE_SMOKE_USERS !== '0';
  if (!includeTest && hideSmokeUsers) {
    where.email = { [Op.notLike]: 'smoke%@example.local' };
  }
  const users = await models.User.findAll({ where, order: [['createdAt', 'DESC']] });
  res.render('admin_users', { users });
});

router.get('/users/:id', async (req, res) => {
  const user = await models.User.findByPk(req.params.id);
  if (!user) return res.status(404).send('Not found');
  res.render('admin_user_detail', { user });
});

router.post('/users/:id/delete', async (req, res) => {
  const user = await models.User.findByPk(req.params.id);
  if (!user) return res.status(404).send('Not found');
  await user.destroy();
  res.redirect('/admin/users');
});

// update role (admin can promote/demote)
router.post('/users/:id/role', async (req, res) => {
  const { role } = req.body;
  const user = await models.User.findByPk(req.params.id);
  if (!user) return res.status(404).send('Not found');
  if (!['user','admin'].includes(role)) return res.status(400).send('Invalid role');
  await user.update({ role });
  res.redirect('/admin/users/' + req.params.id);
});

module.exports = router;

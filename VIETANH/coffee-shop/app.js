// Load environment variables
require('dotenv').config();

const path = require('path');
const fs = require('fs');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const session = require('express-session');
const SequelizeStore = require('connect-session-sequelize')(session.Store);
const bodyParser = require('body-parser');
const bcrypt = require('bcrypt');

const { sequelize, models } = require('./models');
const expressLayouts = require('express-ejs-layouts');
const { createResolver } = require('./services/productImageResolver');

const app = express();
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');
app.use(expressLayouts);
app.set('layout', 'layout');

// static assets caching (safe in dev, more aggressive in production)
const staticMaxAgeMs = process.env.NODE_ENV === 'production' ? 1000 * 60 * 60 * 24 : 0;
app.use(express.static(path.join(__dirname, 'public'), { maxAge: staticMaxAgeMs }));
// vendor assets (keep minimal; used for admin charts)
app.use('/vendor/chartjs', express.static(path.join(__dirname, 'node_modules', 'chart.js', 'dist')));
app.use(express.json({ limit: '32kb' }));
app.use(bodyParser.urlencoded({ extended: false }));

// security
// Note: CSP is enabled by Helmet; we allow our CDN scripts and map embeds used in the footer.
const cspDefaults = helmet.contentSecurityPolicy.getDefaultDirectives();
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      ...cspDefaults,
      // Allow our external JS bundles (Bootstrap, Lenis)
      'script-src': ["'self'", 'https://cdn.jsdelivr.net'],
      // Allow embedding a small map iframe (Google Maps / OpenStreetMap)
      'frame-src': ["'self'", 'https://www.google.com', 'https://www.openstreetmap.org'],
      // Some map providers load images over https
      'img-src': ["'self'", 'data:', 'https:']
    }
  }
}));
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 200 });
app.use(apiLimiter);

// provide categories to all views
const categoriesCache = { ts: 0, data: [] };
const CATEGORIES_CACHE_TTL_MS = process.env.CATEGORIES_CACHE_TTL_MS
  ? parseInt(process.env.CATEGORIES_CACHE_TTL_MS, 10)
  : 30_000;

app.use(async (req, res, next) => {
  try {
    const now = Date.now();
    if (categoriesCache.data.length && (now - categoriesCache.ts) < CATEGORIES_CACHE_TTL_MS) {
      res.locals.categories = categoriesCache.data;
      return next();
    }
    const { models } = require('./models');
    const cats = await models.Category.findAll({ order: [['id','ASC']] });
    categoriesCache.ts = now;
    categoriesCache.data = cats;
    res.locals.categories = cats;
    return next();
  } catch (err) {
    res.locals.categories = categoriesCache.data || [];
    return next();
  }
});

const sessionStore = new SequelizeStore({ db: sequelize });
app.use(session({
  secret: 'replace-with-secure-secret',
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 }
}));
sessionStore.sync();

// make user available in views
app.use(async (req, res, next) => {
  try {
    if (req.session && req.session.user && req.session.user.id) {
      // Refresh from DB so role/name/email never goes stale in the session
      const dbUser = await models.User.findByPk(req.session.user.id);
      if (dbUser) {
        req.session.user = {
          id: dbUser.id,
          name: dbUser.name,
          email: dbUser.email,
          role: dbUser.role
        };
        res.locals.currentUser = req.session.user;
        return next();
      }
      // user removed from DB
      req.session.user = null;
    }
  } catch (e) {
    // fall back to whatever is in session
  }
  res.locals.currentUser = (req.session && req.session.user) ? req.session.user : null;
  next();
});

// make cart count available in views
app.use((req, res, next) => {
  try {
    const cartVariants = (req.session && req.session.cartVariants) ? req.session.cartVariants : null;
    const legacyCart = (req.session && req.session.cart) ? req.session.cart : null;
    const src = cartVariants || legacyCart || {};
    const count = Object.values(src).reduce((s, q) => s + (parseInt(q, 10) || 0), 0);
    res.locals.cartCount = count;
  } catch (e) {
    res.locals.cartCount = 0;
  }
  next();
});

// one-time flash message (stored in session)
app.use((req, res, next) => {
  try {
    res.locals.flash = (req.session && req.session.flash) ? req.session.flash : null;
    if (req.session) delete req.session.flash;
  } catch (e) {
    res.locals.flash = null;
  }
  next();
});

function loadChatbotConfigSafe() {
  try {
    const cfgPath = path.join(__dirname, 'config', 'chatbot.json');
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== 'object') return {};
    return cfg;
  } catch (e) {
    return {};
  }
}

// make chatbot config available in views (used by the widget greeting)
app.use((req, res, next) => {
  res.locals.chatbotConfig = loadChatbotConfigSafe();
  next();
});

// Routes
app.use('/', require('./routes/index'));
app.use('/auth', require('./routes/auth'));
app.use('/products', require('./routes/products'));
app.use('/catalog', require('./routes/catalog'));
app.use('/account', require('./routes/account'));
app.use('/sitemap', require('./routes/sitemap'));
app.use('/news', require('./routes/news'));
app.use('/contact', require('./routes/contact'));
app.use('/admin', require('./routes/admin'));
app.use('/cart', require('./routes/cart'));
app.use('/chat', require('./routes/chat'));

// 404 handler
app.use((req, res, next) => {
  res.status(404);
  if (req.accepts('html')) return res.render('error', { status: 404, message: 'Không tìm thấy trang' });
  if (req.accepts('json')) return res.json({ error: 'Not found' });
  res.type('txt').send('Not found');
});

// global error handler
app.use((err, req, res, next) => {
  console.error(err.stack || err);
  const status = err.status || 500;
  res.status(status);
  if (req.accepts('html')) return res.render('error', { status, message: err.message || 'Lỗi server nội bộ' });
  if (req.accepts('json')) return res.json({ error: err.message || 'Internal Server Error' });
  res.type('txt').send('Internal Server Error');
});

const DEFAULT_PORT = parseInt(process.env.PORT, 10) || 3001;

async function start() {
  // try alter to keep existing data while updating schema; fallback to plain sync if sqlite foreign key constraints block ALTER
  try {
    // Temporarily disable foreign key checks in SQLite to reduce ALTER errors
    try { await sequelize.query('PRAGMA foreign_keys = OFF'); } catch (e) { /* ignore */ }
    const useAlter = process.env.DB_ALTER !== '0' && process.env.DB_ALTER !== 'false';
    await sequelize.sync(useAlter ? { alter: true } : undefined);
  } catch (err) {
    console.warn('sequelize.sync({alter:true}) failed, falling back to sequelize.sync():', err.message || err);
    try {
      await sequelize.sync();
    } catch (e) {
      console.error('sequelize.sync() also failed:', e);
    }
  } finally {
    try { await sequelize.query('PRAGMA foreign_keys = ON'); } catch (e) { /* ignore */ }
  }
  await seedIfNeeded();

  // try binding to PORTs from DEFAULT_PORT..DEFAULT_PORT+9
  let bound = false;
  for (let p = DEFAULT_PORT; p < DEFAULT_PORT + 10; p++) {
    try {
      await new Promise((resolve, reject) => {
        const server = app.listen(p, () => {
          console.log(`Server running on http://localhost:${p}`);
          bound = true;
          resolve();
        });
        server.on('error', (err) => reject(err));
      });
      if (bound) break;
    } catch (err) {
      console.warn(`Port ${p} unavailable: ${err.message || err}`);
      continue;
    }
  }
  if (!bound) console.error(`Unable to bind to any port in range ${DEFAULT_PORT}-${DEFAULT_PORT+9}`);
}

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

async function seedIfNeeded() {
  const { User, Category, Product } = models;
  const productImageResolver = createResolver({ publicDir: path.join(__dirname, 'public') });
  const admin = await User.findOne({ where: { email: 'admin@coffee.local' } });
  if (!admin) {
    const hash = await bcrypt.hash('admin123', 10);
    await User.create({ name: 'Admin', email: 'admin@coffee.local', passwordHash: hash, role: 'admin' });
  }
  // ensure canonical categories exist (upsert)
  const desiredCategories = [
    { name: 'All', slug: 'all' },
    { name: 'Cà phê', slug: 'ca-phe' },
    { name: 'Trà sữa', slug: 'tra-sua' },
    { name: 'Đồ uống nóng', slug: 'do-uong-nong' },
    { name: 'Trà', slug: 'tra' },
    { name: 'Matcha', slug: 'matcha' },
    { name: 'Healthy', slug: 'healthy' },
    { name: 'Sữa chua lắc', slug: 'sua-chua' },
    { name: 'Sốt mộc nguyên vị', slug: 'sot-moc' },
    { name: 'Topping', slug: 'topping' },
    { name: 'Đồ nướng', slug: 'do-nuong' },
    // giữ slug cũ để không phá UI/routes; đổi label theo menu ảnh
    { name: 'Đồ chiên', slug: 'do-an-vat' }
  ];
  for (const c of desiredCategories) {
    const [row] = await Category.findOrCreate({ where: { slug: c.slug }, defaults: { name: c.name } });
    if (row.name !== c.name) await row.update({ name: c.name });
  }

  // Seed/Sync menu products to match the provided menu image.
  // Default behavior is to upsert by slug (update existing, create missing).
  // Set SEED_MENU=0 to disable menu syncing on startup.
  if (process.env.SEED_MENU !== '0') {
    const sampleProducts = [
      // Cà phê
      { name: 'Cà phê đen', slug: 'ca-phe-den', description: 'Cà phê đen nguyên chất', price: 25000, categorySlug: 'ca-phe', isFeatured: true },
      { name: 'Cà phê nâu', slug: 'ca-phe-nau', description: 'Cà phê nâu', price: 25000, categorySlug: 'ca-phe' },
      { name: 'Bạc xỉu', slug: 'bac-xiu', description: 'Bạc xỉu thơm béo', price: 30000, categorySlug: 'ca-phe' },
      { name: 'Cà phê muối', slug: 'ca-phe-muoi', description: 'Cà phê muối độc đáo', price: 30000, categorySlug: 'ca-phe' },
      { name: 'Caramel cà phê', slug: 'caramel-ca-phe', description: 'Cà phê vị caramel', price: 35000, categorySlug: 'ca-phe' },
      { name: 'Americano đá', slug: 'americano-da', description: 'Americano đá', price: 35000, categorySlug: 'ca-phe' },
      { name: 'Americano mo', slug: 'americano-mo', description: 'Americano mo', price: 35000, categorySlug: 'ca-phe' },
      { name: 'Americano chanh vàng', slug: 'americano-chanh-vang', description: 'Americano chanh', price: 35000, categorySlug: 'ca-phe' },
      { name: 'Cà phê sương sáo', slug: 'ca-phe-suong-sao', description: 'Cà phê với sương sáo', price: 35000, categorySlug: 'ca-phe' },

      // Trà sữa (M/L)
      { name: 'Hồng trà (M)', slug: 'hong-tra-m', description: '', price: 30000, categorySlug: 'tra-sua' },
      { name: 'Hồng trà (L)', slug: 'hong-tra-l', description: '', price: 40000, categorySlug: 'tra-sua' },
      { name: 'Thái xanh (M)', slug: 'thai-xanh-m', description: '', price: 25000, categorySlug: 'tra-sua' },
      { name: 'Thái xanh (L)', slug: 'thai-xanh-l', description: '', price: 35000, categorySlug: 'tra-sua' },
      { name: 'Ô long (M)', slug: 'o-long-m', description: '', price: 30000, categorySlug: 'tra-sua' },
      { name: 'Ô long (L)', slug: 'o-long-l', description: '', price: 40000, categorySlug: 'tra-sua' },
      { name: 'Ô long sữa (M)', slug: 'o-long-sua-m', description: '', price: 30000, categorySlug: 'tra-sua' },
      { name: 'Ô long sữa (L)', slug: 'o-long-sua-l', description: '', price: 40000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa gạo rang (M)', slug: 'tra-sua-gao-rang-m', description: '', price: 35000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa gạo rang (L)', slug: 'tra-sua-gao-rang-l', description: '', price: 45000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa gạo non (M)', slug: 'tra-sua-gao-non-m', description: '', price: 35000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa gạo non (L)', slug: 'tra-sua-gao-non-l', description: '', price: 45000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa hạt dẻ (M)', slug: 'tra-sua-hat-de-m', description: '', price: 35000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa hạt dẻ (L)', slug: 'tra-sua-hat-de-l', description: '', price: 45000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa Hokkaido (M)', slug: 'tra-sua-hokkaido-m', description: '', price: 35000, categorySlug: 'tra-sua' },
      { name: 'Trà sữa Hokkaido (L)', slug: 'tra-sua-hokkaido-l', description: '', price: 45000, categorySlug: 'tra-sua' },

      // Đồ uống nóng
      { name: 'Cacao kem trứng/cheese/muối', slug: 'cacao-kem-trung-cheese-muoi', description: '', price: 40000, categorySlug: 'do-uong-nong' },
      { name: 'Trà cam quế lòng nhãn', slug: 'tra-cam-que-long-nhan', description: '', price: 35000, categorySlug: 'do-uong-nong' },
      { name: 'Trà đào cam sả', slug: 'tra-dao-cam-sa', description: '', price: 35000, categorySlug: 'do-uong-nong' },
      { name: 'Thanh đào vải', slug: 'thanh-dao-vai', description: '', price: 35000, categorySlug: 'do-uong-nong' },
      { name: 'Cúc mật', slug: 'cuc-mat', description: '', price: 35000, categorySlug: 'do-uong-nong' },
      { name: 'Socola bạc hà kem muối', slug: 'socola-bac-ha-kem-muoi', description: '', price: 40000, categorySlug: 'do-uong-nong' },

      // Trà (M/L)
      { name: 'Trà xoài kem cheese (M)', slug: 'tra-xoai-cheese-m', description: '', price: 40000, categorySlug: 'tra' },
      { name: 'Trà xoài kem cheese (L)', slug: 'tra-xoai-cheese-l', description: '', price: 45000, categorySlug: 'tra' },
      { name: 'Trà nhài kem cheese (M)', slug: 'tra-nhai-cheese-m', description: '', price: 40000, categorySlug: 'tra' },
      { name: 'Trà nhài kem cheese (L)', slug: 'tra-nhai-cheese-l', description: '', price: 45000, categorySlug: 'tra' },
      { name: 'Trà đào thơm (M)', slug: 'tra-dao-m', description: '', price: 35000, categorySlug: 'tra' },
      { name: 'Trà đào thơm (L)', slug: 'tra-dao-l', description: '', price: 45000, categorySlug: 'tra' },
      { name: 'Trà mơ dứa (M)', slug: 'tra-mo-m', description: '', price: 15000, categorySlug: 'tra' },
      { name: 'Trà mơ dứa (L)', slug: 'tra-mo-l', description: '', price: 30000, categorySlug: 'tra' },
      { name: 'Trà quất (M)', slug: 'tra-quat-m', description: '', price: 15000, categorySlug: 'tra' },
      { name: 'Trà quất (L)', slug: 'tra-quat-l', description: '', price: 22000, categorySlug: 'tra' },
      { name: 'Trà tắc xí muội (M)', slug: 'tra-tac-m', description: '', price: 25000, categorySlug: 'tra' },
      { name: 'Trà tắc xí muội (L)', slug: 'tra-tac-l', description: '', price: 35000, categorySlug: 'tra' },
      { name: 'Trà chanh vàng (M)', slug: 'tra-chanh-vang-m', description: '', price: 20000, categorySlug: 'tra' },
      { name: 'Trà chanh vàng (L)', slug: 'tra-chanh-vang-l', description: '', price: 27000, categorySlug: 'tra' },
      { name: 'Sen sương sáo (M)', slug: 'sen-suong-sao-m', description: '', price: 35000, categorySlug: 'tra' },
      { name: 'Sen sương sáo (L)', slug: 'sen-suong-sao-l', description: '', price: 45000, categorySlug: 'tra' },
      { name: 'Trà nếp mây (M)', slug: 'tra-nep-may-m', description: '', price: 35000, categorySlug: 'tra' },
      { name: 'Trà nếp mây (L)', slug: 'tra-nep-may-l', description: '', price: 45000, categorySlug: 'tra' },
      { name: 'Trà dâu tằm (M)', slug: 'tra-dau-tam-m', description: '', price: 35000, categorySlug: 'tra' },
      { name: 'Trà dâu tằm (L)', slug: 'tra-dau-tam-l', description: '', price: 45000, categorySlug: 'tra' },
      { name: 'Thanh trà nha đam (M)', slug: 'thanh-tra-nha-dam-m', description: '', price: 40000, categorySlug: 'tra' },
      { name: 'Thanh trà nha đam (L)', slug: 'thanh-tra-nha-dam-l', description: '', price: 50000, categorySlug: 'tra' },
      { name: 'Sữa dừa hạt na (M)', slug: 'sua-dua-hat-na-m', description: '', price: 40000, categorySlug: 'tra' },
      { name: 'Sữa dừa hạt na (L)', slug: 'sua-dua-hat-na-l', description: '', price: 50000, categorySlug: 'tra' },

      // Matcha (M/L)
      { name: 'Matcha nước dừa (M)', slug: 'matcha-nuoc-dua-m', description: '', price: 40000, categorySlug: 'matcha' },
      { name: 'Matcha nước dừa (L)', slug: 'matcha-nuoc-dua-l', description: '', price: 50000, categorySlug: 'matcha' },
      { name: 'Matcha sữa chua (M)', slug: 'matcha-sua-chua-m', description: '', price: 45000, categorySlug: 'matcha' },
      { name: 'Matcha sữa chua (L)', slug: 'matcha-sua-chua-l', description: '', price: 55000, categorySlug: 'matcha' },
      { name: 'Matcha pistachio (M)', slug: 'matcha-pistachio-m', description: '', price: 45000, categorySlug: 'matcha' },
      { name: 'Matcha pistachio (L)', slug: 'matcha-pistachio-l', description: '', price: 55000, categorySlug: 'matcha' },
      { name: 'Matcha chai sữa (M)', slug: 'matcha-chai-sua-m', description: '', price: 45000, categorySlug: 'matcha' },
      { name: 'Matcha chai sữa (L)', slug: 'matcha-chai-sua-l', description: '', price: 55000, categorySlug: 'matcha' },
      { name: 'Matcha latte (M)', slug: 'matcha-latte-m', description: '', price: 40000, categorySlug: 'matcha' },
      { name: 'Matcha latte (L)', slug: 'matcha-latte-l', description: '', price: 50000, categorySlug: 'matcha' },
      { name: 'Matcha latte xoài (M)', slug: 'matcha-latte-xoai-m', description: '', price: 45000, categorySlug: 'matcha' },
      { name: 'Matcha latte xoài (L)', slug: 'matcha-latte-xoai-l', description: '', price: 55000, categorySlug: 'matcha' },
      { name: 'Matcha caramel (M)', slug: 'matcha-caramel-m', description: '', price: 45000, categorySlug: 'matcha' },
      { name: 'Matcha caramel (L)', slug: 'matcha-caramel-l', description: '', price: 55000, categorySlug: 'matcha' },
      { name: 'Matcha đông cô (M)', slug: 'matcha-dong-co-m', description: '', price: 50000, categorySlug: 'matcha' },
      { name: 'Matcha đông cô (L)', slug: 'matcha-dong-co-l', description: '', price: 60000, categorySlug: 'matcha' },

      // Healthy
      { name: 'Dưa sen lá nếp', slug: 'dua-sen-la-nep', description: '', price: 40000, categorySlug: 'healthy' },
      { name: 'Dứa tái Sài Gòn', slug: 'dua-tai-sg', description: '', price: 40000, categorySlug: 'healthy' },
      { name: 'Trà bí đao', slug: 'tra-bi-dao', description: '', price: 20000, categorySlug: 'healthy' },

      // Sữa chua lắc (M/L)
      { name: 'Sữa chua me dứa (M)', slug: 'sua-chua-me-dua-m', description: '', price: 35000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua me dứa (L)', slug: 'sua-chua-me-dua-l', description: '', price: 45000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua xoài (M)', slug: 'sua-chua-xoai-m', description: '', price: 30000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua xoài (L)', slug: 'sua-chua-xoai-l', description: '', price: 40000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua việt quất (M)', slug: 'sua-chua-viet-quat-m', description: '', price: 30000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua việt quất (L)', slug: 'sua-chua-viet-quat-l', description: '', price: 40000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua nhiệt đới (M)', slug: 'sua-chua-nhiet-doi-m', description: '', price: 30000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua nhiệt đới (L)', slug: 'sua-chua-nhiet-doi-l', description: '', price: 40000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua dâu (M)', slug: 'sua-chua-dau-m', description: '', price: 30000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua dâu (L)', slug: 'sua-chua-dau-l', description: '', price: 40000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua đào (M)', slug: 'sua-chua-dao-m', description: '', price: 30000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua đào (L)', slug: 'sua-chua-dao-l', description: '', price: 40000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua cà phê (M)', slug: 'sua-chua-ca-phe-m', description: '', price: 30000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua cà phê (L)', slug: 'sua-chua-ca-phe-l', description: '', price: 40000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua lá nếp (M)', slug: 'sua-chua-la-nep-m', description: '', price: 35000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua lá nếp (L)', slug: 'sua-chua-la-nep-l', description: '', price: 45000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua yến mạch (M)', slug: 'sua-chua-yen-mach-m', description: '', price: 30000, categorySlug: 'sua-chua' },
      { name: 'Sữa chua yến mạch (L)', slug: 'sua-chua-yen-mach-l', description: '', price: 40000, categorySlug: 'sua-chua' },

      // Sốt mộc nguyên vị (M/L)
      { name: 'Cốm lục bảo (M)', slug: 'com-luc-bao-m', description: '', price: 45000, categorySlug: 'sot-moc' },
      { name: 'Cốm lục bảo (L)', slug: 'com-luc-bao-l', description: '', price: 55000, categorySlug: 'sot-moc' },
      { name: 'Dẻ nướng mây trứng (M)', slug: 'de-nuong-may-trung-m', description: '', price: 45000, categorySlug: 'sot-moc' },
      { name: 'Dẻ nướng mây trứng (L)', slug: 'de-nuong-may-trung-l', description: '', price: 55000, categorySlug: 'sot-moc' },
      { name: 'Lục trà khoai môn (M)', slug: 'luc-tra-khoai-mon-m', description: '', price: 40000, categorySlug: 'sot-moc' },
      { name: 'Lục trà khoai môn (L)', slug: 'luc-tra-khoai-mon-l', description: '', price: 50000, categorySlug: 'sot-moc' },
      { name: 'Sữa tươi khoai môn (M)', slug: 'sua-tuoi-khoai-mon-m', description: '', price: 40000, categorySlug: 'sot-moc' },
      { name: 'Sữa tươi khoai môn (L)', slug: 'sua-tuoi-khoai-mon-l', description: '', price: 50000, categorySlug: 'sot-moc' },

      // Toppings
      { name: 'Trân châu đen', slug: 'tran-chau-den', description: 'Topping trân châu', price: 5000, categorySlug: 'topping' },
      { name: 'Trân châu đỏ', slug: 'tran-chau-do', description: 'Topping trân châu đỏ', price: 5000, categorySlug: 'topping' },
      { name: 'Trân châu hoàng kim', slug: 'tran-chau-hoang-kim', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Trân châu trắng', slug: 'tran-chau-trang', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Hạt óc chó', slug: 'hat-oc-cho', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Hạt dẻ Nhật', slug: 'hat-de-nhat', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Ngọc trai trắng', slug: 'ngoc-trai-trang', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Kem cheese', slug: 'kem-cheese', description: '', price: 10000, categorySlug: 'topping' },
      { name: 'Trứng muối', slug: 'trung-muoi', description: '', price: 10000, categorySlug: 'topping' },
      { name: 'Thạch dừa', slug: 'thach-dua', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Nha đam', slug: 'nha-dam', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Sương sáo', slug: 'suong-sao', description: '', price: 5000, categorySlug: 'topping' },
      { name: 'Lúa mạch sấy', slug: 'lua-mach-say', description: '', price: 5000, categorySlug: 'topping' },

      // Đồ nướng
      { name: 'Nem nướng lò', slug: 'nem-nuong-lo', description: '', price: 15000, categorySlug: 'do-nuong' },
      { name: 'Xúc xích thường', slug: 'xuc-xich-thuong', description: '', price: 10000, categorySlug: 'do-nuong' },
      { name: 'Xúc xích phô mai', slug: 'xuc-xich-pho-mai', description: '', price: 10000, categorySlug: 'do-nuong' },
      { name: 'Xúc xích ngọt', slug: 'xuc-xich-ngot', description: '', price: 8000, categorySlug: 'do-nuong' },
      { name: 'Bánh mì bơ mật ong', slug: 'banh-mi-bo-mat-ong', description: '', price: 8000, categorySlug: 'do-nuong' },
      { name: 'Bánh mì muối ớt sốt ong vàng', slug: 'banh-mi-muoi-ot', description: '', price: 15000, categorySlug: 'do-nuong' },
      { name: 'Nem nắm Thanh Hoá', slug: 'nem-nam-thanh-hoa', description: '', price: 40000, categorySlug: 'do-nuong' },
      { name: 'Thịt nướng', slug: 'thit-nuong', description: '', price: 12000, categorySlug: 'do-nuong' },
      { name: 'Lòng nướng', slug: 'long-nuong', description: '', price: 12000, categorySlug: 'do-nuong' },
      { name: 'Thịt trâu nướng', slug: 'thit-trau-nuong', description: '', price: 25000, categorySlug: 'do-nuong' },
      { name: 'Gà xiên que', slug: 'ga-xien-que', description: '', price: 10000, categorySlug: 'do-nuong' },
      { name: 'Nem nướng', slug: 'nem-nuong', description: '', price: 6000, categorySlug: 'do-nuong' },
      { name: 'Lạp xưởng', slug: 'lap-xuong', description: '', price: 15000, categorySlug: 'do-nuong' },

      // Đồ chiên và ăn vặt
      { name: 'Combo viên chiên 1', slug: 'combo-vien-chien-1', description: '', price: 39000, categorySlug: 'do-an-vat' },
      { name: 'Combo viên chiên 2', slug: 'combo-vien-chien-2', description: '', price: 59000, categorySlug: 'do-an-vat' },
      { name: 'Combo viên chiên 3', slug: 'combo-vien-chien-3', description: '', price: 79000, categorySlug: 'do-an-vat' },
      { name: 'Khoai tây lắc phô mai', slug: 'khoai-tay-lac-pho-mai', description: '', price: 35000, categorySlug: 'do-an-vat' },
      { name: 'Nem chua rán', slug: 'nem-chua-ran', description: '', price: 35000, categorySlug: 'do-an-vat' },
      { name: 'Nem vỏ giòn', slug: 'nem-vo-gion', description: '', price: 20000, categorySlug: 'do-an-vat' },
      { name: 'Tokbokki', slug: 'tokbokki', description: '', price: 45000, categorySlug: 'do-an-vat' },
      { name: 'Mẹt ăn vặt 1', slug: 'met-an-vat-1', description: '', price: 109000, categorySlug: 'do-an-vat' },
      { name: 'Mẹt ăn vặt 2', slug: 'met-an-vat-2', description: '', price: 159000, categorySlug: 'do-an-vat' },
      { name: 'Đồ nướng mix', slug: 'do-nuong-mix', description: '', price: 95000, categorySlug: 'do-an-vat' },
      { name: 'Đùi gà bọc sả', slug: 'dui-ga-boc-sa', description: '', price: 7000, categorySlug: 'do-an-vat' },
      { name: 'Xoắn (3 cái/xiên)', slug: 'xoan-3', description: '', price: 5000, categorySlug: 'do-an-vat' },
      { name: 'Mực (2 cái/xiên)', slug: 'muc-2', description: '', price: 6000, categorySlug: 'do-an-vat' },
      { name: 'Mì tôm trứng + bò khô', slug: 'mi-tom-bo-kho', description: '', price: 30000, categorySlug: 'do-an-vat' },
      { name: 'Mì tôm trứng + xúc xích', slug: 'mi-tom-xuc-xich', description: '', price: 30000, categorySlug: 'do-an-vat' }
    ];
    for (const p of sampleProducts) {
      const cat = await Category.findOne({ where: { slug: p.categorySlug } });
      // infer sizes from name if it contains (M) or (L)
      let sizes = null;
      if (/\(M\)|\(L\)/.test(p.name)) {
        sizes = JSON.stringify(["M", "L"]);
      }

      const resolvedImageUrl = p.imageUrl || productImageResolver.resolve({ slug: p.slug, name: p.name });
      const shouldTreatAsMissingImage = (v) => {
        const s = String(v || '').trim();
        return !s || s === '/images/placeholder.svg';
      };

      const existing = await Product.findOne({ where: { slug: p.slug } });
      const payload = {
        name: p.name,
        slug: p.slug,
        description: p.description,
        price: p.price,
        categoryId: cat ? cat.id : null,
        isFeatured: p.isFeatured,
        availableSizes: sizes
      };
      if (existing) {
        // Preserve live sales metrics unless explicitly provided in seed data.
        const updatePayload = { ...payload };
        if (shouldTreatAsMissingImage(existing.imageUrl) && resolvedImageUrl) updatePayload.imageUrl = resolvedImageUrl;
        if (typeof p.salesCount === 'number') updatePayload.salesCount = p.salesCount;
        await existing.update(updatePayload);
      } else {
        await Product.create({
          ...payload,
          imageUrl: resolvedImageUrl || null,
          salesCount: typeof p.salesCount === 'number' ? p.salesCount : 0
        });
      }
    }
  }

  // seed news & announcements
  const { News } = models;
  const newsCount = await News.count();
  if (newsCount === 0) {
    await News.create({ title: 'Khai trương cửa hàng mới', slug: 'khai-truong', content: 'Chúng tôi vừa khai trương cửa hàng mới...', type: 'announcement', publishedAt: new Date() });
    await News.create({ title: 'Mùa hè - ưu đãi giảm giá', slug: 'giam-gia-mua-he', content: 'Ưu đãi 10% cho đồ uống mùa hè', type: 'news', publishedAt: new Date() });
  }
}

start();

module.exports = app;

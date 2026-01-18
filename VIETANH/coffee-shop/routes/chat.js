const express = require('express');
const fs = require('fs');
const path = require('path');
const { sequelize, models } = require('../models');
const { Op } = require('sequelize');
const groqService = require('../services/groqService');

// When the AI provider rate-limits us, avoid calling it repeatedly.
// During cooldown, we fall back to deterministic logic so the chatbot still works.
let aiCooldownUntilMs = 0;

const router = express.Router();

router.get('/status', (req, res) => {
  const cfg = loadBotConfig();
  const aiMode = (cfg.scope && typeof cfg.scope.aiMode === 'string') ? cfg.scope.aiMode : 'on_topic_only';
  const hasKey = !!process.env.GROQ_API_KEY;
  return res.json({
    ok: true,
    aiEnabled: hasKey && aiMode !== 'off' && Date.now() >= aiCooldownUntilMs,
    aiMode,
    hasKey,
    aiCooldownUntilMs,
    host: String(req.headers.host || ''),
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    time: new Date().toISOString()
  });
});

const AI_HISTORY_MAX_TURNS = 10; // user+assistant pairs
const AI_HISTORY_MAX_ITEMS = AI_HISTORY_MAX_TURNS * 2;
const AI_HISTORY_MAX_CHARS = 400;

const BOT_CONFIG_CACHE_TTL_MS = 10_000;
let botConfigCache = { value: null, loadedAt: 0, mtimeMs: 0 };

const TOPPING_CACHE_TTL_MS = 30_000;
let toppingCache = {
  loadedAt: 0,
  categoryId: null,
  all: null,
  priceMap: null
};

function stripDiacritics(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u0111\u0110]/g, 'd');
}

function normalize(text) {
  return stripDiacritics(String(text || ''))
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function formatMoneyVnd(amount) {
  const n = Math.round(parseFloat(amount || 0));
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + 'đ';
}

async function getToppingsPriceMap() {
  const now = Date.now();
  if (toppingCache.priceMap && (now - toppingCache.loadedAt) < TOPPING_CACHE_TTL_MS) return toppingCache.priceMap;
  await warmToppingsCache();
  return toppingCache.priceMap || {};
}

async function warmToppingsCache() {
  const now = Date.now();
  if (toppingCache.all && toppingCache.priceMap && (now - toppingCache.loadedAt) < TOPPING_CACHE_TTL_MS) return;

  try {
    if (!toppingCache.categoryId || (now - toppingCache.loadedAt) >= TOPPING_CACHE_TTL_MS) {
      const toppingCategory = await models.Category.findOne({ where: { slug: 'topping' } }).catch(() => null);
      toppingCache.categoryId = toppingCategory ? toppingCategory.id : null;
    }
    if (!toppingCache.categoryId) {
      toppingCache.loadedAt = now;
      toppingCache.all = [];
      toppingCache.priceMap = {};
      return;
    }

    const tops = await models.Product.findAll({ where: { categoryId: toppingCache.categoryId } }).catch(() => []);
    const all = (tops || []).map(t => ({
      slug: String(t.slug || ''),
      name: String(t.name || ''),
      price: parseFloat(t.price) || 0,
      salesCount: parseInt(t.salesCount || 0, 10) || 0,
      id: t.id
    })).filter(t => t.slug && t.name);

    all.sort((a, b) => (b.salesCount - a.salesCount) || (a.price - b.price) || ((a.id || 0) - (b.id || 0)));

    const map = {};
    for (const t of all) map[t.slug] = { name: t.name, price: t.price };

    toppingCache.loadedAt = now;
    toppingCache.all = all;
    toppingCache.priceMap = map;
  } catch (e) {
    toppingCache.loadedAt = now;
    toppingCache.all = [];
    toppingCache.priceMap = {};
  }
}

async function getToppingsCatalogByAllowed(allowed) {
  await warmToppingsCache();
  const all = Array.isArray(toppingCache.all) ? toppingCache.all : [];
  const allow = Array.isArray(allowed) ? allowed.map(s => String(s || '').trim()).filter(Boolean) : [];
  const filtered = allow.length
    ? all.filter(t => allow.includes(t.slug))
    : all;
  return filtered.slice(0, 8).map(t => ({ slug: t.slug, name: t.name, price: t.price }));
}

function calcToppingsTotal(toppingSlugs, toppingMap) {
  if (!toppingSlugs || !toppingSlugs.length) return 0;
  let sum = 0;
  for (const slug of toppingSlugs) sum += (toppingMap[slug]?.price || 0);
  return sum;
}

function scheduleOrderStatusUpdates(orderId) {
  const id = parseInt(orderId, 10);
  if (!Number.isFinite(id) || id <= 0) return;
  // Fire-and-forget demo status updates
  setTimeout(() => {
    models.Order.update({ status: 'brewing' }, { where: { id } }).catch(() => null);
  }, 10_000);
  setTimeout(() => {
    models.Order.update({ status: 'completed' }, { where: { id } }).catch(() => null);
  }, 25_000);
}

function loadBotConfig() {
  try {
    const cfgPath = path.join(__dirname, '..', 'config', 'chatbot.json');
    const now = Date.now();
    let st;
    try { st = fs.statSync(cfgPath); } catch (e) { st = null; }
    const mtimeMs = st ? (st.mtimeMs || 0) : 0;

    if (
      botConfigCache.value &&
      (now - botConfigCache.loadedAt) < BOT_CONFIG_CACHE_TTL_MS &&
      botConfigCache.mtimeMs === mtimeMs
    ) {
      return botConfigCache.value;
    }

    const raw = fs.readFileSync(cfgPath, 'utf8');
    const cfg = JSON.parse(raw);
    const faqItems = sanitizeFaqItems(cfg.faqItems);
    const scope = cfg && cfg.scope && typeof cfg.scope === 'object' ? cfg.scope : {};
    const policies = cfg && cfg.policies && typeof cfg.policies === 'object' ? cfg.policies : {};
    const personaRaw = cfg && cfg.persona && typeof cfg.persona === 'object' ? cfg.persona : {};
    const maxSentences = Math.max(1, Math.min(parseInt(personaRaw.maxSentences || 3, 10) || 3, 12));
    const value = {
      scope: {
        allowOffTopic: !!scope.allowOffTopic,
        allowExpertAdvice: !!scope.allowExpertAdvice,
        commerceMode: (typeof scope.commerceMode === 'string') ? scope.commerceMode : 'add_to_cart',
        aiMode: (typeof scope.aiMode === 'string') ? scope.aiMode : 'on_topic_only'
      },
      persona: {
        maxSentences
      },
      policies: {
        shippingText: policies.shippingText ? String(policies.shippingText).slice(0, 800) : '',
        paymentText: policies.paymentText ? String(policies.paymentText).slice(0, 800) : '',
        returnText: policies.returnText ? String(policies.returnText).slice(0, 1000) : '',
        privacyText: policies.privacyText ? String(policies.privacyText).slice(0, 1200) : ''
      },
      introText: cfg.introText || 'Chào bạn! Mình là chatbot của 0.1 Coffee. Mình có thể giúp bạn xem menu, gợi ý món, và hỗ trợ đặt món nhanh.',
      addressText: cfg.addressText || 'Bạn xem địa chỉ tại trang Liên hệ nhé.',
      phoneText: cfg.phoneText || 'Bạn xem số điện thoại liên hệ tại trang Liên hệ nhé.',
      wifiText: cfg.wifiText || 'Quán có WiFi miễn phí. Bạn có thể hỏi nhân viên để lấy mật khẩu WiFi.',
      seatingText: cfg.seatingText || 'Quán có chỗ ngồi phù hợp làm việc/học tập tuỳ thời điểm.',
      hoursText: cfg.hoursText || 'Quán mở cửa mỗi ngày 07:00–22:00 (có thể thay đổi theo ngày lễ).',
      promoText: cfg.promoText || 'Bạn có thể theo dõi ưu đãi tại mục Tin tức.',
      enableUpsell: cfg.enableUpsell !== false,
      enableSuggestions: cfg.enableSuggestions !== false,
      faqItems
    };

    botConfigCache = { value, loadedAt: now, mtimeMs };
    return value;
  } catch (e) {
    return {
      scope: {
        allowOffTopic: false,
        allowExpertAdvice: false,
        commerceMode: 'add_to_cart',
        aiMode: 'on_topic_only'
      },
      persona: {
        maxSentences: 3
      },
      policies: {
        shippingText: '',
        paymentText: '',
        returnText: '',
        privacyText: ''
      },
      introText: 'Chào bạn! Mình là chatbot của 0.1 Coffee. Mình có thể giúp bạn xem menu, gợi ý món, và hỗ trợ đặt món nhanh.',
      addressText: 'Bạn xem địa chỉ tại trang Liên hệ nhé.',
      phoneText: 'Bạn xem số điện thoại liên hệ tại trang Liên hệ nhé.',
      wifiText: 'Quán có WiFi miễn phí. Bạn có thể hỏi nhân viên để lấy mật khẩu WiFi.',
      seatingText: 'Quán có chỗ ngồi phù hợp làm việc/học tập tuỳ thời điểm.',
      hoursText: 'Quán mở cửa mỗi ngày 07:00–22:00 (có thể thay đổi theo ngày lễ).',
      promoText: 'Bạn có thể theo dõi ưu đãi tại mục Tin tức.',
      enableUpsell: true,
      enableSuggestions: true,
      faqItems: []
    };
  }
}

function getCommerceMode(cfg) {
  const m = cfg && cfg.scope && typeof cfg.scope.commerceMode === 'string' ? cfg.scope.commerceMode : 'add_to_cart';
  return ['suggest_only', 'add_to_cart', 'create_order'].includes(m) ? m : 'add_to_cart';
}

function isInScopeMessage(textNorm) {
  const t = String(textNorm || '');
  if (!t) return true;
  // scope: cafe shop, menu, ordering, store info
  return /(menu|thuc don|thực đơn|ca phe|cà phê|tra sua|trà sữa|tra\b|trà\b|matcha|banh|bánh|do an|đồ ăn|an vat|ăn vặt|gia\b|giá\b|bao nhieu|bao nhiêu|mo cua|mở cửa|gio\b|giờ\b|dia chi|địa chỉ|o dau|ở đâu|wifi|khuyen mai|khuyến mãi|voucher|uu dai|ưu đãi|ship|giao|van chuyen|vận chuyển|dat|đặt|mua|gio hang|giỏ hàng|checkout|thanh toan|thanh toán|lien he|liên hệ|khoang cach|khoảng cách|bao xa|ch[iỉ]\s*duong|đường\s*đi|duong\s*di|dan\s*duong|dẫn\s*đường|ban\s*do|bản\s*đồ|google\s*map|maps|yen\s*lang|yên\s*l[aã]ng)/.test(t);
}

function applyScopeToPayload(cfg, payload) {
  const p = payload && typeof payload === 'object' ? payload : { reply: 'Mình gặp lỗi khi xử lý. Bạn thử lại giúp mình nhé.', actions: [] };
  const commerceMode = getCommerceMode(cfg);
  const allowAddToCart = commerceMode !== 'suggest_only';
  const allowCreateOrder = commerceMode === 'create_order';

  const actions = Array.isArray(p.actions) ? p.actions : [];
  const filtered = actions.filter(a => {
    if (!a || typeof a !== 'object') return false;
    if (a.type === 'addToCart' || a.type === 'clearCart') return allowAddToCart;
    if (a.type === 'orderStatus') return allowCreateOrder;
    if (a.type === 'open' && a.url === '/account/orders') return allowCreateOrder;
    return true;
  });

  let reply = p.reply;
  if (!allowCreateOrder && typeof reply === 'string' && /x[aá]c\s*nh[aậ]n\s*(đơn|don)|đã\s*nhận\s*đơn/i.test(reply)) {
    reply = 'Hiện mình có thể hỗ trợ thêm món vào giỏ và hướng dẫn checkout. Bạn vào Giỏ hàng để thanh toán nhé.';
  }

  return Object.assign({}, p, { reply, actions: filtered });
}

function ensureAiHistory(req) {
  if (!req || !req.session) return [];
  if (!Array.isArray(req.session.aiHistory)) req.session.aiHistory = [];
  return req.session.aiHistory;
}

function getAiHistoryForPrompt(req) {
  const hist = ensureAiHistory(req);
  const out = [];
  for (const it of hist) {
    if (!it || typeof it !== 'object') continue;
    const role = it.role === 'assistant' ? 'assistant' : (it.role === 'user' ? 'user' : null);
    if (!role) continue;
    const content = typeof it.content === 'string' ? it.content : '';
    if (!content) continue;
    out.push({ role, content: content.slice(0, AI_HISTORY_MAX_CHARS) });
  }
  return out.slice(-AI_HISTORY_MAX_ITEMS);
}

function getClientHistoryForPrompt(req) {
  const body = req && req.body && typeof req.body === 'object' ? req.body : null;
  const history = body && Array.isArray(body.history) ? body.history : [];
  const out = [];
  for (const it of history) {
    if (!it || typeof it !== 'object') continue;
    const role = it.role === 'assistant' ? 'assistant' : (it.role === 'user' ? 'user' : null);
    if (!role) continue;
    const content = typeof it.content === 'string' ? it.content.trim() : '';
    if (!content) continue;
    out.push({ role, content: content.slice(0, AI_HISTORY_MAX_CHARS) });
  }
  return out.slice(-AI_HISTORY_MAX_ITEMS);
}

function pushAiTurn(req, userText, assistantText) {
  const hist = ensureAiHistory(req);
  const u = String(userText || '').trim();
  const a = String(assistantText || '').trim();
  if (u) hist.push({ role: 'user', content: u.slice(0, AI_HISTORY_MAX_CHARS) });
  if (a) hist.push({ role: 'assistant', content: a.slice(0, AI_HISTORY_MAX_CHARS) });
  if (hist.length > AI_HISTORY_MAX_ITEMS + 4) req.session.aiHistory = hist.slice(-AI_HISTORY_MAX_ITEMS);
}

function stripJsonFences(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  // ```json ... ```
  const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced && fenced[1]) return String(fenced[1]).trim();
  return s;
}

function extractFirstJsonObject(text) {
  const s = stripJsonFences(text);
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function sanitizeInternalUrl(url) {
  const u = String(url || '').trim();
  if (!u || !u.startsWith('/')) return null;
  // only allow known internal routes to avoid unsafe redirects
  const allowedPrefixes = [
    '/products',
    '/cart',
    '/news',
    '/contact',
    '/account/orders',
    '/account',
    '/'
  ];
  if (!allowedPrefixes.some(p => u === p || u.startsWith(p + '?') || u.startsWith(p + '/'))) return null;
  return u.slice(0, 500);
}

function toQuickLabel(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > 28 ? (s.slice(0, 27) + '…') : s;
}

function parseAiStructuredPayload(text) {
  const raw = extractFirstJsonObject(text);
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    if (typeof obj.reply !== 'string' || !obj.reply.trim()) return null;
    return {
      reply: String(obj.reply).trim().slice(0, 1200),
      quickReplies: Array.isArray(obj.quickReplies) ? obj.quickReplies.map(x => String(x || '').trim()).filter(Boolean).slice(0, 4) : [],
      openUrls: Array.isArray(obj.openUrls) ? obj.openUrls.map(sanitizeInternalUrl).filter(Boolean).slice(0, 3) : [],
      productSlugs: Array.isArray(obj.productSlugs) ? obj.productSlugs.map(x => String(x || '').trim()).filter(Boolean).slice(0, 6) : []
    };
  } catch (e) {
    return null;
  }
}

function stripLikelyAiJsonFromText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  // Strip fenced JSON blocks first
  const fenceIdx = s.search(/```\s*json/i);
  if (fenceIdx >= 0) return s.slice(0, fenceIdx).trim();

  // Strip inline JSON object that begins with {"reply": ...}
  const jsonIdx = s.search(/\{\s*"reply"\s*:/);
  if (jsonIdx >= 0) return s.slice(0, jsonIdx).trim();

  // If output contains typical structured keys, cut from the first '{'
  if (/("quickReplies"\s*:|"openUrls"\s*:|"productSlugs"\s*:)/.test(s)) {
    const brace = s.indexOf('{');
    if (brace > 0) return s.slice(0, brace).trim();
  }

  return s;
}

function resolveSuggestedProducts(productSlugs, products) {
  const slugs = Array.isArray(productSlugs) ? productSlugs.map(s => String(s || '').trim()).filter(Boolean) : [];
  const list = Array.isArray(products) ? products : [];
  if (!slugs.length || !list.length) return [];

  const bySlug = new Map();
  for (const p of list) {
    if (p && p.slug) bySlug.set(String(p.slug), p);
  }

  const picks = [];
  for (const slug of slugs) {
    if (bySlug.has(slug)) {
      picks.push(bySlug.get(slug));
      continue;
    }
    // try fuzzy match if model gave name-like slug
    const termNorm = normalize(String(slug).replace(/-/g, ' '));
    let best = null;
    let bestScore = -1;
    for (const p of list) {
      const sc = scoreProductMatch(termNorm, p);
      if (sc > bestScore) {
        bestScore = sc;
        best = p;
      }
    }
    if (best && bestScore >= 820) picks.push(best);
  }

  const unique = [];
  const seen = new Set();
  for (const p of picks) {
    const key = p && p.id != null ? String(p.id) : (p && p.slug ? String(p.slug) : null);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(p);
    if (unique.length >= 5) break;
  }
  return unique;
}

function buildAiHintsFromFaq(cfg, queryNorm) {
  const out = [];
  const faqItems = cfg && Array.isArray(cfg.faqItems) ? cfg.faqItems : [];
  const hit = matchFaq(queryNorm, faqItems);
  if (hit && hit.kind === 'answer' && hit.item) {
    const q = String(hit.item.question || '').trim();
    const a = String(hit.item.answer || '').trim();
    if (q && a) out.push({ type: 'faq', question: q.slice(0, 160), answer: a.slice(0, 800) });
  } else if (hit && hit.kind === 'clarify' && Array.isArray(hit.items)) {
    const qs = hit.items.map(x => String(x && x.question ? x.question : '').trim()).filter(Boolean).slice(0, 3);
    if (qs.length) out.push({ type: 'clarify', questions: qs });
  }

  // Always include policy snippets if present (helps avoid hallucination)
  const policies = cfg && cfg.policies && typeof cfg.policies === 'object' ? cfg.policies : {};
  const shippingText = policies.shippingText ? String(policies.shippingText).trim() : '';
  const paymentText = policies.paymentText ? String(policies.paymentText).trim() : '';
  const returnText = policies.returnText ? String(policies.returnText).trim() : '';
  if (shippingText) out.push({ type: 'policy', key: 'shipping', text: shippingText.slice(0, 800) });
  if (paymentText) out.push({ type: 'policy', key: 'payment', text: paymentText.slice(0, 800) });
  if (returnText) out.push({ type: 'policy', key: 'return', text: returnText.slice(0, 1000) });

  return out.slice(0, 6);
}

function buildAiUserContext(req) {
  try {
    const prefs = ensureChatPrefs(req);
    const memory = ensureChatMemory(req);
    const ctx = {
      lastCategorySlug: prefs && prefs.lastCategorySlug ? String(prefs.lastCategorySlug).slice(0, 80) : '',
      lastMentionedProductId: memory && memory.lastMentionedProductId ? parseInt(memory.lastMentionedProductId, 10) || null : null,
      lastProducts: Array.isArray(memory && memory.lastProducts) ? memory.lastProducts.slice(-6).map(p => ({
        name: p && p.name ? String(p.name).slice(0, 120) : '',
        price: p && p.price != null ? p.price : null,
        productId: p && p.productId != null ? p.productId : null
      })).filter(p => p.name) : []
    };
    return ctx;
  } catch (e) {
    return { lastCategorySlug: '', lastMentionedProductId: null, lastProducts: [] };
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

function scoreFaqItem(queryNorm, item) {
  if (!queryNorm || !item) return 0;
  const q = normalize(item.question || '');
  let score = 0;
  if (q && queryNorm === q) score += 900;
  if (q && q.includes(queryNorm)) score += 700;
  if (q && queryNorm.includes(q)) score += 620;

  const keywords = Array.isArray(item.keywords) ? item.keywords : [];
  for (const kw of keywords) {
    const k = normalize(kw);
    if (!k) continue;
    if (queryNorm.includes(k)) score += 180;
  }

  // distance fallback (helps for typos)
  if (q) {
    const d = levenshtein(queryNorm, q);
    score += Math.max(0, 260 - (d * 18));
  }

  // very short queries shouldn't trigger aggressively
  if (queryNorm.length <= 2) score = Math.floor(score * 0.35);
  return score;
}

function filterFaqActions(actions) {
  const out = [];
  const list = Array.isArray(actions) ? actions : [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const type = String(a.type || '').trim();
    if (!type) continue;
    if (type === 'open' && a.url) {
      out.push({ type: 'open', url: String(a.url).slice(0, 240), label: a.label ? String(a.label).slice(0, 60) : undefined });
    } else if (type === 'quick' && (a.message || a.label)) {
      out.push({ type: 'quick', label: a.label ? String(a.label).slice(0, 60) : undefined, message: a.message ? String(a.message).slice(0, 160) : undefined });
    }
  }
  return out.slice(0, 8);
}

function matchFaq(queryNorm, faqItems) {
  const list = Array.isArray(faqItems) ? faqItems : [];
  if (!queryNorm || !list.length) return null;
  const scored = list
    .map(it => ({ it, score: scoreFaqItem(queryNorm, it) }))
    .sort((a, b) => b.score - a.score);
  const top = scored[0];
  const second = scored[1];
  if (!top) return null;

  // strong match => answer
  if (top.score >= 720) {
    return { kind: 'answer', item: top.it, score: top.score };
  }

  // medium match => clarify if close contenders exist
  if (top.score >= 520 && second && second.score >= 470 && (top.score - second.score) < 120) {
    const choices = scored.slice(0, 3).map(x => x.it);
    return { kind: 'clarify', items: choices, score: top.score };
  }

  // low confidence => no match
  return null;
}

function parseOrder(textNorm) {
  // examples:
  // - "dat 2 ca phe den"
  // - "mua ca phe den 2"
  // - "dat ca phe den"
  const m1 = textNorm.match(/^(dat|mua)\s+(\d{1,3})\s+(.+)$/);
  if (m1) return { qty: parseInt(m1[2], 10) || 1, term: m1[3].trim() };
  const m2 = textNorm.match(/^(dat|mua)\s+(.+?)\s+(\d{1,3})$/);
  if (m2) return { qty: parseInt(m2[3], 10) || 1, term: m2[2].trim() };
  const m3 = textNorm.match(/^(dat|mua)\s+(.+)$/);
  if (m3) return { qty: 1, term: m3[2].trim() };
  return null;
}

function parseMultiOrder(textNorm) {
  // examples:
  // - "đặt 2 cà phê đen và 1 trà sữa"
  // - "them 1 matcha, 2 ca phe sua"
  // - "mua 2x banh mi + 1 tra dao"
  const t = String(textNorm || '').trim();
  if (!t) return null;

  const verbMatch = t.match(/^(dat|mua|them|th[eê]m)\b\s*/);
  const verb = verbMatch ? verbMatch[1] : '';
  let rest = verbMatch ? t.slice(verbMatch[0].length).trim() : t;

  // Normalize separators
  rest = rest
    .replace(/\s*(\+|\&|\band\b|\bva\b|\bv[aà]\b|và)\s*/g, ',')
    .replace(/[;|]/g, ',')
    .replace(/\s*,\s*/g, ',')
    .replace(/,+/g, ',')
    .trim();

  // Heuristic: only treat as multi when there is at least one separator
  if (!rest.includes(',')) return null;

  const parts = rest.split(',').map(s => String(s || '').trim()).filter(Boolean);
  if (parts.length < 2) return null;

  const items = [];
  for (const raw of parts) {
    const chunk = String(raw || '').trim();
    if (!chunk) continue;

    // Strip repeated verbs inside a chunk
    const c0 = chunk.replace(/^(dat|mua|them|th[eê]m)\b\s*/i, '').trim();

    let qty = 1;
    let term = c0;

    const m1 = c0.match(/^(\d{1,3})\s*(?:x|ly|cai|c[aá]i|suat|su[aá]t|phan|ph[aầ]n)?\s+(.+)$/i);
    if (m1) {
      qty = parseInt(m1[1], 10) || 1;
      term = m1[2].trim();
    } else {
      const m2 = c0.match(/^(.+?)\s+(\d{1,3})\s*(?:x|ly|cai|c[aá]i|suat|su[aá]t|phan|ph[aầ]n)?$/i);
      if (m2) {
        qty = parseInt(m2[2], 10) || 1;
        term = m2[1].trim();
      }
    }

    qty = Math.max(1, Math.min(qty || 1, 50));
    if (!term) continue;
    items.push({ qty, term });
  }

  if (items.length < 2) return null;
  return { verb, items };
}

function isCommerceIntentMessage(textNorm) {
  const t = String(textNorm || '');
  if (!t) return false;
  return /(\b(dat|mua|them|th[eê]m)\b|đặt|mua|thêm|\bcheckout\b|thanh\s*toan|thanh\s*toán|gio\s*hang|giỏ\s*hàng|xoa\s*gio|xoá\s*giỏ|clear\s*cart)/.test(t);
}

function ensureChatState(req) {
  if (!req.session) return null;
  if (!req.session.chatbot) req.session.chatbot = {};
  return req.session.chatbot;
}

function clearChatState(req) {
  if (req.session && req.session.chatbot) req.session.chatbot = {};
}

function ensureChatPrefs(req) {
  if (!req.session) return null;
  if (!req.session.chatPrefs) req.session.chatPrefs = {};
  return req.session.chatPrefs;
}

function ensureChatMemory(req) {
  if (!req.session) return null;
  if (!req.session.chatMemory) req.session.chatMemory = {};
  if (!Array.isArray(req.session.chatMemory.lastProducts)) req.session.chatMemory.lastProducts = [];
  return req.session.chatMemory;
}

function rememberMentionedProduct(req, product) {
  const mem = ensureChatMemory(req);
  if (!mem || !product) return;
  const id = parseInt(product.id || product.productId || 0, 10);
  if (!Number.isFinite(id) || id <= 0) return;
  mem.lastMentionedProductId = id;
  mem.lastMentionedName = product.name ? String(product.name).slice(0, 160) : undefined;
  mem.lastMentionedSlug = product.slug ? String(product.slug).slice(0, 200) : undefined;
  mem.lastMentionedAt = Date.now();
}

function isCorefMessage(textNorm) {
  if (!textNorm) return false;
  // Vietnamese coreference: “món đó/ly đó/cái đó/món này/cái này/loại này/nó”
  return /(\b(mon|m[oó]n|ly|cai|c[aá]i|loai|lo[aạ]i)\s*(do|đó|nay|n[aà]y)\b|\bn[oó]\b)/.test(textNorm);
}

function parseCorefIntent(textNorm) {
  const t = String(textNorm || '');
  const isPrice = /(\bgia\b|giá|bao nhieu|bao nhiêu|bao nhieu tien|bao nhiêu tiền)/.test(t);
  const isDesc = /(mo ta|mô tả|vi|vị|ngot|ngọt|dang|đắng|beo|béo)/.test(t);
  const isAdd = /(\bthem\b|th[eê]m)\s*(vao\s*gio|v[aà]o\s*gi[oỏ]|gi[oỏ]\s*h[aà]ng)|\bthem\s*(mon|m[oó]n)|\badd\b/.test(t);
  const isOrder = /\b(dat|mua)\b|đặt|mua/.test(t);
  const wantCheaper = /(re\s*hon|r[eẻ]\s*h[oơ]n|gia\s*re\s*hon|giá\s*r[eẻ]\s*h[oơ]n)/.test(t);
  const wantExpensive = /(dat\s*hon|đắt\s*h[oơ]n|gia\s*cao\s*hon|giá\s*cao\s*h[oơ]n)/.test(t);
  const wantSimilar = /(tuong\s*tu|tương\s*tự|giong|giống|na\s*na|na\s*n[aà]|loai\s*khac|loại\s*khác)/.test(t);
  const wantMore = /(goi\s*y\s*them|gợi\s*ý\s*th[eê]m|c[oò]n\s*(gi|m[oó]n)|th[eê]m\s*v[aà]i\s*m[oó]n)/.test(t);
  let qty = 1;
  const mQty = t.match(/\b(\d{1,3})\b/);
  if (mQty) qty = Math.max(1, Math.min(parseInt(mQty[1], 10) || 1, 50));
  return { isPrice, isDesc, isAdd, isOrder, wantCheaper, wantExpensive, wantSimilar, wantMore, qty };
}

async function getMoreSuggestions(excludeIds, limit) {
  const n = Math.max(1, Math.min(parseInt(limit || 4, 10) || 4, 8));
  const ids = Array.isArray(excludeIds) ? excludeIds.map(x => parseInt(x, 10)).filter(Boolean) : [];
  const where = ids.length ? { id: { [Op.notIn]: ids } } : {};
  return models.Product.findAll({
    where,
    order: [['isFeatured', 'DESC'], ['salesCount', 'DESC'], ['id', 'ASC']],
    limit: n
  }).catch(() => []);
}

function rememberProductCards(req, cards) {
  const mem = ensureChatMemory(req);
  if (!mem) return;
  const list = (Array.isArray(cards) ? cards : [])
    .filter(Boolean)
    .map(c => ({
      productId: c.productId,
      name: c.name,
      slug: c.slug,
      price: parseFloat(c.price) || 0
    }))
    .filter(x => Number.isFinite(x.productId) && x.productId > 0);
  if (!list.length) return;
  mem.lastProducts = list.slice(0, 8);
  mem.lastUpdatedAt = Date.now();
}

function parseIndexSelection(textNorm) {
  if (!textNorm) return null;
  // examples: "món 2", "mon so 3", "số 1", "món thứ 4"
  const m1 = textNorm.match(/\b(mo?n|m[oó]n)\s*(?:thu\s*)?(?:so\s*)?(\d{1,2})\b/);
  if (m1 && m1[2]) return { index: parseInt(m1[2], 10) };
  const m2 = textNorm.match(/\b(so|s[oố])\s*(\d{1,2})\b/);
  if (m2 && m2[2]) return { index: parseInt(m2[2], 10) };
  if (/\b(mon|m[oó]n)\s*(dau|đầu)\b/.test(textNorm)) return { index: 1 };
  if (/\b(mon|m[oó]n)\s*(cuoi|cuối)\b/.test(textNorm)) return { index: -1 };
  return null;
}

function parseOrderByIndex(textNorm) {
  if (!textNorm) return null;
  // examples: "đặt món 2", "dat 2 mon 3", "mua mon 1 2"
  const m1 = textNorm.match(/^(dat|mua)\s+(\d{1,3})\s+(mon|m[oó]n)\s+(\d{1,2})\b/);
  if (m1) return { verb: m1[1], qty: parseInt(m1[2], 10) || 1, index: parseInt(m1[4], 10) || 1 };
  const m2 = textNorm.match(/^(dat|mua)\s+(mon|m[oó]n)\s+(\d{1,2})\s+(\d{1,3})\b/);
  if (m2) return { verb: m2[1], qty: parseInt(m2[4], 10) || 1, index: parseInt(m2[3], 10) || 1 };
  const m3 = textNorm.match(/^(dat|mua)\s+(mon|m[oó]n)\s+(\d{1,2})\b/);
  if (m3) return { verb: m3[1], qty: 1, index: parseInt(m3[3], 10) || 1 };
  const m4 = textNorm.match(/^(them|th[eê]m)\s+(\d{1,3})?\s*(mon|m[oó]n)\s+(\d{1,2})\b/);
  if (m4) return { verb: 'them', qty: parseInt(m4[2], 10) || 1, index: parseInt(m4[4], 10) || 1 };
  return null;
}

function resolveMemoryProduct(mem, index) {
  if (!mem || !Array.isArray(mem.lastProducts) || !mem.lastProducts.length) return null;
  const n = mem.lastProducts.length;
  const raw = parseInt(index || 0, 10);
  const resolved = raw === -1 ? n : raw;
  const i = Math.max(1, Math.min(resolved || 0, n));
  if (!i) return null;
  return mem.lastProducts[i - 1] || null;
}

function formatVariantSummary(variant, toppingMap) {
  if (!variant) return '';
  const parts = [];
  if (variant.size) parts.push(`Size ${variant.size}`);
  if (variant.sweetness) parts.push(String(variant.sweetness));
  if (variant.toppings && variant.toppings.length) {
    const names = variant.toppings.map(s => toppingMap && toppingMap[s] ? toppingMap[s].name : s);
    parts.push(`Topping: ${names.join(', ')}`);
  }
  return parts.join(' • ');
}

async function getCartSnapshot(req) {
  const toppingMap = await getToppingsPriceMap();
  // authenticated cart in DB
  if (req.session && req.session.user) {
    const cart = await models.Cart.findOne({
      where: { userId: req.session.user.id },
      include: [{ model: models.CartItem, as: 'items', include: [models.Product] }]
    }).catch(() => null);
    const items = [];
    if (cart && cart.items) {
      for (const ci of cart.items) {
        const p = ci.Product;
        const qty = ci.quantity || 0;
        if (!p || qty <= 0) continue;
        let toppings = [];
        try { toppings = JSON.parse(ci.toppings || '[]'); } catch (e) { toppings = []; }
        const unitBase = parseFloat(p.price) || 0;
        const unit = unitBase + calcToppingsTotal(toppings, toppingMap);
        const variant = { size: ci.size, toppings, sweetness: ci.sweetness };
        items.push({
          name: p.name,
          qty,
          unitPrice: unit,
          subtotal: unit * qty,
          variantText: formatVariantSummary(variant, toppingMap)
        });
      }
    }
    const total = items.reduce((s, i) => s + (i.subtotal || 0), 0);
    const count = items.reduce((s, i) => s + (i.qty || 0), 0);
    return { items, total, count };
  }

  // anonymous session cart
  const cartVariants = (req.session && req.session.cartVariants) ? req.session.cartVariants : {};
  const keys = Object.keys(cartVariants || {});
  if (!keys.length) return { items: [], total: 0, count: 0 };

  const ids = [...new Set(keys.map(k => parseInt(String(k).split('::')[0], 10)))].filter(Boolean);
  const products = await models.Product.findAll({ where: { id: ids } }).catch(() => []);
  const prodMap = {};
  for (const p of products) prodMap[p.id] = p;

  const items = [];
  for (const k of keys) {
    const parts = String(k).split('::');
    const pid = parseInt(parts[0], 10);
    const size = parts[1] || null;
    const toppingsRaw = parts[2] || '';
    const toppings = toppingsRaw ? toppingsRaw.split('|').filter(Boolean) : [];
    const sweetness = parts[3] || null;
    const qty = cartVariants[k] || 0;
    const p = prodMap[pid];
    if (!p || qty <= 0) continue;
    const unitBase = parseFloat(p.price) || 0;
    const unit = unitBase + calcToppingsTotal(toppings, toppingMap);
    const variant = { size, toppings, sweetness };
    items.push({
      name: p.name,
      qty,
      unitPrice: unit,
      subtotal: unit * qty,
      variantText: formatVariantSummary(variant, toppingMap)
    });
  }
  const total = items.reduce((s, i) => s + (i.subtotal || 0), 0);
  const count = items.reduce((s, i) => s + (i.qty || 0), 0);
  return { items, total, count };
}

function parseSizesFromProduct(product) {
  const raw = product && product.availableSizes ? String(product.availableSizes) : '';
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(s => String(s).trim()).filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

function parseSugarAndIce(textNorm) {
  // sugar
  let sugar = null;
  const mPct = textNorm.match(/\b(0|30|50|70|100)\b/);
  if (mPct) sugar = parseInt(mPct[1], 10);
  if (sugar === null) {
    if (/khong duong|ko duong|0 duong/.test(textNorm)) sugar = 0;
    else if (/it duong|ít duong/.test(textNorm)) sugar = 30;
    else if (/vua duong|binh thuong|bth/.test(textNorm)) sugar = 50;
    else if (/nhieu duong|nhiều duong/.test(textNorm)) sugar = 70;
  }

  // ice
  let ice = null;
  if (/khong da|ko da|0 da/.test(textNorm)) ice = 'không';
  else if (/it da|ít da/.test(textNorm)) ice = 'ít';
  else if (/nhieu da|nhiều da/.test(textNorm)) ice = 'nhiều';
  else if (/da vua|vua da/.test(textNorm)) ice = 'vừa';

  return { sugar, ice };
}

function formatPrefsText(prefs) {
  if (!prefs) return '';
  const parts = [];
  if (Number.isFinite(prefs.sugar)) parts.push(`Đường ${prefs.sugar}%`);
  if (prefs.ice) parts.push(`Đá ${prefs.ice}`);
  return parts.join(' • ');
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s) return t.length;
  if (!t) return s.length;
  const m = s.length;
  const n = t.length;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

function scoreProductMatch(termNorm, product) {
  if (!product) return -1;
  const slug = normalize(String(product.slug || '').replace(/-/g, ' '));
  const name = normalize(product.name);
  if (!termNorm) return 0;
  if (slug === termNorm) return 1000;
  if (name === termNorm) return 980;
  if (slug.includes(termNorm)) return 900;
  if (name.includes(termNorm)) return 880;
  // distance-based fallback
  const dSlug = levenshtein(termNorm, slug);
  const dName = levenshtein(termNorm, name);
  const d = Math.min(dSlug, dName);
  const base = 650;
  return base - Math.min(400, d * 30);
}

function toProductCard(p) {
  if (!p) return null;
  return {
    productId: p.id,
    name: p.name,
    price: parseFloat(p.price) || 0,
    imageUrl: p.imageUrl || '/images/placeholder.svg',
    url: '/products/' + p.slug,
    slug: p.slug
  };
}

async function getTopProducts(limit) {
  const n = Math.max(1, Math.min(parseInt(limit || 5, 10) || 5, 12));
  return models.Product.findAll({
    order: [['salesCount', 'DESC'], ['isFeatured', 'DESC'], ['id', 'ASC']],
    limit: n
  }).catch(() => []);
}

async function findProductsByTerm(termNorm) {
  const slugTerm = String(termNorm || '').replace(/\s+/g, '-');
  const where = {
    [Op.or]: [
      { slug: { [Op.like]: `%${slugTerm}%` } },
      sequelize.where(sequelize.fn('lower', sequelize.col('name')), { [Op.like]: `%${String(termNorm || '').toLowerCase()}%` })
    ]
  };
  const candidates = await models.Product.findAll({ where, limit: 12 }).catch(() => []);
  if (candidates && candidates.length) return candidates;

  // fallback: scan a small window of popular items and score in JS
  const popular = await models.Product.findAll({ order: [['salesCount', 'DESC'], ['id', 'ASC']], limit: 60 }).catch(() => []);
  return popular || [];
}

function parseToppingsFromProduct(product) {
  const raw = product && product.availableToppings ? String(product.availableToppings) : '';
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(s => String(s).trim()).filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

async function getToppingsCatalog(product) {
  try {
    const allowed = product ? parseToppingsFromProduct(product) : [];
    return await getToppingsCatalogByAllowed(allowed);
  } catch (e) {
    return [];
  }
}

async function getUpsellPick(excludeProductId) {
  const cat = await models.Category.findOne({ where: { slug: 'do-an-vat' } }).catch(() => null);
  const alt = await models.Category.findOne({ where: { slug: 'do-nuong' } }).catch(() => null);
  const categoryId = cat ? cat.id : (alt ? alt.id : null);
  if (!categoryId) return null;
  const where = { categoryId };
  if (excludeProductId) where.id = { [Op.ne]: excludeProductId };
  return models.Product.findOne({ where, order: [['salesCount', 'DESC'], ['price', 'ASC'], ['id', 'ASC']] }).catch(() => null);
}

function parseToppingIntent(textNorm) {
  if (!textNorm) return { kind: 'unknown' };
  if (/^(xong|xac nhan|xác nhận|ok|oke|okay|done)$/.test(textNorm)) return { kind: 'confirm' };
  if (/^(khong topping|ko topping|khong them|ko them|khong|ko)$/.test(textNorm)) return { kind: 'none' };
  const m = textNorm.match(/topping\s*:\s*([a-z0-9\-]+)/);
  if (m && m[1]) return { kind: 'add', slug: m[1] };
  if (/them\s+/.test(textNorm)) return { kind: 'add', name: textNorm.replace(/^them\s+/, '').trim() };
  return { kind: 'maybe_add', name: textNorm };
}

function isConfirmOrderMessage(textNorm) {
  return /(xac\s*nhan\s*(don|đơn)|xac\s*nhan\s*dat\s*hang|xác\s*nhận\s*(đơn|don)|xác\s*nhận\s*đặt\s*hàng|dat\s*hang\s*ngay|đặt\s*hàng\s*ngay|confirm\s*order)/.test(textNorm);
}

function isAddToCartInsteadMessage(textNorm) {
  return /(them\s*vao\s*gio|thêm\s*vào\s*giỏ|vao\s*gio|vào\s*giỏ|gio\s*hang|giỏ\s*hàng)/.test(textNorm);
}

function resolveToppingPick(intent, catalog) {
  if (!intent || !catalog || !catalog.length) return null;
  if (intent.kind === 'add' && intent.slug) {
    return catalog.find(t => t.slug === intent.slug) || null;
  }
  if ((intent.kind === 'add' || intent.kind === 'maybe_add') && intent.name) {
    const n = normalize(intent.name);
    return catalog.find(t => n.includes(normalize(t.name)) || n.includes(normalize(t.slug.replace(/-/g, ' ')))) || null;
  }
  return null;
}

const CATEGORY_KEYWORDS = [
  { slug: 'ca-phe', keys: ['ca phe', 'coffee'] },
  { slug: 'tra-sua', keys: ['tra sua', 'milk tea'] },
  { slug: 'do-uong-nong', keys: ['do uong nong', 'nong', 'hot'] },
  { slug: 'tra', keys: ['tra dao', 'tra', 'tea'] },
  { slug: 'matcha', keys: ['matcha'] },
  { slug: 'healthy', keys: ['healthy', 'detox'] },
  { slug: 'sua-chua', keys: ['sua chua', 'yogurt'] },
  { slug: 'sot-moc', keys: ['sot moc'] },
  // "đá xay" không có danh mục riêng trong seed hiện tại, tạm map về matcha/đồ uống lạnh
  { slug: 'matcha', keys: ['da xay', 'xay da', 'frappe', 'freeze', 'ice blended'] },
  // "bánh" map về đồ nướng
  { slug: 'do-nuong', keys: ['do nuong', 'banh', 'bánh', 'banh ngot', 'bánh ngọt'] },
  { slug: 'do-an-vat', keys: ['do an vat', 'do chien', 'an vat'] }
];

function detectCategorySlug(textNorm) {
  for (const c of CATEGORY_KEYWORDS) {
    for (const k of c.keys) {
      if (textNorm.includes(k)) return c.slug;
    }
  }
  return null;
}

async function getCategoryBySlug(slug) {
  if (!slug) return null;
  return models.Category.findOne({ where: { slug } }).catch(() => null);
}

async function getCategorySlugById(categoryId) {
  if (!categoryId) return null;
  const cat = await models.Category.findByPk(categoryId).catch(() => null);
  return cat ? String(cat.slug || '') : null;
}

function describeFlavorFromCategorySlug(slug) {
  const s = String(slug || '');
  if (s === 'ca-phe') return 'Hương vị thường đậm và hơi đắng (có thể tuỳ món).';
  if (s === 'tra-sua') return 'Thường ngọt và béo, thơm trà sữa.';
  if (s === 'tra') return 'Thanh mát, thơm trà; có thể chua nhẹ tuỳ món.';
  if (s === 'matcha') return 'Thơm matcha, béo nhẹ; có thể hơi đắng nhẹ kiểu matcha.';
  if (s === 'do-uong-nong') return 'Ấm nóng, dễ uống; hợp thời tiết lạnh.';
  if (s === 'healthy') return 'Thanh nhẹ, ít ngọt hơn; hợp muốn “healthy”.';
  if (s === 'do-nuong' || s === 'do-an-vat') return 'Đồ ăn nhẹ, hợp ăn kèm đồ uống.';
  return 'Hương vị tuỳ món. Bạn muốn ngọt/đắng/béo hay thanh mát ạ?';
}

async function buildProductInfoReply(product) {
  if (!product) return null;
  const catSlug = await getCategorySlugById(product.categoryId);
  const baseDesc = product.description ? String(product.description).trim() : '';
  const flavor = baseDesc || describeFlavorFromCategorySlug(catSlug);
  const money = formatMoneyVnd(product.price);
  return { flavor, money, catSlug };
}

function parseNamedQuery(textNorm, prefixes) {
  const t = String(textNorm || '').trim();
  for (const p of prefixes) {
    if (t.startsWith(p + ' ')) return t.slice(p.length).trim();
  }
  return null;
}

async function buildResponse(req, message) {
  const m = normalize(message);
  const actions = [];

  const cfg = loadBotConfig();

  // diagnostics
  if (/^(ai\s*status|check\s*ai|kiem\s*tra\s*ai|kiểm\s*tra\s*ai|trang\s*thai\s*ai)\b/.test(m)) {
    const aiMode = (cfg.scope && typeof cfg.scope.aiMode === 'string') ? cfg.scope.aiMode : 'on_topic_only';
    const hasKey = !!process.env.GROQ_API_KEY;
    const enabled = hasKey && aiMode !== 'off';
    return {
      reply: `Trạng thái AI: ${enabled ? 'BẬT' : 'TẮT'} (aiMode=${aiMode}, hasKey=${hasKey ? 'true' : 'false'}). Host/port hiện tại: ${req.headers.host || '(không rõ)'}. Bạn cũng có thể mở /chat/status để kiểm tra.`,
      actions: [
        { type: 'open', url: '/chat/status', label: 'Xem /chat/status' },
        { type: 'open', url: '/products?category=all', label: 'Mở menu' }
      ]
    };
  }

  const prefs = ensureChatPrefs(req);

  const memory = ensureChatMemory(req);

  // thanks / goodbye
  if (/(cam on|cảm ơn|thanks|thank you)/.test(m)) {
    return {
      reply: 'Dạ cảm ơn anh/chị ạ. Nếu cần mình gợi ý món hoặc xem menu, anh/chị cứ nhắn nhé.',
      actions: [
        { type: 'quick', label: 'Gợi ý món', message: 'gợi ý' },
        { type: 'open', url: '/products?category=all', label: 'Mở menu' }
      ]
    };
  }
  if (/(tam biet|tạm biệt|bye|goodbye|hen gap|hẹn gặp)/.test(m)) {
    return {
      reply: 'Dạ chào anh/chị ạ. Hẹn gặp lại tại 0.1 Coffee!',
      actions: [
        { type: 'open', url: '/products?category=all', label: 'Xem menu' },
        { type: 'open', url: '/contact', label: 'Liên hệ' }
      ]
    };
  }

  // --- AI-like follow-ups (coreference + preference suggestions) ---
  // Handle "món đó/ly đó/cái đó" etc BEFORE generic price/description parsing.
  if (memory && !ensureChatState(req)?.step && isCorefMessage(m)) {
    const intent = parseCorefIntent(m);

    const mentionedId = memory.lastMentionedProductId ? parseInt(memory.lastMentionedProductId, 10) : 0;
    if (!mentionedId) {
      const list = Array.isArray(memory.lastProducts) ? memory.lastProducts : [];
      if (list.length) {
        return {
          reply: 'Bạn đang nói món số mấy trong danh sách gần nhất ạ? (Ví dụ: “món 2” hoặc “đặt món 2”)',
          actions: list.slice(0, 6).map((it, idx) => ({ type: 'quick', label: `${idx + 1}) ${it.name}`, message: `món ${idx + 1}` }))
        };
      }
      return { reply: 'Mình chưa rõ “món đó” là món nào. Bạn nói tên món hoặc mở menu giúp mình nhé.', actions: [{ type: 'open', url: '/products?category=all', label: 'Mở menu' }] };
    }

    const product = await models.Product.findByPk(mentionedId).catch(() => null);
    if (!product) {
      return { reply: 'Mình không tìm thấy món bạn đang nhắc tới nữa. Bạn mở menu để chọn lại nhé.', actions: [{ type: 'open', url: '/products?category=all', label: 'Mở menu' }] };
    }

    rememberMentionedProduct(req, product);
    const card = toProductCard(product);

    // Cheaper / more expensive / similar suggestions
    if (intent.wantCheaper || intent.wantExpensive || intent.wantSimilar) {
      const basePrice = parseFloat(product.price) || 0;
      let candidates = [];
      if (product.categoryId) {
        candidates = await models.Product.findAll({
          where: { categoryId: product.categoryId, id: { [Op.ne]: product.id } },
          order: [['salesCount', 'DESC'], ['id', 'ASC']],
          limit: 40
        }).catch(() => []);
      } else {
        candidates = await models.Product.findAll({
          where: { id: { [Op.ne]: product.id } },
          order: [['salesCount', 'DESC'], ['id', 'ASC']],
          limit: 60
        }).catch(() => []);
      }

      if (intent.wantSimilar) {
        const picks = (candidates || []).slice(0, 5);
        const cards = picks.map(p => toProductCard(p)).filter(Boolean);
        if (cards.length) rememberProductCards(req, cards);
        return {
          reply: `Món tương tự với ${product.name} mình gợi ý:`,
          actions: [
            { type: 'products', items: cards, title: 'Tương tự' },
            { type: 'products', items: [card], title: 'Món bạn đang xem' },
            { type: 'quick', label: 'Gợi ý thêm', message: 'gợi ý thêm' }
          ]
        };
      }

      const filtered = (candidates || [])
        .map(p => ({ p, price: parseFloat(p.price) || 0 }))
        .filter(x => intent.wantCheaper ? (x.price > 0 && x.price < basePrice) : (x.price > basePrice))
        .sort((a, b) => intent.wantCheaper ? (b.price - a.price) : (a.price - b.price))
        .slice(0, 5)
        .map(x => x.p);

      const cards = filtered.map(p => toProductCard(p)).filter(Boolean);
      if (cards.length) rememberProductCards(req, cards);

      return {
        reply: cards.length
          ? (intent.wantCheaper ? `Món rẻ hơn so với ${product.name}:` : `Món đắt hơn so với ${product.name}:`)
          : (intent.wantCheaper ? `Mình chưa thấy món rẻ hơn ${product.name} trong danh mục này.` : `Mình chưa thấy món đắt hơn ${product.name} trong danh mục này.`),
        actions: [
          ...(cards.length ? [{ type: 'products', items: cards, title: intent.wantCheaper ? 'Rẻ hơn' : 'Đắt hơn' }] : []),
          { type: 'products', items: [card], title: 'Món bạn đang nhắc' },
          { type: 'open', url: '/products/' + product.slug, label: 'Xem chi tiết' }
        ]
      };
    }

    // More suggestions (not necessarily about the mentioned product)
    if (intent.wantMore) {
      const exclude = (Array.isArray(memory.lastProducts) ? memory.lastProducts : []).map(x => x.productId).filter(Boolean);
      const more = await getMoreSuggestions(exclude, 4);
      const cards = (more || []).map(p => toProductCard(p)).filter(Boolean);
      if (cards.length) rememberProductCards(req, cards);
      return {
        reply: cards.length ? 'Ok, mình gợi ý thêm vài món nữa nhé:' : 'Hiện mình chưa có thêm gợi ý. Bạn mở menu để xem thêm nhé.',
        actions: cards.length
          ? [{ type: 'products', items: cards, title: 'Gợi ý thêm' }, { type: 'open', url: '/products?category=all', label: 'Mở menu' }]
          : [{ type: 'open', url: '/products?category=all', label: 'Mở menu' }]
      };
    }

    // Price / description / add-to-cart / order for the mentioned product
    if (intent.isPrice) {
      const info = await buildProductInfoReply(product);
      return {
        reply: `${product.name} có giá ${info ? info.money : formatMoneyVnd(product.price)}.`,
        actions: [
          { type: 'products', items: [card], title: 'Sản phẩm' },
          { type: 'quick', label: 'Đặt món', message: 'đặt món đó' },
          { type: 'quick', label: 'Thêm 1', message: 'thêm món đó' }
        ]
      };
    }

    if (intent.isDesc) {
      const info = await buildProductInfoReply(product);
      return {
        reply: `${product.name}: ${info ? info.flavor : 'Bạn xem mô tả chi tiết ở trang sản phẩm nhé.'}`,
        actions: [
          { type: 'products', items: [card], title: 'Sản phẩm' },
          { type: 'quick', label: 'Giá bao nhiêu?', message: 'giá món đó' },
          { type: 'quick', label: 'Đặt món', message: 'đặt món đó' },
          { type: 'open', url: '/products/' + product.slug, label: 'Xem chi tiết' }
        ]
      };
    }

    if (intent.isAdd) {
      return {
        reply: `Ok! Mình thêm ${intent.qty} × ${product.name} vào giỏ hàng nhé.`,
        actions: [
          { type: 'addToCart', productId: product.id, qty: intent.qty },
          { type: 'open', url: '/cart', label: 'Mở giỏ hàng' }
        ]
      };
    }

    if (intent.isOrder) {
      // Start normal multi-step order flow
      const state = ensureChatState(req);
      const sizes = parseSizesFromProduct(product);
      if (state) {
        state.order = {
          productId: product.id,
          productName: product.name,
          qty: intent.qty,
          allowedSizes: sizes,
          allowedToppings: parseToppingsFromProduct(product)
        };
        if (sizes.length) {
          state.step = 'await_size';
          return {
            reply: `Bạn muốn size nào cho ${product.name}? (${sizes.join('/')} )`,
            actions: sizes.map(s => ({ type: 'quick', label: `Size ${s}`, message: String(s) }))
          };
        }
        state.step = 'await_prefs';
        const prefText = formatPrefsText(prefs);
        const hint = prefText ? ` (Gợi ý: gõ “ok” để dùng khẩu vị cũ: ${prefText})` : '';
        return {
          reply: `Ok ${intent.qty} × ${product.name}. Bạn muốn mức đường (0/30/50/70/100) và đá (nhiều/ít/không) như nào ạ? (Ví dụ: “70 ít đá”)${hint}`,
          actions: [
            { type: 'quick', label: '50% • đá vừa', message: '50 đá vừa' },
            { type: 'quick', label: '70% • ít đá', message: '70 ít đá' },
            { type: 'quick', label: '30% • ít đá', message: '30 ít đá' },
            { type: 'quick', label: '0% • không đá', message: '0 không đá' }
          ]
        };
      }
    }
  }

  const state = ensureChatState(req);
  if (state && typeof state.step === 'string' && state.step) {
    // allow cancelling the flow
    if (/(huy|hủy|cancel|thoat|thoát)\b/.test(m)) {
      clearChatState(req);
      return { reply: 'Ok, mình đã huỷ thao tác đặt món. Bạn muốn làm gì tiếp theo ạ?', actions: [{ type: 'open', url: '/products?category=all', label: 'Mở menu' }] };
    }

    // step: choose size
    if (state.step === 'await_size' && state.order && state.order.productId) {
      const allowed = Array.isArray(state.order.allowedSizes) ? state.order.allowedSizes : [];
      const chosen = allowed.find(s => m.includes(String(s).toLowerCase())) || null;
      if (!chosen) {
        return {
          reply: `Bạn muốn size nào ạ? (${allowed.join('/')} )`,
          actions: allowed.map(s => ({ type: 'quick', label: `Size ${s}`, message: String(s) }))
        };
      }
      state.order.size = String(chosen);
      state.step = 'await_prefs';
      return {
        reply: `Ok size ${chosen}. Bạn muốn mức đường (0/30/50/70/100) và đá (nhiều/ít/không) như nào ạ? (Ví dụ: “70 ít đá”)`,
        actions: [
          { type: 'quick', label: '50% • đá vừa', message: '50 đá vừa' },
          { type: 'quick', label: '70% • ít đá', message: '70 ít đá' },
          { type: 'quick', label: '30% • ít đá', message: '30 ít đá' },
          { type: 'quick', label: '0% • không đá', message: '0 không đá' }
        ]
      };
    }

    // step: choose sugar/ice
    if (state.step === 'await_prefs' && state.order && state.order.productId) {
      const { sugar, ice } = parseSugarAndIce(m);
      // accept 'ok' as default
      const wantsDefault = /^(ok|oke|okay|binh thuong|bth|giu|giữ|giu cu|giữ cũ)$/.test(m);
      const sugarFinal = (sugar === null && wantsDefault) ? (Number.isFinite(prefs?.sugar) ? prefs.sugar : 50) : sugar;
      const iceFinal = (ice === null && wantsDefault) ? (prefs?.ice || 'vừa') : ice;

      if (sugarFinal === null && iceFinal === null) {
        return {
          reply: 'Mình chưa hiểu mức đường/đá. Bạn chọn giúp mình nhé (ví dụ: “70 ít đá” hoặc “0 không đá”).',
          actions: [
            { type: 'quick', label: '50% • đá vừa', message: '50 đá vừa' },
            { type: 'quick', label: '70% • ít đá', message: '70 ít đá' },
            { type: 'quick', label: '30% • ít đá', message: '30 ít đá' },
            { type: 'quick', label: '0% • không đá', message: '0 không đá' }
          ]
        };
      }

      const parts = [];
      if (sugarFinal !== null) parts.push(`Đường ${sugarFinal}%`);
      if (iceFinal) parts.push(`Đá ${iceFinal}`);
      state.order.sweetness = parts.join(' • ');

      // remember preferences for next time
      if (prefs) {
        if (sugarFinal !== null) prefs.sugar = sugarFinal;
        if (iceFinal) prefs.ice = iceFinal;
      }

      state.order.toppings = Array.isArray(state.order.toppings) ? state.order.toppings : [];
      state.step = 'await_toppings';

      const allowedToppings = Array.isArray(state.order.allowedToppings) ? state.order.allowedToppings : [];
      const catalog = await getToppingsCatalogByAllowed(allowedToppings);
      const sug = catalog.slice(0, 5).map(t => ({
        type: 'quick',
        label: `${t.name} (+${formatMoneyVnd(t.price)})`,
        message: `topping: ${t.slug}`
      }));
      sug.push({ type: 'quick', label: 'Không topping', message: 'không topping' });
      sug.push({ type: 'quick', label: 'Xác nhận', message: 'xác nhận' });

      return {
        reply: `Ok! Bạn chọn ${state.order.sweetness}. Bạn muốn thêm topping gì không? (có thể chọn nhiều, xong bấm “Xác nhận”)`,
        actions: [
          { type: 'open', url: '/products?category=all', label: 'Mở menu' },
          { type: 'open', url: '/contact', label: 'Liên hệ' }
        ]
      };
    }

    if (state.step === 'await_toppings' && state.order && state.order.productId) {
      const allowedToppings = Array.isArray(state.order.allowedToppings) ? state.order.allowedToppings : [];
      const catalog = await getToppingsCatalogByAllowed(allowedToppings);
      const intent = parseToppingIntent(m);

      if (intent.kind === 'none' || intent.kind === 'confirm') {
        const toppingsFinal = (intent.kind === 'none') ? [] : (Array.isArray(state.order.toppings) ? state.order.toppings : []);
        state.order.toppings = toppingsFinal;
        state.step = 'await_order_confirm';

        const toppingNames = toppingsFinal.length
          ? toppingsFinal.map(s => (catalog.find(t => t.slug === s) || { name: s }).name)
          : [];
        const toppingText = toppingNames.length ? ` • Topping: ${toppingNames.join(', ')}` : '';
        const prefText = [state.order.sweetness || '', toppingText].filter(Boolean).join('');
        const summary = `${state.order.qty || 1} × ${state.order.productName || 'món của bạn'}${state.order.size ? ` (Size ${state.order.size})` : ''}${prefText ? ` • ${prefText.replace(/^\s*•\s*/, '')}` : ''}`;

        return {
          reply: `Ok! Bạn đã chọn: ${summary}. Bạn muốn xác nhận đặt hàng ngay hay chỉ thêm vào giỏ?`,
          actions: [
            { type: 'quick', label: 'Xác nhận đơn hàng', message: 'xác nhận đơn hàng' },
            { type: 'quick', label: 'Thêm vào giỏ', message: 'thêm vào giỏ' },
            { type: 'quick', label: 'Huỷ', message: 'huỷ' }
          ]
        };
      }

      const pick = resolveToppingPick(intent, catalog);
      if (!pick) {
        const sug = catalog.slice(0, 5).map(t => ({
          type: 'quick',
          label: `${t.name} (+${formatMoneyVnd(t.price)})`,
          message: `topping: ${t.slug}`
        }));
        sug.push({ type: 'quick', label: 'Không topping', message: 'không topping' });
        sug.push({ type: 'quick', label: 'Xác nhận', message: 'xác nhận' });
        return { reply: 'Bạn muốn thêm topping nào ạ? Bạn có thể chọn bằng nút hoặc gõ tên topping.', actions: sug };
      }

      state.order.toppings = Array.isArray(state.order.toppings) ? state.order.toppings : [];
      if (!state.order.toppings.includes(pick.slug)) state.order.toppings.push(pick.slug);

      const picked = state.order.toppings.join(', ');
      const sug = catalog.slice(0, 5).map(t => ({
        type: 'quick',
        label: `${t.name} (+${formatMoneyVnd(t.price)})`,
        message: `topping: ${t.slug}`
      }));
      sug.push({ type: 'quick', label: 'Xác nhận', message: 'xác nhận' });
      sug.push({ type: 'quick', label: 'Không thêm nữa', message: 'xác nhận' });
      return { reply: `Đã chọn topping: ${picked}. Bạn muốn thêm topping khác không?`, actions: sug };
    }

    // step: confirm order now vs add to cart
    if (state.step === 'await_order_confirm' && state.order && state.order.productId) {
      if (/(huy|hủy|cancel|thoat|thoát)\b/.test(m)) {
        clearChatState(req);
        return { reply: 'Ok, mình đã huỷ thao tác đặt hàng. Bạn muốn làm gì tiếp theo ạ?', actions: [{ type: 'open', url: '/products?category=all', label: 'Mở menu' }] };
      }

      const product = await models.Product.findByPk(state.order.productId).catch(() => null);
      if (!product) {
        clearChatState(req);
        return { reply: 'Mình không tìm thấy món đó nữa. Bạn mở menu để chọn lại giúp mình nhé.', actions: [{ type: 'open', url: '/products?category=all', label: 'Mở menu' }] };
      }

      // If user wants to add to cart instead
      if (isAddToCartInsteadMessage(m)) {
        const commerceMode = getCommerceMode(cfg);
        if (commerceMode === 'suggest_only') {
          clearChatState(req);
          return {
            reply: 'Hiện mình chỉ hỗ trợ gợi ý món và hướng dẫn đặt hàng. Bạn vào menu để thêm món vào giỏ nhé.',
            actions: [
              { type: 'open', url: '/products?category=all', label: 'Mở menu' },
              { type: 'open', url: '/cart', label: 'Mở giỏ hàng' }
            ]
          };
        }
        const payload = {
          type: 'addToCart',
          productId: state.order.productId,
          qty: state.order.qty || 1,
          size: state.order.size || '',
          sweetness: state.order.sweetness || '',
          toppings: Array.isArray(state.order.toppings) ? state.order.toppings : []
        };
        clearChatState(req);
        return {
          reply: 'Ok! Mình đã thêm vào giỏ hàng cho bạn.',
          actions: [payload, { type: 'open', url: '/cart', label: 'Mở giỏ hàng' }]
        };
      }

      // Confirm order now
      if (!isConfirmOrderMessage(m) && !/^(ok|oke|okay|xac nhan|xác nhận)$/.test(m)) {
        return {
          reply: 'Bạn muốn “Xác nhận đơn hàng” hay “Thêm vào giỏ” ạ?',
          actions: [
            { type: 'quick', label: 'Xác nhận đơn hàng', message: 'xác nhận đơn hàng' },
            { type: 'quick', label: 'Thêm vào giỏ', message: 'thêm vào giỏ' }
          ]
        };
      }

      if (!req.session || !req.session.user) {
        clearChatState(req);
        return {
          reply: 'Để đặt hàng trực tiếp qua chatbot, bạn cần đăng nhập trước nhé.',
          actions: [
            { type: 'open', url: '/auth/login', label: 'Đăng nhập' },
            { type: 'open', url: '/cart', label: 'Mở giỏ hàng' }
          ]
        };
      }

      // scope gate: allow order creation only if enabled
      const commerceMode = getCommerceMode(cfg);
      if (commerceMode !== 'create_order') {
        const payload = {
          type: 'addToCart',
          productId: state.order.productId,
          qty: state.order.qty || 1,
          size: state.order.size || '',
          sweetness: state.order.sweetness || '',
          toppings: Array.isArray(state.order.toppings) ? state.order.toppings : []
        };
        clearChatState(req);
        if (commerceMode === 'suggest_only') {
          return {
            reply: 'Hiện mình chỉ hỗ trợ gợi ý món và hướng dẫn đặt hàng. Bạn vào menu/giỏ hàng để đặt giúp mình nhé.',
            actions: [
              { type: 'open', url: '/products?category=all', label: 'Mở menu' },
              { type: 'open', url: '/cart', label: 'Mở giỏ hàng / Checkout' }
            ]
          };
        }
        return {
          reply: 'Mình chưa chốt đơn trực tiếp qua chatbot. Mình đã thêm vào giỏ để anh/chị checkout nhé.',
          actions: [payload, { type: 'open', url: '/cart', label: 'Mở giỏ hàng / Checkout' }]
        };
      }

      const toppingMap = await getToppingsPriceMap();
      const toppings = Array.isArray(state.order.toppings) ? state.order.toppings : [];
      const toppingsTotal = calcToppingsTotal(toppings, toppingMap);
      const unitBase = parseFloat(product.price) || 0;
      const unitPrice = unitBase + toppingsTotal;
      const qty = Math.max(1, Math.min(parseInt(state.order.qty || 1, 10) || 1, 50));
      const total = unitPrice * qty;

      const user = await models.User.findByPk(req.session.user.id).catch(() => null);
      const address = user && user.address ? String(user.address) : '';
      const phone = user && user.phone ? String(user.phone) : '';

      const order = await models.Order.create({
        userId: req.session.user.id,
        totalAmount: total,
        status: 'pending',
        address,
        phone
      }).catch(() => null);

      if (!order) {
        clearChatState(req);
        return { reply: 'Mình chưa tạo được đơn hàng. Bạn thử lại giúp mình nhé.', actions: [{ type: 'open', url: '/cart', label: 'Mở giỏ hàng' }] };
      }

      await models.OrderItem.create({
        orderId: order.id,
        productId: product.id,
        quantity: qty,
        unitPrice,
        subtotal: total,
        size: state.order.size || null,
        toppings: JSON.stringify(toppings || []),
        sweetness: state.order.sweetness || null
      }).catch(() => null);

      try {
        await models.Product.increment({ salesCount: qty }, { where: { id: product.id } });
      } catch (e) {
        // ignore
      }

      scheduleOrderStatusUpdates(order.id);
      clearChatState(req);

      const summary = `${qty} × ${product.name}${state.order.size ? ` (Size ${state.order.size})` : ''}`;
      return {
        reply: `✅ Đã nhận đơn #${order.id}: ${summary}. Tổng: ${formatMoneyVnd(total)}. Mình sẽ cập nhật trạng thái cho bạn nhé.`,
        actions: [
          {
            type: 'orderStatus',
            orderId: order.id,
            steps: [
              { text: `Trạng thái đơn #${order.id}: Đã nhận`, delayMs: 600 },
              { text: `Trạng thái đơn #${order.id}: Đang pha`, delayMs: 10_000 },
              { text: `Trạng thái đơn #${order.id}: Hoàn thành`, delayMs: 25_000 }
            ]
          },
          { type: 'open', url: '/account/orders', label: 'Xem đơn hàng' }
        ]
      };
    }
  }

  // cart summary: "giỏ hàng có gì", "giỏ hàng bao nhiêu"
  if (/(gio\s*hang\s*(co\s*gi|c[oó]\s*gi|bao\s*nhieu|bao\s*nhi[eê]u)|gi[oỏ]\s*h[aà]ng\s*(c[oó]\s*gi|bao\s*nhi[eê]u))/.test(m)) {
    const snap = await getCartSnapshot(req);
    if (!snap.count) {
      return {
        reply: 'Giỏ hàng của bạn đang trống. Bạn muốn mình gợi ý vài món không?',
        actions: [
          { type: 'quick', label: 'Gợi ý món', message: 'gợi ý' },
          { type: 'open', url: '/products?category=all', label: 'Mở menu' }
        ]
      };
    }
    const lines = snap.items.slice(0, 6).map((it, idx) => {
      const v = it.variantText ? ` (${it.variantText})` : '';
      return `${idx + 1}) ${it.qty} × ${it.name}${v} = ${formatMoneyVnd(it.subtotal)}`;
    });
    const more = snap.items.length > 6 ? `\n+${snap.items.length - 6} món khác…` : '';
    return {
      reply: `Giỏ hàng của bạn có ${snap.count} món:\n${lines.join('\n')}${more}\nTổng: ${formatMoneyVnd(snap.total)}.`,
      actions: [
        { type: 'open', url: '/cart', label: 'Mở giỏ hàng' },
        { type: 'quick', label: 'Xoá giỏ hàng', message: 'xoá giỏ hàng' },
        { type: 'quick', label: 'Thanh toán', message: 'thanh toán' }
      ]
    };
  }

  // pick product by index from last shown cards: "món 2", "đặt món 2", "giá món 2", "thêm món 2"
  if (memory && Array.isArray(memory.lastProducts) && memory.lastProducts.length) {
    const byIndexOrder = parseOrderByIndex(m);
    if (byIndexOrder && byIndexOrder.index) {
      const picked = resolveMemoryProduct(memory, byIndexOrder.index);
      if (picked) {
        const product = await models.Product.findByPk(picked.productId).catch(() => null);
        if (!product) {
          return { reply: 'Mình không tìm thấy món đó nữa. Bạn mở menu để chọn lại giúp mình nhé.', actions: [{ type: 'open', url: '/products?category=all', label: 'Mở menu' }] };
        }

        rememberMentionedProduct(req, product);
        // quick add-to-cart
        if (byIndexOrder.verb === 'them') {
          return {
            reply: `Ok! Mình thêm ${byIndexOrder.qty} × ${product.name} vào giỏ hàng nhé.`,
            actions: [
              { type: 'addToCart', productId: product.id, qty: byIndexOrder.qty },
              { type: 'open', url: '/cart', label: 'Mở giỏ hàng' }
            ]
          };
        }

        // start the same multi-step order flow, but accept size/prefs in the same message if present
        const qty = Math.max(1, Math.min(byIndexOrder.qty || 1, 50));
        const sizes = parseSizesFromProduct(product);
        if (state) {
          state.order = {
            productId: product.id,
            productName: product.name,
            qty,
            allowedSizes: sizes,
            allowedToppings: parseToppingsFromProduct(product)
          };

          if (sizes.length) {
            const chosen = sizes.find(s => m.includes(String(s).toLowerCase())) || null;
            if (!chosen) {
              state.step = 'await_size';
              return {
                reply: `Bạn muốn size nào cho ${product.name}? (${sizes.join('/')} )`,
                actions: sizes.map(s => ({ type: 'quick', label: `Size ${s}`, message: String(s) }))
              };
            }
            state.order.size = String(chosen);
          }

          const { sugar, ice } = parseSugarAndIce(m);
          if (sugar !== null || ice !== null) {
            const parts = [];
            if (sugar !== null) parts.push(`Đường ${sugar}%`);
            if (ice) parts.push(`Đá ${ice}`);
            state.order.sweetness = parts.join(' • ');
            if (prefs) {
              if (sugar !== null) prefs.sugar = sugar;
              if (ice) prefs.ice = ice;
            }
            state.order.toppings = [];
            state.step = 'await_toppings';
            const catalog = await getToppingsCatalogByAllowed(state.order.allowedToppings);
            const sug = catalog.slice(0, 5).map(t => ({
              type: 'quick',
              label: `${t.name} (+${formatMoneyVnd(t.price)})`,
              message: `topping: ${t.slug}`
            }));
            sug.push({ type: 'quick', label: 'Không topping', message: 'không topping' });
            sug.push({ type: 'quick', label: 'Xác nhận', message: 'xác nhận' });
            return {
              reply: `Ok ${qty} × ${product.name}${state.order.size ? ` (Size ${state.order.size})` : ''}. Bạn muốn thêm topping gì không?`,
              actions: sug
            };
          }

          state.step = 'await_prefs';
          const prefText = formatPrefsText(prefs);
          const hint = prefText ? ` (Gợi ý: gõ “ok” để dùng khẩu vị cũ: ${prefText})` : '';
          return {
            reply: `Ok ${qty} × ${product.name}${state.order.size ? ` (Size ${state.order.size})` : ''}. Bạn muốn mức đường (0/30/50/70/100) và đá (nhiều/ít/không) như nào ạ? (Ví dụ: “70 ít đá”)${hint}`,
            actions: [
              { type: 'quick', label: '50% • đá vừa', message: '50 đá vừa' },
              { type: 'quick', label: '70% • ít đá', message: '70 ít đá' },
              { type: 'quick', label: '30% • ít đá', message: '30 ít đá' },
              { type: 'quick', label: '0% • không đá', message: '0 không đá' }
            ]
          };
        }

        // fallback: just add to cart
        actions.push({ type: 'addToCart', productId: product.id, qty });
        actions.push({ type: 'open', url: '/cart', label: 'Mở giỏ hàng' });
        return { reply: `Ok! Mình sẽ thêm ${qty} × ${product.name} vào giỏ hàng cho bạn.`, actions };
      }
    }

    const sel = parseIndexSelection(m);
    if (sel && sel.index) {
      const picked = resolveMemoryProduct(memory, sel.index);
      if (picked) {
        const product = await models.Product.findByPk(picked.productId).catch(() => null);
        if (product) {
          rememberMentionedProduct(req, product);
          const card = toProductCard(product);
          // Do not overwrite the last shown list when a user selects a single item.

          // direct price / description queries by index
          if (/(\bgia\b|giá|bao nhieu|bao nhiêu|bao nhieu tien|bao nhiêu tiền)/.test(m)) {
            const info = await buildProductInfoReply(product);
            return {
              reply: `${product.name} có giá ${info ? info.money : formatMoneyVnd(product.price)}.`,
              actions: [
                { type: 'products', items: [card], title: 'Sản phẩm' },
                { type: 'quick', label: 'Đặt món', message: `đặt món ${sel.index}` },
                { type: 'quick', label: 'Thêm 1', message: `thêm món ${sel.index}` },
                { type: 'open', url: '/products/' + product.slug, label: 'Xem chi tiết' }
              ]
            };
          }
          if (/(mo ta|mô tả|vi|vị|ngot|ngọt|dang|đắng|beo|béo)/.test(m)) {
            const info = await buildProductInfoReply(product);
            return {
              reply: `${product.name}: ${info ? info.flavor : 'Bạn xem mô tả chi tiết ở trang sản phẩm nhé.'}`,
              actions: [
                { type: 'products', items: [card], title: 'Sản phẩm' },
                { type: 'quick', label: 'Giá bao nhiêu?', message: `giá món ${sel.index}` },
                { type: 'quick', label: 'Đặt món', message: `đặt món ${sel.index}` },
                { type: 'open', url: '/products/' + product.slug, label: 'Xem chi tiết' }
              ]
            };
          }

          return {
            reply: `Bạn muốn làm gì với “${product.name}” (món ${sel.index})?`,
            actions: [
              { type: 'products', items: [card], title: 'Sản phẩm' },
              { type: 'quick', label: 'Thêm 1', message: `thêm món ${sel.index}` },
              { type: 'quick', label: 'Giá bao nhiêu?', message: `giá món ${sel.index}` },
              { type: 'quick', label: 'Đặt món', message: `đặt món ${sel.index}` },
              { type: 'open', url: '/products/' + product.slug, label: 'Xem chi tiết' }
            ]
          };
        }
      }
    }
  }

  // greetings
  if (!m || /^(hi|hello|helo|xin chao|xinchao|chao|chào|alo|hey)\b/.test(m)) {
    return {
      reply: cfg.introText,
      actions: [
        { type: 'open', url: '/products?category=all', label: 'Xem menu' },
        { type: 'open', url: '/cart', label: 'Mở giỏ hàng' },
        { type: 'open', url: '/contact', label: 'Liên hệ' },
        { type: 'quick', label: 'Giờ mở cửa', message: 'giờ mở cửa' },
        { type: 'quick', label: 'Địa chỉ', message: 'địa chỉ' }
      ]
    };
  }

  // utilities
  if (/(xem\s*gio|xem\s*giỏ|gio\s*hang|giỏ\s*hàng)\b/.test(m)) {
    return {
      reply: 'Mình mở giỏ hàng cho bạn nhé.',
      actions: [
        { type: 'open', url: '/cart', label: 'Mở giỏ hàng' },
        { type: 'quick', label: 'Xoá giỏ hàng', message: 'xoá giỏ hàng' }
      ]
    };
  }

  if (/(thanh\s*toan|thanh toán|checkout|dat\s*hang|đặt\s*hàng)\b/.test(m)) {
    return {
      reply: 'Để thanh toán, bạn vào Giỏ hàng → kiểm tra số lượng → nhập địa chỉ & số điện thoại rồi bấm Checkout.',
      actions: [
        { type: 'open', url: '/cart', label: 'Mở giỏ hàng / Checkout' }
      ]
    };
  }

  if (/((trang\s*thai|trạng\s*thái)\s*(don|đơn)|don\s*hang\s*cua\s*toi|đơn\s*hàng\s*của\s*tôi|xem\s*don|xem\s*đơn)/.test(m)) {
    if (!req.session || !req.session.user) {
      return { reply: 'Bạn đăng nhập để xem trạng thái đơn hàng nhé.', actions: [{ type: 'open', url: '/auth/login', label: 'Đăng nhập' }] };
    }
    return { reply: 'Mình mở danh sách đơn hàng của bạn nhé.', actions: [{ type: 'open', url: '/account/orders', label: 'Xem đơn hàng' }] };
  }

  if (/(xoa\s*gio|xoá\s*giỏ|clear\s*cart|reset\s*cart)\b/.test(m)) {
    return {
      reply: 'Ok, mình sẽ xoá toàn bộ giỏ hàng của bạn.',
      actions: [
        { type: 'clearCart' },
        { type: 'open', url: '/cart', label: 'Mở giỏ hàng' }
      ]
    };
  }

  // hours
  if (/(gio mo cua|mo cua|dong cua|mở cửa|đóng cửa|giờ)/.test(m)) {
    return { reply: cfg.hoursText, actions };
  }

  // intro
  if (/(gioi thieu|giới thiệu|ve quan|về quán|coffee shop la gi|bạn là ai)/.test(m)) {
    actions.push({ type: 'open', url: '/products?category=all', label: 'Mở menu' });
    return { reply: cfg.introText, actions };
  }

  // directions / distance
  if (/(khoang cach|khoảng cách|bao xa|chi\s*duong|chỉ\s*đường|duong\s*di|đường\s*đi|dan\s*duong|dẫn\s*đường|ban\s*do|bản\s*đồ|google\s*map|maps)/.test(m)) {
    const addr = cfg && cfg.addressText ? String(cfg.addressText) : '120 Yên Lãng';
    const query = encodeURIComponent(addr.replace(/^Bạn\s*ghé\s*quán\s*tại:\s*/i, '').trim());
    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${query}`;
    actions.push({ type: 'open', url: mapsUrl, label: 'Mở Google Maps' });
    actions.push({ type: 'open', url: '/contact', label: 'Trang liên hệ' });
    return {
      reply: `Quán ở ${addr}. Anh/chị đang ở khu vực/điểm xuất phát nào để mình ước tính khoảng cách giúp ạ? (Có thể bấm “Mở Google Maps” để xem đường đi nhanh.)`,
      actions
    };
  }

  // address / contact (no maps)
  if (/(dia chi|địa chỉ|o dau|ở đâu)/.test(m)) {
    actions.push({ type: 'open', url: '/contact', label: 'Mở trang liên hệ' });
    return { reply: cfg.addressText, actions };
  }
  if (/(lien he|liên hệ|hotline|so dien thoai|số điện thoại|facebook|zalo)/.test(m)) {
    actions.push({ type: 'open', url: '/contact', label: 'Mở trang liên hệ' });
    return { reply: cfg.phoneText, actions };
  }

  // wifi / seating
  if (/(wifi|wi\-?fi|mat khau wifi|mật khẩu wifi)/.test(m)) {
    return { reply: cfg.wifiText, actions: [{ type: 'open', url: '/contact', label: 'Liên hệ' }] };
  }
  if (/(cho\s*ngoi|chỗ\s*ngồi|ngo[iò]i\s*lam\s*viec|ngồi\s*làm\s*việc|hoc\s*bai|học\s*bài)/.test(m)) {
    return { reply: cfg.seatingText, actions: [{ type: 'open', url: '/products?category=all', label: 'Xem menu' }] };
  }

  // ordering
  const multi = parseMultiOrder(m);
  if (multi && Array.isArray(multi.items) && multi.items.length >= 2) {
    const picks = [];
    const missing = [];
    const ambiguous = [];

    for (const it of multi.items.slice(0, 6)) {
      const termNorm = normalize(it.term);
      if (!termNorm || termNorm.length < 2) {
        missing.push({ term: it.term, qty: it.qty });
        continue;
      }
      const candidates = await findProductsByTerm(termNorm);
      const scored = (candidates || [])
        .map(p => ({ p, score: scoreProductMatch(termNorm, p) }))
        .filter(x => x.score >= 400)
        .sort((a, b) => b.score - a.score);

      if (!scored.length) {
        missing.push({ term: it.term, qty: it.qty });
        continue;
      }

      if (scored.length >= 2 && (scored[0].score - scored[1].score) < 80) {
        ambiguous.push({ term: it.term, qty: it.qty, options: scored.slice(0, 3).map(x => toProductCard(x.p)).filter(Boolean) });
        continue;
      }

      picks.push({ qty: it.qty, product: scored[0].p });
    }

    if (ambiguous.length) {
      const outActions = [];
      for (const a of ambiguous.slice(0, 3)) {
        if (a.options && a.options.length) {
          outActions.push({ type: 'products', items: a.options, title: `Chọn đúng món cho: ${stripDiacritics(a.term).slice(0, 60)}` });
        }
      }
      outActions.push({ type: 'open', url: '/products?category=all', label: 'Mở menu' });
      return {
        reply: 'Mình thấy vài món khá giống nhau. Bạn bấm “Xem” hoặc “Thêm 1” đúng món giúp mình nhé, rồi nhắn tiếp phần còn lại nếu cần.',
        actions: outActions
      };
    }

    if (!picks.length) {
      actions.push({ type: 'open', url: '/products?category=all', label: 'Mở menu' });
      return { reply: 'Mình chưa tìm thấy món nào trong danh sách bạn gửi. Bạn thử gõ gần đúng tên món, hoặc mở menu để chọn nhé.', actions };
    }

    for (const x of picks) {
      rememberMentionedProduct(req, x.product);
      actions.push({ type: 'addToCart', productId: x.product.id, qty: x.qty });
    }

    actions.push({ type: 'open', url: '/cart', label: 'Mở giỏ hàng' });

    const summary = picks
      .slice(0, 6)
      .map(x => `${x.qty} × ${x.product.name}`)
      .join(', ');

    const missingText = missing.length
      ? `\nMình chưa thấy: ${missing.slice(0, 3).map(x => stripDiacritics(x.term).trim()).filter(Boolean).join(', ')}. Bạn gõ lại tên món giúp mình nhé.`
      : '';

    return {
      reply: `Ok! Mình đã thêm vào giỏ: ${summary}.${missingText}`,
      actions
    };
  }

  const order = parseOrder(m);
  if (order && order.term) {
    const qty = Math.max(1, Math.min(order.qty || 1, 50));
    const termNorm = normalize(order.term);
    const candidates = await findProductsByTerm(termNorm);
    const scored = (candidates || [])
      .map(p => ({ p, score: scoreProductMatch(termNorm, p) }))
      .filter(x => x.score >= 400)
      .sort((a, b) => b.score - a.score);
    const product = scored.length ? scored[0].p : null;

    if (!product) {
      actions.push({ type: 'open', url: '/products?category=all', label: 'Tìm trong menu' });
      return { reply: `Mình chưa tìm thấy món "${stripDiacritics(order.term).trim()}". Bạn thử gõ gần đúng tên món, hoặc mở menu để chọn nhé.`, actions };
    }

    rememberMentionedProduct(req, product);

    // If multiple close matches, offer disambiguation
    if (scored.length >= 2 && (scored[0].score - scored[1].score) < 80) {
      const picks = scored.slice(0, 3).map(x => toProductCard(x.p)).filter(Boolean);
      rememberProductCards(req, picks);
      actions.push({ type: 'products', items: picks, title: 'Bạn muốn món nào?' });
      return {
        reply: 'Mình tìm thấy vài món gần giống. Bạn chọn giúp mình nhé (bấm “Thêm 1” hoặc “Xem”).',
        actions
      };
    }

    // multi-step flow: ask for size if available, then sugar/ice
    if (state) {
      const sizes = parseSizesFromProduct(product);
      state.order = {
        productId: product.id,
        productName: product.name,
        qty,
        allowedSizes: sizes,
        allowedToppings: parseToppingsFromProduct(product)
      };
      if (sizes.length) {
        state.step = 'await_size';
        return {
          reply: `Bạn muốn size nào cho ${product.name}? (${sizes.join('/')} )`,
          actions: sizes.map(s => ({ type: 'quick', label: `Size ${s}`, message: String(s) }))
        };
      }
      state.step = 'await_prefs';
      const prefText = formatPrefsText(prefs);
      const hint = prefText ? ` (Gợi ý: gõ “ok” để dùng khẩu vị cũ: ${prefText})` : '';
      return {
        reply: `Ok ${qty} × ${product.name}. Bạn muốn mức đường (0/30/50/70/100) và đá (nhiều/ít/không) như nào ạ? (Ví dụ: “70 ít đá”)${hint}`,
        actions: [
          { type: 'quick', label: '50% • đá vừa', message: '50 đá vừa' },
          { type: 'quick', label: '70% • ít đá', message: '70 ít đá' },
          { type: 'quick', label: '30% • ít đá', message: '30 ít đá' },
          { type: 'quick', label: '0% • không đá', message: '0 không đá' }
        ]
      };
    }

    actions.push({ type: 'addToCart', productId: product.id, qty });
    actions.push({ type: 'open', url: '/cart', label: 'Mở giỏ hàng' });
    return { reply: `Ok! Mình sẽ thêm ${qty} × ${product.name} vào giỏ hàng cho bạn.`, actions };
  }

  if (/(dat hang|đặt hàng|mua hang|thanh toan|checkout|gio hang|giỏ hàng)/.test(m)) {
    actions.push({ type: 'open', url: '/products?category=all', label: 'Mở menu' });
    actions.push({ type: 'open', url: '/cart', label: 'Mở giỏ hàng' });
    return { reply: 'Bạn muốn đặt món nào ạ? Bạn có thể gõ: “đặt 2 cà phê đen”.', actions };
  }

  // shipping
  if (/(giao|ship|van chuyen|vận chuyển|phi giao|phí giao)/.test(m)) {
    actions.push({ type: 'open', url: '/cart', label: 'Mở giỏ hàng' });
    return { reply: 'Website hỗ trợ đặt hàng và ghi chú địa chỉ/điện thoại khi checkout. Phí giao (nếu có) sẽ được xác nhận khi liên hệ.', actions };
  }

  // promotions
  if (/(khuyen mai|khuyến mãi|voucher|giam gia|giảm giá|uu dai|ưu đãi)/.test(m)) {
    return { reply: cfg.promoText, actions: [{ type: 'open', url: '/news', label: 'Xem tin tức' }] };
  }

  // FAQ knowledge base (general questions)
  if (cfg.faqItems && cfg.faqItems.length) {
    if (/^(faq|help|giup|giúp|hoi dap|hỏi đáp)$/.test(m)) {
      const picks = cfg.faqItems.slice(0, 6);
      return {
        reply: 'Bạn muốn hỏi nhanh về mục nào ạ? (Bạn cũng có thể gõ tự nhiên như “phí ship”, “cách đặt hàng”, …)',
        actions: picks.map(it => ({ type: 'quick', label: it.question, message: it.question }))
      };
    }

    const hit = matchFaq(m, cfg.faqItems);
    if (hit && hit.kind === 'answer') {
      const a = filterFaqActions(hit.item.actions);
      return { reply: hit.item.answer, actions: a };
    }
    if (hit && hit.kind === 'clarify') {
      return {
        reply: 'Mình chưa chắc bạn đang hỏi mục nào. Bạn chọn giúp mình nhé:',
        actions: hit.items.map(it => ({ type: 'quick', label: it.question, message: it.question }))
      };
    }
  }

  // price query: "giá <món>", "<món> bao nhiêu", "bao nhieu tien"
  if (/(\bgia\b|giá|bao nhieu|bao nhiêu|bao nhieu tien|bao nhiêu tiền)/.test(m)) {
    const explicit = parseNamedQuery(m, ['gia', 'giá', 'price']);
    const termRaw = explicit || m
      .replace(/\b(gia|giá|price)\b/g, '')
      .replace(/\b(bao nhieu|bao nhiêu|bao nhieu tien|bao nhiêu tiền)\b/g, '')
      .trim();
    const termNorm = normalize(termRaw);
    if (termNorm && termNorm.length >= 2) {
      const candidates = await findProductsByTerm(termNorm);
      const scored = (candidates || [])
        .map(p => ({ p, score: scoreProductMatch(termNorm, p) }))
        .filter(x => x.score >= 420)
        .sort((a, b) => b.score - a.score);
      const product = scored.length ? scored[0].p : null;
      if (product) {
        const info = await buildProductInfoReply(product);
        rememberProductCards(req, [toProductCard(product)]);
        actions.push({ type: 'products', items: [toProductCard(product)], title: 'Sản phẩm' });
        return {
          reply: `${product.name} có giá ${info ? info.money : formatMoneyVnd(product.price)}.`,
          actions
        };
      }
    }
  }

  // description/taste query: "mô tả <món>", "vị <món>", "ngọt/đắng/béo <món>"
  if (/(mo ta|mô tả|vi|vị|ngot|ngọt|dang|đắng|beo|béo)/.test(m)) {
    const explicit = parseNamedQuery(m, ['mo ta', 'mô tả', 'vi', 'vị']);
    const termRaw = explicit || m
      .replace(/\b(mo ta|mô tả|vi|vị)\b/g, '')
      .replace(/\b(ngot|ngọt|dang|đắng|beo|béo)\b/g, '')
      .trim();
    const termNorm = normalize(termRaw);
    if (termNorm && termNorm.length >= 2) {
      const candidates = await findProductsByTerm(termNorm);
      const scored = (candidates || [])
        .map(p => ({ p, score: scoreProductMatch(termNorm, p) }))
        .filter(x => x.score >= 420)
        .sort((a, b) => b.score - a.score);
      const product = scored.length ? scored[0].p : null;
      if (product) {
        const info = await buildProductInfoReply(product);
        rememberProductCards(req, [toProductCard(product)]);
        actions.push({ type: 'products', items: [toProductCard(product)], title: 'Sản phẩm' });
        actions.push({ type: 'quick', label: 'Giá bao nhiêu?', message: 'giá ' + product.name });
        return {
          reply: `${product.name}: ${info ? info.flavor : 'Bạn xem mô tả chi tiết ở trang sản phẩm nhé.'}`,
          actions
        };
      }
    }
  }

  // suggestions
  if (/(goi y|gợi ý|uống gì|uong gi|recommend|suggest)/.test(m)) {
        // preference: "ít ngọt" / "không cafe"
        const wantLessSweet = /(it\s*ngot|ít\s*ngọt|giam\s*ngot|giảm\s*ngọt|healthy|detox)/.test(m);
        const wantNoCoffee = /(khong\s*cafe|không\s*cafe|khong\s*ca\s*phe|không\s*cà\s*phê|no\s*caffeine|khong\s*caffein|không\s*caffein)/.test(m);
        if (wantLessSweet || wantNoCoffee) {
          const candidateSlugs = wantLessSweet
            ? ['healthy', 'sua-chua']
            : ['sua-chua', 'healthy', 'do-nuong', 'do-an-vat'];
          const cats = await models.Category.findAll({ where: { slug: { [Op.in]: candidateSlugs } } }).catch(() => []);
          const catIds = (cats || []).map(c => c.id).filter(Boolean);
          const prods = catIds.length
            ? await models.Product.findAll({ where: { categoryId: { [Op.in]: catIds } }, order: [['salesCount', 'DESC'], ['id', 'ASC']], limit: 6 }).catch(() => [])
            : [];
          if (prods && prods.length) {
            const cards = prods.slice(0, 5).map(p => toProductCard(p)).filter(Boolean);
            rememberProductCards(req, cards);
            return {
              reply: wantLessSweet
                ? 'Gợi ý vài món “ít ngọt/healthy” cho bạn:'
                : 'Gợi ý vài món không thiên về cà phê (dễ uống):',
              actions: [
                { type: 'products', items: cards, title: 'Gợi ý theo khẩu vị' },
                { type: 'open', url: '/products?category=all', label: 'Mở menu' }
              ]
            };
          }
        }
    if (!cfg.enableSuggestions) {
      actions.push({ type: 'open', url: '/products?category=all', label: 'Mở menu' });
      return { reply: 'Hiện tại tính năng gợi ý đang tạm tắt. Bạn mở menu để chọn món nhé.', actions };
    }

    // choose suggestion mode
    const hour = new Date().getHours();
    const weatherHot = /(nong|nóng|nang|nắng|oi|oi b[aư]c)/.test(m);
    const weatherCold = /(lanh|lạnh|troi lanh|trời lạnh|mua|mưa|ret|rét)/.test(m);
    const wantBestSeller = /(ban\s*chay|bán\s*chạy|best\s*seller|trend|xu\s*huong|xu hướng)/.test(m);
    const wantByPrefs = /(so\s*thich|sở\s*thích|theo\s*so\s*thich|theo\s*sở\s*thích|like)/.test(m);

    if (wantBestSeller) {
      const tops = await getTopProducts(5);
      const cards = tops.map(p => toProductCard(p)).filter(Boolean);
      rememberProductCards(req, cards);
      return {
        reply: 'Xu hướng bán chạy hiện tại:',
        actions: [
          { type: 'products', items: cards, title: 'Bán chạy' },
          { type: 'open', url: '/products?category=all', label: 'Xem toàn bộ menu' }
        ]
      };
    }

    // preference-based: if user has ordered/browsed before, try that category
    if (wantByPrefs && prefs && prefs.lastCategorySlug) {
      const cat = await getCategoryBySlug(prefs.lastCategorySlug);
      const prods = cat
        ? await models.Product.findAll({ where: { categoryId: cat.id }, order: [['salesCount', 'DESC'], ['id', 'ASC']], limit: 5 }).catch(() => [])
        : [];
      if (prods && prods.length) {
        rememberProductCards(req, prods.map(p => toProductCard(p)).filter(Boolean));
        return {
          reply: `Gợi ý theo sở thích của bạn (mục ${cat.name}):`,
          actions: [
            { type: 'products', items: prods.map(p => toProductCard(p)).filter(Boolean), title: cat.name },
            { type: 'open', url: `/products?category=${encodeURIComponent(cat.slug)}`, label: `Mở ${cat.name}` }
          ]
        };
      }
    }

    const preferCold = weatherHot || (!weatherCold && (hour >= 10 && hour <= 17));
    const catSlug = weatherCold ? 'do-uong-nong' : (preferCold ? 'tra' : 'do-uong-nong');
    const cat = await models.Category.findOne({ where: { slug: catSlug } }).catch(() => null);
    let picks = [];
    if (cat) {
      picks = await models.Product.findAll({ where: { categoryId: cat.id }, order: [['salesCount', 'DESC'], ['id', 'ASC']], limit: 4 }).catch(() => []);
    }
    if (!picks.length) {
      picks = await models.Product.findAll({ order: [['isFeatured', 'DESC'], ['salesCount', 'DESC'], ['id', 'ASC']], limit: 4 }).catch(() => []);
    }
    const cards = picks.map(p => toProductCard(p)).filter(Boolean);
    rememberProductCards(req, cards);
    actions.push({ type: 'products', items: cards, title: 'Gợi ý cho bạn' });
    actions.push({ type: 'open', url: '/products?category=all', label: 'Mở menu' });
    return { reply: 'Gợi ý cho bạn vài món nhé (bấm “Thêm 1” để thêm nhanh).', actions };
  }

  // top sellers
  if (/(ban\s*chay|bán\s*chạy|best\s*seller|top\s*ban\s*chay|ph[oô]\s*bi[eế]n|n[oô]\s*i\s*b[aạ]t)\b/.test(m)) {
    const tops = await getTopProducts(5);
    const cards = tops.map(p => toProductCard(p)).filter(Boolean);
    rememberProductCards(req, cards);
    return {
      reply: 'Đây là vài món bán chạy của quán:',
      actions: [
        { type: 'products', items: cards, title: 'Bán chạy' },
        { type: 'open', url: '/products?category=all', label: 'Xem toàn bộ menu' }
      ]
    };
  }

  // menu browsing by category keyword
  if (/(menu|danh muc|danh mục|xem menu|xem mon|xem món)/.test(m)) {
    // quick category shortcuts
    return {
      reply: 'Bạn muốn xem menu theo danh mục nào ạ?',
      actions: [
        { type: 'quick', label: 'Cà phê', message: 'menu cà phê' },
        { type: 'quick', label: 'Trà sữa', message: 'menu trà sữa' },
        { type: 'quick', label: 'Trà', message: 'menu trà' },
        { type: 'quick', label: 'Matcha', message: 'menu matcha' },
        { type: 'quick', label: 'Đồ uống nóng', message: 'menu đồ uống nóng' },
        { type: 'quick', label: 'Bánh / đồ nướng', message: 'menu bánh' },
        { type: 'quick', label: 'Đồ ăn vặt', message: 'menu ăn vặt' },
        { type: 'open', url: '/products?category=all', label: 'Mở toàn bộ menu' }
      ]
    };
  }

  const detectedSlug = detectCategorySlug(m);
  if (detectedSlug) {
    const cat = await models.Category.findOne({ where: { slug: detectedSlug } }).catch(() => null);
    if (cat) {
      const prods = await models.Product.findAll({ where: { categoryId: cat.id }, order: [['salesCount', 'DESC'], ['id', 'ASC']], limit: 6 }).catch(() => []);
      actions.push({ type: 'open', url: `/products?category=${encodeURIComponent(detectedSlug)}`, label: `Mở ${cat.name}` });
      // remember preference
      if (prefs) prefs.lastCategorySlug = detectedSlug;
      if (!prods.length) {
        return { reply: `Mục ${cat.name} hiện chưa có món. Bạn thử xem mục khác nhé.`, actions };
      }
      const cards = prods.slice(0, 5).map(p => toProductCard(p)).filter(Boolean);
      rememberProductCards(req, cards);
      actions.unshift({ type: 'products', items: cards, title: cat.name });
      return { reply: `Menu ${cat.name} (giá hiển thị trên từng món):`, actions };
    }
  }

  // admin
  if (/(admin|quan tri|quản trị)/.test(m)) {
    actions.push({ type: 'open', url: '/admin', label: 'Mở trang quản trị' });
    return { reply: 'Nếu bạn là admin, đăng nhập rồi vào trang Quản trị để quản lý.', actions };
  }

  // fallback
  actions.push({ type: 'open', url: '/products?category=all', label: 'Mở menu' });
  return {
    reply: `Mình chưa hiểu đúng ý anh/chị về “${String(message || '').trim().slice(0, 80)}”. Anh/chị muốn hỏi về mục nào ạ?`,
    actions: [
      { type: 'quick', label: 'Menu', message: 'menu' },
      { type: 'quick', label: 'Gợi ý món', message: 'gợi ý' },
      { type: 'quick', label: 'Giờ mở cửa', message: 'giờ mở cửa' },
      { type: 'quick', label: 'Địa chỉ', message: 'địa chỉ' },
      { type: 'open', url: '/products?category=all', label: 'Mở menu' },
      { type: 'open', url: '/contact', label: 'Liên hệ' }
    ],
    meta: { fallback: true }
  };
}

// AI-powered chat endpoint
router.post('/ai', async (req, res) => {
  try {
    const message = req.body && typeof req.body.message === 'string' ? req.body.message : '';
    if (!message || !String(message).trim()) {
      return res.status(400).json({ reply: 'Bạn hãy nhập nội dung tin nhắn nhé.' });
    }
    if (String(message).length > 500) {
      return res.status(400).json({ reply: 'Tin nhắn quá dài. Bạn rút gọn giúp mình nhé.' });
    }

    const cfg = loadBotConfig();
    const m = normalize(message);

    // If the user is in the middle of a deterministic order flow (size/sugar/topping),
    // keep using deterministic logic to avoid AI drifting the state machine.
    const state = ensureChatState(req);
    if (state && state.step) {
      const deterministic = await buildResponse(req, message).catch(() => ({ reply: 'Mình gặp lỗi khi xử lý. Bạn thử lại giúp mình nhé.', actions: [] }));
      const scopedDet = applyScopeToPayload(cfg, deterministic);
      pushAiTurn(req, message, scopedDet.reply);
      return res.json(scopedDet);
    }

    // For commerce intents (add to cart, clear cart, checkout, multi-item orders),
    // prefer deterministic actions so the bot can actually execute.
    if (isCommerceIntentMessage(m)) {
      const deterministic = await buildResponse(req, message).catch(() => ({ reply: 'Mình gặp lỗi khi xử lý. Bạn thử lại giúp mình nhé.', actions: [] }));
      const scopedDet = applyScopeToPayload(cfg, deterministic);
      pushAiTurn(req, message, scopedDet.reply);
      return res.json(scopedDet);
    }

    const serverHist = getAiHistoryForPrompt(req);
    const clientHist = getClientHistoryForPrompt(req);
    const historyForAi = (serverHist && serverHist.length) ? serverHist : clientHist;
    const aiHints = buildAiHintsFromFaq(cfg, m);
    const userContext = buildAiUserContext(req);

    // AI-first: always use AI when enabled/available.
    const aiMode = (cfg.scope && typeof cfg.scope.aiMode === 'string') ? cfg.scope.aiMode : 'on_topic_only';
    const hasKey = !!process.env.GROQ_API_KEY;
    const inCooldown = Date.now() < aiCooldownUntilMs;
    const canUseAi = hasKey && aiMode !== 'off' && !inCooldown;
    if (!canUseAi) {
      // Be explicit so users/admin know why off-topic questions aren't answered.
      const isOffTopic = !isInScopeMessage(m);
      if (!hasKey && isOffTopic) {
        return res.json({
          reply: 'Hiện AI chưa được bật (thiếu GROQ_API_KEY), nên mình chưa trả lời tốt các câu hỏi ngoài chủ đề quán. Bạn có thể hỏi về menu/đặt món/giờ mở cửa/địa chỉ, hoặc admin cấu hình GROQ_API_KEY để mình trả lời mọi chủ đề.',
          actions: [
            { type: 'open', url: '/products?category=all', label: 'Mở menu' },
            { type: 'open', url: '/contact', label: 'Liên hệ' }
          ]
        });
      }

      const deterministic = await buildResponse(req, message).catch(() => ({ reply: 'Mình gặp lỗi khi xử lý. Bạn thử lại giúp mình nhé.', actions: [] }));
      const scopedDet = applyScopeToPayload(cfg, deterministic);
      pushAiTurn(req, message, scopedDet.reply);
      return res.json(scopedDet);
    }

    // Get all products for AI context
    const products = await models.Product.findAll({
      order: [['salesCount', 'DESC'], ['isFeatured', 'DESC'], ['id', 'ASC']],
      limit: 100 // Limit to avoid token overflow
    }).catch(() => []);

    // Call Groq AI with menu context + bot config (structured output for richer UX)
    const cfgForAi = Object.assign({}, cfg, { aiHints, userContext });
    const aiRaw = await groqService.getChatResponse(message, products, cfgForAi, historyForAi, { structured: true });

    const parsed = parseAiStructuredPayload(aiRaw);
    const actions = [];

    if (parsed) {
      for (const q of parsed.quickReplies) {
        actions.push({ type: 'quick', label: toQuickLabel(q), message: q.slice(0, 160) });
      }
      for (const u of parsed.openUrls) {
        actions.push({ type: 'open', url: u, label: u === '/cart' ? 'Giỏ hàng' : (u.startsWith('/products') ? 'Xem menu' : 'Mở trang') });
      }

      const suggested = resolveSuggestedProducts(parsed.productSlugs, products);
      const cards = suggested.map(p => toProductCard(p)).filter(Boolean);
      if (cards.length) {
        rememberProductCards(req, cards);
        actions.unshift({ type: 'products', items: cards, title: 'Gợi ý cho bạn' });
      }
    }

    if (!actions.length) {
      actions.push(
        { type: 'open', url: '/products?category=all', label: 'Xem menu' },
        { type: 'open', url: '/cart', label: 'Giỏ hàng' }
      );
    }

    const fallbackReply = stripLikelyAiJsonFromText(aiRaw) || 'Mình có thể giúp gì cho anh/chị ạ?';
    const scopedAi = applyScopeToPayload(cfg, {
      reply: parsed ? parsed.reply : fallbackReply,
      actions
    });

    pushAiTurn(req, message, scopedAi.reply);
    return res.json(scopedAi);
  } catch (error) {
    console.error('AI Chat Error:', error);
    // If AI fails for off-topic queries (rate limit/network), be explicit instead of returning unrelated shop guidance.
    try {
      const cfg = loadBotConfig();
      const message = req.body && typeof req.body.message === 'string' ? req.body.message : '';
      const m = normalize(message);
      const isOffTopic = !isInScopeMessage(m);
      if (isOffTopic) {
        const retryAfterSec = error && error.retryAfterSec ? parseInt(error.retryAfterSec, 10) : null;
        const retryText = retryAfterSec ? ` Bạn thử lại sau khoảng ${Math.max(1, Math.round(retryAfterSec / 60))} phút nhé.` : ' Bạn thử lại sau ít phút nhé.';
        return res.status(200).json({
          reply: (error && error.code === 'AI_RATE_LIMIT')
            ? ('AI đang tạm thời quá tải/giới hạn lượt dùng.' + retryText)
            : 'AI đang bận nên mình chưa trả lời được câu hỏi này. Bạn thử lại sau ít phút nhé.',
          actions: [
            { type: 'open', url: '/products?category=all', label: 'Mở menu' },
            { type: 'open', url: '/contact', label: 'Liên hệ' },
            { type: 'quick', label: 'Kiểm tra AI', message: 'kiểm tra AI' }
          ]
        });
      }
    } catch (e) {
      // ignore and fall through
    }

    // fallback to deterministic when AI fails (for in-scope / commerce)
    try {
      const cfg = loadBotConfig();
      const message = req.body && typeof req.body.message === 'string' ? req.body.message : '';
      const deterministic = await buildResponse(req, message).catch(() => ({ reply: 'Mình gặp lỗi khi xử lý. Bạn thử lại giúp mình nhé.', actions: [] }));
      const scopedDet = applyScopeToPayload(cfg, deterministic);
      pushAiTurn(req, message, scopedDet.reply);
      return res.status(200).json(scopedDet);
    } catch (e) {
      return res.status(500).json({
        reply: 'Xin lỗi, AI đang bận. Bạn thử lại sau nhé hoặc liên hệ nhân viên.',
        actions: [{ type: 'open', url: '/contact', label: 'Liên hệ' }]
      });
    }
  }
});


router.post('/', async (req, res) => {
  const message = req.body && typeof req.body.message === 'string' ? req.body.message : '';
  if (!message || !String(message).trim()) {
    return res.status(400).json({ reply: 'Bạn hãy nhập nội dung tin nhắn nhé.' });
  }
  if (String(message).length > 500) {
    return res.status(400).json({ reply: 'Tin nhắn quá dài. Bạn rút gọn giúp mình nhé.' });
  }

  const cfg = loadBotConfig();
  const payload = await buildResponse(req, message).catch(() => ({ reply: 'Mình gặp lỗi khi xử lý. Bạn thử lại giúp mình nhé.', actions: [] }));
  const scoped = applyScopeToPayload(cfg, payload);
  return res.json({ reply: scoped.reply, actions: scoped.actions || [] });
});

module.exports = router;

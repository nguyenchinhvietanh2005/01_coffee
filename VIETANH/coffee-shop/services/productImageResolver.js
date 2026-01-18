const fs = require('fs');
const path = require('path');

const DEFAULT_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.svg'];

// Tokens that are too generic to serve as reliable anchors when fuzzy-matching.
const GENERIC_TOKENS = new Set([
  'm',
  'l',
  'tra',
  'sua',
  'ca',
  'phe',
  'da',
  'kem',
  'latte'
]);

function normalizeKey(input) {
  if (!input) return '';
  return String(input)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function stripSizeMarker(name) {
  if (!name) return '';
  return String(name).replace(/\s*\((m|l)\)\s*$/i, '').trim();
}

function keyToTokens(key) {
  if (!key) return [];
  return String(key)
    .split('-')
    .map((t) => t.trim())
    .filter(Boolean);
}

function pickAnchorToken(tokens) {
  // Prefer a longer, non-generic token as an "anchor" to avoid incorrect matches.
  const candidates = tokens
    .filter((t) => t.length >= 4 && !GENERIC_TOKENS.has(t))
    .sort((a, b) => b.length - a.length);
  return candidates.length ? candidates[0] : null;
}

function diceCoefficient(aTokens, bTokens) {
  const a = new Set(aTokens);
  const b = new Set(bTokens);
  if (!a.size || !b.size) return 0;

  let intersection = 0;
  for (const t of a) {
    if (b.has(t)) intersection++;
  }

  return (2 * intersection) / (a.size + b.size);
}

function buildIndex(dirPath) {
  const index = new Map();
  if (!dirPath || !fs.existsSync(dirPath)) return index;

  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return index;
  }

  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!DEFAULT_EXTS.includes(ext)) continue;

    const base = path.basename(ent.name, ext);
    const key = normalizeKey(base);
    if (!key) continue;

    // Keep first match deterministically
    if (!index.has(key)) index.set(key, ent.name);
  }

  return index;
}

function buildFuzzyList(dirPath) {
  const list = [];
  if (!dirPath || !fs.existsSync(dirPath)) return list;

  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return list;
  }

  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!DEFAULT_EXTS.includes(ext)) continue;

    const base = path.basename(ent.name, ext);
    const key = normalizeKey(base);
    if (!key) continue;

    const tokens = keyToTokens(key);
    if (!tokens.length) continue;

    list.push({ key, tokens, filename: ent.name });
  }

  // Stable ordering
  list.sort((a, b) => a.key.localeCompare(b.key));
  return list;
}

/**
 * Resolve a product image URL from files inside public/images/products.
 * Matching priority:
 *  1) filename base == slug
 *  2) filename base == product name
 *  3) filename base == product name without (M)/(L)
 */
function createResolver(options) {
  const publicDir = options && options.publicDir ? options.publicDir : path.join(process.cwd(), 'public');
  const imagesDir = options && options.imagesDir ? options.imagesDir : path.join(publicDir, 'images', 'products');
  const webPrefix = options && options.webPrefix ? options.webPrefix : '/images/products/';

  let cachedMtimeMs = -1;
  let cachedIndex = new Map();
  let cachedFuzzy = [];

  function refreshIndexIfNeeded() {
    try {
      const st = fs.statSync(imagesDir);
      const mtimeMs = st.mtimeMs || 0;
      if (mtimeMs !== cachedMtimeMs) {
        cachedIndex = buildIndex(imagesDir);
        cachedFuzzy = buildFuzzyList(imagesDir);
        cachedMtimeMs = mtimeMs;
      }
    } catch {
      cachedIndex = new Map();
      cachedFuzzy = [];
      cachedMtimeMs = -1;
    }
  }

  function resolveFuzzy(candidateKey) {
    if (!candidateKey || !cachedFuzzy.length) return null;
    const candTokens = keyToTokens(candidateKey);
    if (!candTokens.length) return null;

    const anchor = pickAnchorToken(candTokens);

    let best = null;
    let bestScore = 0;

    for (const ent of cachedFuzzy) {
      if (anchor && !ent.tokens.includes(anchor)) continue;

      const score = diceCoefficient(candTokens, ent.tokens);
      if (score > bestScore) {
        bestScore = score;
        best = ent;
      }
    }

    // Heuristics: require a reasonably strong overlap.
    // - At least 2 shared tokens helps avoid "den" matching random items.
    const candSet = new Set(candTokens);
    const bestSet = best ? new Set(best.tokens) : null;
    let intersection = 0;
    if (bestSet) {
      for (const t of candSet) {
        if (bestSet.has(t)) intersection++;
      }
    }

    if (!best) return null;
    if (intersection < 2) return null;
    if (bestScore < 0.6) return null;

    return best.filename;
  }

  function resolve(product) {
    if (!product) return null;
    refreshIndexIfNeeded();
    if (!cachedIndex.size) return null;

    const candidates = [];
    if (product.slug) candidates.push(normalizeKey(product.slug));
    if (product.name) candidates.push(normalizeKey(product.name));
    if (product.name) candidates.push(normalizeKey(stripSizeMarker(product.name)));

    for (const key of candidates) {
      if (!key) continue;
      const filename = cachedIndex.get(key);
      // Encode filename to handle spaces/unicode safely in URLs.
      if (filename) return webPrefix + encodeURIComponent(filename);
    }

    // Fuzzy match fallback (token-based) for cases like:
    // "caramel-ca-phe" <-> "ca-phe-caramel".
    for (const key of candidates) {
      if (!key) continue;
      const filename = resolveFuzzy(key);
      if (filename) return webPrefix + encodeURIComponent(filename);
    }

    return null;
  }

  return { resolve, imagesDir, webPrefix };
}

module.exports = { createResolver, normalizeKey };

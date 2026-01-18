document.addEventListener('DOMContentLoaded', () => {
  document.body.classList.add('motion-ready');
  const prefersReducedMotion = (() => {
    try { return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
    catch (e) { return false; }
  })();

  const setupScrollProgress = () => {
    const bar = document.getElementById('scrollProgress');
    if (!bar) return;
    let ticking = false;

    const update = () => {
      ticking = false;
      const doc = document.documentElement;
      const scrollTop = window.scrollY || doc.scrollTop || 0;
      const max = Math.max(1, (doc.scrollHeight || 1) - (doc.clientHeight || 1));
      const p = Math.max(0, Math.min(1, scrollTop / max));
      bar.style.setProperty('--p', String(p));
      bar.classList.toggle('is-visible', scrollTop > 10);
    };

    const requestUpdate = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    };

    update();
    window.addEventListener('scroll', requestUpdate, { passive: true });
    window.addEventListener('resize', requestUpdate, { passive: true });
  };

  const ensureToastContainer = () => {
    let c = document.getElementById('toastContainer');
    if (c) return c;
    c = document.createElement('div');
    c.id = 'toastContainer';
    c.className = 'position-fixed top-0 end-0 p-3';
    c.style.zIndex = 1080;
    document.body.appendChild(c);
    return c;
  };

  const showToast = (message, type) => {
    const msg = String(message || '').trim();
    if (!msg) return;
    const kind = (type === 'danger' || type === 'error') ? 'danger' : 'success';
    const container = ensureToastContainer();
    const el = document.createElement('div');
    el.className = `toast align-items-center text-bg-${kind} border-0`;
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    el.setAttribute('aria-atomic', 'true');
    el.setAttribute('data-bs-delay', '1600');
    el.innerHTML = `
      <div class="d-flex">
        <div class="toast-body"></div>
        <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast" aria-label="Đóng"></button>
      </div>`;
    el.querySelector('.toast-body').textContent = msg;
    container.appendChild(el);
    try {
      if (window.bootstrap && window.bootstrap.Toast) {
        const t = new window.bootstrap.Toast(el);
        t.show();
        el.addEventListener('hidden.bs.toast', () => el.remove(), { once: true });
        return;
      }
    } catch (e) {
      // ignore
    }
    // fallback (no bootstrap)
    setTimeout(() => el.remove(), 1700);
  };

  const updateCartBadge = (delta) => {
    try {
      const link = document.querySelector('a.nav-link[href="/cart"]');
      if (!link) return;
      let badge = link.querySelector('.badge');
      const current = badge ? (parseInt(badge.textContent || '0', 10) || 0) : 0;
      const next = Math.max(0, current + (parseInt(delta, 10) || 0));
      if (next <= 0) {
        if (badge) badge.remove();
        return;
      }
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'badge bg-danger position-absolute';
        badge.style.top = '0';
        badge.style.right = '0';
        badge.style.transform = 'translate(50%,-30%)';
        link.appendChild(badge);
      }
      badge.textContent = String(next);
    } catch (e) {
      // ignore
    }
  };

  // expose helpers for other scripts (e.g. chatbot)
  window.showToast = showToast;
  window.updateCartBadge = updateCartBadge;

  const WISHLIST_STORAGE_KEY = 'coffeeShopWishlistV1';

  const safeJsonParse = (raw, fallback) => {
    try {
      if (!raw) return fallback;
      const v = JSON.parse(raw);
      return (v === null || typeof v === 'undefined') ? fallback : v;
    } catch (e) {
      return fallback;
    }
  };

  const normalizeWishlistItem = (item) => {
    const productId = item && item.productId != null ? String(item.productId) : '';
    const slug = item && item.slug != null ? String(item.slug) : '';
    const key = productId ? `id:${productId}` : (slug ? `slug:${slug}` : null);
    if (!key) return null;
    return {
      key,
      productId: productId || null,
      slug: slug || null,
      name: (item && item.name != null) ? String(item.name) : '',
      price: (item && item.price != null) ? String(item.price) : '',
      imageUrl: (item && item.imageUrl != null) ? String(item.imageUrl) : '',
      categoryName: (item && item.categoryName != null) ? String(item.categoryName) : ''
    };
  };

  const getWishlistMap = () => {
    const raw = safeJsonParse(localStorage.getItem(WISHLIST_STORAGE_KEY), null);
    if (!raw) return {};
    if (Array.isArray(raw)) {
      const out = {};
      raw.forEach((it) => {
        const n = normalizeWishlistItem(it);
        if (n) out[n.key] = n;
      });
      return out;
    }
    if (typeof raw === 'object') {
      const out = {};
      Object.values(raw).forEach((it) => {
        const n = normalizeWishlistItem(it);
        if (n) out[n.key] = n;
      });
      return out;
    }
    return {};
  };

  const setWishlistMap = (map) => {
    try {
      localStorage.setItem(WISHLIST_STORAGE_KEY, JSON.stringify(map || {}));
    } catch (e) {
      // ignore
    }
  };

  const countWishlist = (map) => Object.keys(map || {}).length;

  const updateWishlistBadge = () => {
    try {
      const link = document.querySelector('a.nav-link[href="/wishlist"]');
      if (!link) return;
      let badge = link.querySelector('.badge');
      const map = getWishlistMap();
      const n = countWishlist(map);
      if (n <= 0) {
        if (badge) badge.remove();
        return;
      }
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'badge bg-danger position-absolute';
        badge.style.top = '0';
        badge.style.right = '0';
        badge.style.transform = 'translate(50%,-30%)';
        link.classList.add('position-relative');
        link.appendChild(badge);
      }
      badge.textContent = String(n);
    } catch (e) {
      // ignore
    }
  };

  const setWishlistButtonState = (btn, isActive) => {
    if (!btn) return;
    btn.classList.toggle('is-active', !!isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    btn.setAttribute('title', isActive ? 'Đã thêm vào yêu thích' : 'Thêm vào yêu thích');
  };

  const refreshWishlistButtons = () => {
    const map = getWishlistMap();
    document.querySelectorAll('[data-wishlist-toggle]').forEach((btn) => {
      const pid = btn.getAttribute('data-product-id');
      const slug = btn.getAttribute('data-product-slug');
      const key = pid ? `id:${String(pid)}` : (slug ? `slug:${String(slug)}` : null);
      if (!key) return;
      setWishlistButtonState(btn, !!map[key]);
    });
  };

  const toggleWishlistFromButton = (btn) => {
    const pid = btn.getAttribute('data-product-id');
    const slug = btn.getAttribute('data-product-slug');
    const key = pid ? `id:${String(pid)}` : (slug ? `slug:${String(slug)}` : null);
    if (!key) return;

    const item = normalizeWishlistItem({
      productId: pid,
      slug,
      name: btn.getAttribute('data-product-name') || '',
      price: btn.getAttribute('data-product-price') || '',
      imageUrl: btn.getAttribute('data-product-image') || '',
      categoryName: btn.getAttribute('data-product-category') || ''
    });
    if (!item) return;

    const map = getWishlistMap();
    const exists = !!map[item.key];
    if (exists) {
      delete map[item.key];
      setWishlistMap(map);
      showToast('Đã xoá khỏi Yêu thích.', 'success');
    } else {
      map[item.key] = item;
      setWishlistMap(map);
      showToast('Đã thêm vào Yêu thích.', 'success');
    }

    updateWishlistBadge();
    refreshWishlistButtons();
    renderWishlistPage();
  };

  const formatPrice = (v) => {
    if (v == null) return '';
    const n = parseFloat(String(v).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(n)) return String(v);
    try { return Math.round(n).toLocaleString('vi-VN') + ' VND'; } catch (e) { return String(v) + ' VND'; }
  };

  const escapeHtml = (s) => String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

  const renderWishlistPage = () => {
    const grid = document.getElementById('wishlistGrid');
    const empty = document.getElementById('wishlistEmpty');
    if (!grid || !empty) return;

    const map = getWishlistMap();
    const items = Object.values(map);

    if (!items.length) {
      grid.style.display = 'none';
      empty.style.display = '';
      grid.innerHTML = '';
      return;
    }

    empty.style.display = 'none';
    grid.style.display = '';

    grid.innerHTML = items.map((it, i) => {
      const href = it.slug ? `/products/${encodeURIComponent(it.slug)}` : '/products?category=all';
      const img = it.imageUrl || '/images/placeholder.svg';
      const name = escapeHtml(it.name || 'Sản phẩm');
      const cat = escapeHtml(it.categoryName || '');
      const price = escapeHtml(formatPrice(it.price));
      return `
        <div class="col-6 col-md-4 col-lg-3 mb-3" data-animate="fade-up" data-delay="${i * 60}">
          <div class="card h-100 tilt-card">
            <a class="card-img-link" href="${href}">
              <img loading="lazy" src="${escapeHtml(img)}" class="card-img-top" alt="${name}">
              <span class="card-img-overlay-text">View more</span>
            </a>
            <div class="card-body">
              <h6 class="card-title mb-1"><a href="${href}">${name}</a></h6>
              <p class="text-muted small mb-1">${cat}</p>
              <p class="text-primary mb-2">${price}</p>
              <div class="d-flex gap-2 flex-wrap">
                ${it.productId ? `
                  <form method="post" action="/cart/add/${encodeURIComponent(it.productId)}">
                    <input type="hidden" name="qty" value="1" />
                    <button class="btn btn-sm btn-primary">Thêm vào giỏ</button>
                  </form>
                ` : ''}
                <button type="button" class="btn btn-sm btn-outline-danger" data-wishlist-remove="${escapeHtml(it.key)}">Bỏ thích</button>
              </div>
            </div>
          </div>
        </div>`;
    }).join('');
  };

  // show one-time flash toast rendered by server
  try {
    const flashToastEl = document.getElementById('flashToast');
    if (flashToastEl && window.bootstrap && window.bootstrap.Toast) {
      const t = new window.bootstrap.Toast(flashToastEl);
      t.show();
    }
  } catch (e) {
    // ignore
  }

  // AJAX add-to-cart (no reload) for all forms posting to /cart/add/...
  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!form || form.nodeName !== 'FORM') return;
    const action = String(form.getAttribute('action') || '');
    if (!action.startsWith('/cart/add/')) return;

    e.preventDefault();
    const fd = new FormData(form);
    const params = new URLSearchParams();
    for (const [k, v] of fd.entries()) params.append(String(k), String(v));

    const qty = Math.max(1, Math.min(parseInt(fd.get('qty') || '1', 10) || 1, 50));
    try {
      const res = await fetch(action, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json'
        },
        body: params.toString()
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast((data && data.error) ? data.error : 'Thêm vào giỏ thất bại. Bạn thử lại nhé.', 'danger');
        return;
      }

      showToast((data && data.message) ? data.message : 'Đã thêm vào giỏ hàng thành công.', 'success');
      updateCartBadge(qty);
      if (data && data.redirect) window.location.href = data.redirect;
    } catch (err) {
      // fallback to normal submit if fetch failed
      try { form.submit(); } catch (e2) { /* ignore */ }
    }
  }, true);

  const setupLenis = () => {
    if (prefersReducedMotion) return null;
    if (!window.Lenis) return null;
    try {
      const lenis = new window.Lenis({
        lerp: 0.12,
        smoothWheel: true,
        wheelMultiplier: 1,
        touchMultiplier: 1.15,
      });

      const raf = (time) => {
        lenis.raf(time);
        requestAnimationFrame(raf);
      };
      requestAnimationFrame(raf);

      // Expose for debugging / other scripts
      window.__lenis = lenis;
      document.documentElement.classList.add('has-lenis');
      return lenis;
    } catch (e) {
      return null;
    }
  };

  const setupIntroTimeline = () => {
    // Build an ordered list: navbar first, then hero (if exists)
    const targets = [];
    document.querySelectorAll('.navbar .navbar-brand, .navbar .nav-link, .navbar .btn').forEach(el => targets.push(el));
    document.querySelectorAll('.hero .intro-item, .hero .hero-media').forEach(el => targets.push(el));

    targets.forEach((el) => el.classList.add('intro-item'));
    targets.forEach((el, idx) => {
      el.style.animationDelay = `${idx * 70}ms`;
    });

    // Trigger animations after first paint
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.body.classList.add('is-loaded');
      });
    });
  };

  const setupReveals = () => {
    // Admin pages should not rely on reveal animations (can hide critical UI).
    try {
      if (window.location && typeof window.location.pathname === 'string' && window.location.pathname.startsWith('/admin')) {
        return;
      }
    } catch (e) {
      // ignore
    }

    // Auto-mark common elements across pages (opt-out with .no-reveal)
    const auto = document.querySelectorAll('#main-content .hero, #main-content .card, #main-content h1, #main-content h2, #main-content h3, #main-content .alert');
    auto.forEach((el) => {
      if (el.classList.contains('no-reveal')) return;
      if (el.hasAttribute('data-animate')) return;
      el.setAttribute('data-animate', 'fade-up');
    });

    const els = Array.from(document.querySelectorAll('[data-animate], .js-reveal'));
    if (!els.length) return;

    els.forEach((el) => {
      el.classList.add('reveal');
      const delay = parseInt(el.getAttribute('data-delay') || '0', 10) || 0;
      if (delay > 0) el.style.setProperty('--reveal-delay', `${delay}ms`);
      const type = (el.getAttribute('data-animate') || 'fade-up').trim();
      el.dataset.animate = type;
    });

    if (!('IntersectionObserver' in window) || prefersReducedMotion) {
      els.forEach(el => el.classList.add('is-visible'));
      return;
    }

    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-visible');
        io.unobserve(entry.target);
      });
    }, { root: null, threshold: 0.12, rootMargin: '0px 0px -10% 0px' });

    els.forEach(el => io.observe(el));
  };

  const setupParallax = (lenis) => {
    const els = Array.from(document.querySelectorAll('[data-parallax]'));
    if (!els.length || prefersReducedMotion) return;

    const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
    let ticking = false;

    const update = () => {
      ticking = false;
      const vh = window.innerHeight || 800;
      els.forEach((el) => {
        const speed = parseFloat(el.getAttribute('data-parallax') || '0.1');
        if (!Number.isFinite(speed) || speed === 0) return;
        const rect = el.getBoundingClientRect();
        // offset relative to viewport center for a subtle, stable parallax
        const offset = (rect.top + rect.height / 2) - (vh / 2);
        const y = clamp(-offset * speed, -48, 48);
        el.classList.add('has-parallax');
        el.style.setProperty('--parallax-y', `${y.toFixed(2)}px`);
      });
    };

    const requestUpdate = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    };

    // initial
    update();
    window.addEventListener('resize', requestUpdate, { passive: true });

    if (lenis && typeof lenis.on === 'function') {
      lenis.on('scroll', requestUpdate);
    } else {
      window.addEventListener('scroll', requestUpdate, { passive: true });
    }
  };

  const lenis = setupLenis();
  setupScrollProgress();
  setupIntroTimeline();
  setupReveals();
  setupParallax(lenis);

  const setupPinnedStory = () => {
    const root = document.querySelector('[data-story-pinned]');
    if (!root) return;

    const media = root.querySelector('[data-story-media]');
    const titleEl = root.querySelector('[data-story-title]');
    const textEl = root.querySelector('[data-story-text]');
    const progressRoot = root.querySelector('[data-story-progress]');

    // Steps live next to the sticky card (same row). Find them via closest section.
    const section = root.closest('section');
    const steps = section ? Array.from(section.querySelectorAll('[data-story-step]')) : [];
    if (!media || !steps.length) return;

    // Build progress dots (1..N)
    let dots = [];
    if (progressRoot) {
      try {
        progressRoot.innerHTML = '';
        dots = steps.map((_, idx) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'story-dot';
          b.setAttribute('aria-label', `Bước ${String(idx + 1).padStart(2, '0')}`);
          b.setAttribute('data-story-dot', String(idx));
          progressRoot.appendChild(b);
          return b;
        });
      } catch (e) {
        dots = [];
      }
    }

    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const overlay = 'linear-gradient(135deg, rgba(255,255,255,0.10), rgba(36,20,10,0.22))';

    const setMedia = (bg) => {
      const v = String(bg || '').trim();
      if (!v) return;
      media.classList.add('is-switching');
      // Quote + encode to avoid breaking on spaces/unicode.
      media.style.backgroundImage = `${overlay}, url("${encodeURI(v)}")`;
      window.setTimeout(() => media.classList.remove('is-switching'), 220);
    };

    const setActive = (step) => {
      if (!step) return;

      const activeIndex = steps.indexOf(step);
      if (dots && dots.length) {
        dots.forEach((d, i) => {
          const on = i === activeIndex;
          d.classList.toggle('is-active', on);
          if (on) d.setAttribute('aria-current', 'step');
          else d.removeAttribute('aria-current');
        });
      }

      steps.forEach((s) => {
        const on = s === step;
        s.classList.toggle('is-active', on);
        if (on) s.setAttribute('aria-current', 'step');
        else s.removeAttribute('aria-current');
      });

      const t = step.getAttribute('data-story-title') || (step.querySelector('.step-title') ? step.querySelector('.step-title').textContent : '');
      const d = step.getAttribute('data-story-text') || (step.querySelector('.text-muted') ? step.querySelector('.text-muted').textContent : '');
      const bg = step.getAttribute('data-story-bg') || '';

      if (titleEl && t) titleEl.textContent = t;
      if (textEl && d) textEl.textContent = d;
      if (bg) setMedia(bg);
    };

    // Click to jump (nice UX)
    steps.forEach((s) => {
      s.addEventListener('click', () => {
        // Update pinned content immediately (do not rely solely on IntersectionObserver).
        setActive(s);
        try {
          if (window.__lenis && typeof window.__lenis.scrollTo === 'function') {
            window.__lenis.scrollTo(s, { offset: -90 });
            return;
          }
        } catch (e) {
          // ignore
        }
        s.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' });
      });
    });

    // Click dots to jump
    if (dots && dots.length) {
      dots.forEach((d, idx) => {
        d.addEventListener('click', () => {
          const target = steps[idx];
          if (!target) return;
          // Update pinned content immediately.
          setActive(target);
          try {
            if (window.__lenis && typeof window.__lenis.scrollTo === 'function') {
              window.__lenis.scrollTo(target, { offset: -90 });
              return;
            }
          } catch (e) {
            // ignore
          }
          target.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' });
        });
      });
    }

    // Initialize to first step
    setActive(steps[0]);

    if (!('IntersectionObserver' in window) || prefersReducedMotion) return;

    let last = steps[0];
    const io = new IntersectionObserver((entries) => {
      // Pick the most visible intersecting step
      const visible = entries
        .filter(e => e.isIntersecting)
        .sort((a, b) => (b.intersectionRatio || 0) - (a.intersectionRatio || 0));
      if (!visible.length) return;
      const step = visible[0].target;
      if (step && step !== last) {
        last = step;
        setActive(step);
      }
    }, { root: null, threshold: [0.25, 0.4, 0.55, 0.7], rootMargin: '0px 0px -45% 0px' });

    steps.forEach(s => io.observe(s));
  };

  setupPinnedStory();

  // apply background images specified via data-bg
  try {
    document.querySelectorAll('[data-bg]').forEach((el) => {
      const v = String(el.getAttribute('data-bg') || '').trim();
      if (!v) return;
      // Quote + encode to avoid breaking on spaces/unicode.
      el.style.backgroundImage = `url("${encodeURI(v)}")`;
    });
  } catch (e) {
    // ignore
  }

  // quick actions
  document.addEventListener('click', (e) => {
    const backBtn = e.target && e.target.closest ? e.target.closest('[data-back-to-top]') : null;
    if (backBtn) {
      e.preventDefault();
      try {
        if (window.__lenis && typeof window.__lenis.scrollTo === 'function') {
          window.__lenis.scrollTo(0, { immediate: false });
          return;
        }
      } catch (err) {
        // ignore
      }
      window.scrollTo({ top: 0, behavior: prefersReducedMotion ? 'auto' : 'smooth' });
    }
  }, { passive: false });

  // wishlist
  updateWishlistBadge();
  refreshWishlistButtons();
  renderWishlistPage();

  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-wishlist-toggle]') : null;
    if (btn) {
      e.preventDefault();
      toggleWishlistFromButton(btn);
      return;
    }

    const rm = e.target && e.target.closest ? e.target.closest('[data-wishlist-remove]') : null;
    if (rm) {
      e.preventDefault();
      const key = rm.getAttribute('data-wishlist-remove');
      const map = getWishlistMap();
      if (key && map[key]) {
        delete map[key];
        setWishlistMap(map);
        updateWishlistBadge();
        refreshWishlistButtons();
        renderWishlistPage();
      }
      return;
    }
  });

  const clearBtn = document.getElementById('wishlistClearBtn');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (!confirm('Xoá toàn bộ danh sách yêu thích?')) return;
      setWishlistMap({});
      updateWishlistBadge();
      refreshWishlistButtons();
      renderWishlistPage();
    });
  }

  // simple add-to-cart toast (placeholder for non-form buttons only)
  document.querySelectorAll('.btn-add-cart').forEach(btn => {
    btn.addEventListener('click', () => {
      // If this button submits a form (/cart/add/...), rely on server flash message after redirect.
      if (btn.closest('form')) return;
      const t = document.createElement('div');
      t.className = 'toast align-items-center text-white bg-success border-0 position-fixed';
      t.style.right = '20px'; t.style.bottom = '20px'; t.style.zIndex = 9999; t.style.padding = '10px 14px';
      t.innerText = 'Đã thêm vào giỏ hàng (demo)';
      document.body.appendChild(t);
      setTimeout(() => t.remove(), 1400);
    });
  });
  
  // product scroller interactions
  const scrollEl = document.getElementById('product-scroll');
  if (scrollEl) {
    const items = Array.from(scrollEl.querySelectorAll('.product-item'));

    // clicking a product centers it
    items.forEach(item => {
      item.addEventListener('click', (e) => {
        // avoid navigating immediately if clicking link; only handle card background clicks
        const rect = item.getBoundingClientRect();
        const containerRect = scrollEl.getBoundingClientRect();
        const offset = rect.left - containerRect.left - (containerRect.width/2 - rect.width/2);
        scrollEl.scrollBy({ left: offset, behavior: 'smooth' });
      });
    });

    // category filtering buttons
    document.querySelectorAll('.btn-category').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.btn-category').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const slug = btn.dataset.slug;
        items.forEach(it => {
          const cat = it.dataset.category || '';
          if (slug === 'all' || cat === slug) it.style.display = '';
          else it.style.display = 'none';
        });
        // scroll to start
        scrollEl.scrollTo({ left: 0, behavior: 'smooth' });
      });
    });

    // search
    const searchInput = document.getElementById('product-search');
    const searchBtn = document.getElementById('btn-search');
    if (searchBtn && searchInput) {
      searchBtn.addEventListener('click', () => {
        const q = searchInput.value.trim().toLowerCase();
        if (!q) return;
        const found = items.find(it => it.querySelector('h3').innerText.toLowerCase().includes(q));
        if (found) {
          const rect = found.getBoundingClientRect();
          const containerRect = scrollEl.getBoundingClientRect();
          const offset = rect.left - containerRect.left - (containerRect.width/2 - rect.width/2);
          scrollEl.scrollBy({ left: offset, behavior: 'smooth' });
          // highlight briefly
          found.style.boxShadow = '0 6px 18px rgba(0,0,0,0.14)';
          setTimeout(() => { found.style.boxShadow = ''; }, 1400);
        }
      });
    }
  }
});

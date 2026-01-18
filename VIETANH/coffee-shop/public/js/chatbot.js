(() => {
  const fab = document.getElementById('chatbotFab');
  const panel = document.getElementById('chatbotPanel');
  const closeBtn = document.getElementById('chatbotClose');
  const form = document.getElementById('chatbotForm');
  const input = document.getElementById('chatbotText');
  const body = document.getElementById('chatbotBody');
  const submitBtn = form ? form.querySelector('button[type="submit"]') : null;

  if (!fab || !panel || !closeBtn || !form || !input || !body) return;

  const KEY_OPEN = 'coffeeShop.chatbot.open';
  const KEY_HISTORY = 'coffeeShop.chatbot.history.v1';
  const MAX_EVENTS = 120;
  const MAX_TEXT_LEN = 1200;

  let isSending = false;

  const introTemplateHtml = body.innerHTML;
  let historyEvents = [];

  function safeJsonParse(s) {
    try { return JSON.parse(s); } catch (e) { return null; }
  }

  function saveHistory() {
    try {
      localStorage.setItem(KEY_HISTORY, JSON.stringify(historyEvents.slice(-MAX_EVENTS)));
    } catch (e) {}
  }

  function pushEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    historyEvents.push(ev);
    if (historyEvents.length > MAX_EVENTS + 10) historyEvents = historyEvents.slice(-MAX_EVENTS);
    saveHistory();
  }

  function restoreHistory() {
    try {
      const raw = localStorage.getItem(KEY_HISTORY);
      const parsed = safeJsonParse(raw);
      if (!Array.isArray(parsed) || !parsed.length) return;
      historyEvents = parsed.slice(-MAX_EVENTS);
      body.innerHTML = introTemplateHtml;
      for (const ev of historyEvents) {
        if (!ev || typeof ev !== 'object') continue;
        if (ev.type === 'msg' && ev.who && typeof ev.text === 'string') {
          appendMessage(ev.who, ev.text, { persist: false });
        } else if (ev.type === 'products' && Array.isArray(ev.items) && ev.items.length) {
          appendProductCards(ev.items, ev.title || '', { persist: false });
        } else if (ev.type === 'actions' && Array.isArray(ev.actions) && ev.actions.length) {
          appendActions(ev.actions, { persist: false });
        }
      }
      scrollToBottom();
    } catch (e) {
      // ignore
    }
  }

  function buildClientHistoryForApi() {
    // Only send message events (user/bot) to help server-side memory.
    const msgs = [];
    const events = Array.isArray(historyEvents) ? historyEvents : [];
    for (const ev of events) {
      if (!ev || ev.type !== 'msg' || !ev.who || typeof ev.text !== 'string') continue;
      const role = ev.who === 'user' ? 'user' : 'assistant';
      const content = ev.text.trim();
      if (!content) continue;
      msgs.push({ role, content: content.slice(0, 400) });
    }
    return msgs.slice(-16);
  }

  function clearHistory() {
    historyEvents = [];
    try { localStorage.removeItem(KEY_HISTORY); } catch (e) {}
    body.innerHTML = introTemplateHtml;
    scrollToBottom();
  }

  function scrollToBottom() {
    body.scrollTop = body.scrollHeight;
  }

  function setOpen(open) {
    panel.hidden = !open;
    fab.setAttribute('aria-expanded', String(open));
    try { localStorage.setItem(KEY_OPEN, open ? '1' : '0'); } catch (e) {}
    if (open) {
      setTimeout(() => input.focus(), 0);
      setTimeout(scrollToBottom, 0);
    }
  }

  function appendMessage(who, text, opts) {
    const options = opts || {};
    const wrap = document.createElement('div');
    wrap.className = 'chatbot-msg ' + (who === 'user' ? 'user' : 'bot');
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = String(text || '').slice(0, MAX_TEXT_LEN);
    wrap.appendChild(bubble);
    body.appendChild(wrap);
    scrollToBottom();

    if (options.persist !== false) {
      pushEvent({ type: 'msg', who: (who === 'user' ? 'user' : 'bot'), text: bubble.textContent });
    }
  }

  function appendProductCards(items, titleText, opts) {
    const options = opts || {};
    const cards = Array.isArray(items) ? items : [];
    if (!cards.length) return;

    const wrap = document.createElement('div');
    wrap.className = 'chatbot-msg bot';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    if (titleText) {
      const title = document.createElement('div');
      title.className = 'chatbot-cards-title';
      title.textContent = String(titleText);
      bubble.appendChild(title);
    }

    const grid = document.createElement('div');
    grid.className = 'chatbot-cards';

    for (const it of cards) {
      if (!it || !it.name) continue;
      const card = document.createElement('div');
      card.className = 'chatbot-card';

      const img = document.createElement('img');
      img.className = 'chatbot-card-img';
      img.loading = 'lazy';
      img.alt = it.name;
      img.src = it.imageUrl || '/images/placeholder.svg';
      img.onerror = () => {
        img.onerror = null;
        img.src = '/images/placeholder.svg';
      };
      card.appendChild(img);

      const meta = document.createElement('div');
      meta.className = 'chatbot-card-meta';

      const name = document.createElement('div');
      name.className = 'chatbot-card-name';
      name.textContent = it.name;
      meta.appendChild(name);

      const price = document.createElement('div');
      price.className = 'chatbot-card-price';
      const p = parseFloat(it.price || 0);
      price.textContent = (Number.isFinite(p) ? Math.round(p).toLocaleString('vi-VN') : '0') + ' VND';
      meta.appendChild(price);

      const actions = document.createElement('div');
      actions.className = 'chatbot-card-actions';

      if (it.url) {
        const a = document.createElement('a');
        a.href = it.url;
        if (/^https?:\/\//i.test(it.url)) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        a.className = 'hint';
        a.textContent = 'Xem';
        a.style.textDecoration = 'none';
        actions.appendChild(a);
      }

      if (it.productId) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hint';
        btn.textContent = 'Thêm 1';
        btn.setAttribute('data-add-to-cart', String(it.productId));
        btn.setAttribute('data-qty', '1');
        actions.appendChild(btn);
      }

      meta.appendChild(actions);
      card.appendChild(meta);
      grid.appendChild(card);
    }

    if (grid.childNodes.length) {
      bubble.appendChild(grid);
      wrap.appendChild(bubble);
      body.appendChild(wrap);
      scrollToBottom();

      if (options.persist !== false) {
        const safeItems = cards
          .map(x => ({
            name: x && x.name ? String(x.name).slice(0, 160) : '',
            price: x && x.price != null ? x.price : 0,
            imageUrl: x && x.imageUrl ? String(x.imageUrl).slice(0, 500) : '',
            url: x && x.url ? String(x.url).slice(0, 500) : '',
            productId: x && x.productId != null ? x.productId : null
          }))
          .filter(x => x.name);
        pushEvent({ type: 'products', title: String(titleText || '').slice(0, 80), items: safeItems });
      }
    }
  }

  function appendActions(actions, opts) {
    const options = opts || {};
    if (!actions || !actions.length) return;

    // render product cards first (if any)
    for (const a of actions) {
      if (a && a.type === 'products' && Array.isArray(a.items) && a.items.length) {
        appendProductCards(a.items, a.title || 'Gợi ý', { persist: options.persist });
      }
    }

    const wrap = document.createElement('div');
    wrap.className = 'chatbot-msg bot';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const title = document.createElement('div');
    title.className = 'chatbot-actions-title';
    title.textContent = 'Thao tác nhanh:';
    bubble.appendChild(title);

    const row = document.createElement('div');
    row.className = 'chatbot-actions-row';

    for (const a of actions) {
      if (!a || !a.type) continue;
      if (a.type === 'open' && a.url) {
        const link = document.createElement('a');
        link.href = a.url;
        if (/^https?:\/\//i.test(a.url)) {
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
        link.className = 'hint';
        link.textContent = a.label || a.url;
        link.style.display = 'inline-flex';
        link.style.alignItems = 'center';
        link.style.justifyContent = 'center';
        link.style.textDecoration = 'none';
        row.appendChild(link);
      } else if (a.type === 'quick' && (a.message || a.label)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hint';
        btn.setAttribute('data-hint', a.message || a.label);
        btn.textContent = a.label || a.message;
        row.appendChild(btn);
      }
    }

    if (row.childNodes.length) {
      bubble.appendChild(row);
      wrap.appendChild(bubble);
      body.appendChild(wrap);
      scrollToBottom();

      if (options.persist !== false) {
        const safeActions = (Array.isArray(actions) ? actions : []).map(a => {
          if (!a || typeof a !== 'object') return null;
          if (a.type === 'open' && a.url) return { type: 'open', url: String(a.url).slice(0, 500), label: a.label ? String(a.label).slice(0, 80) : '' };
          if (a.type === 'quick' && (a.message || a.label)) return { type: 'quick', label: a.label ? String(a.label).slice(0, 80) : '', message: a.message ? String(a.message).slice(0, 160) : '' };
          return null;
        }).filter(Boolean);
        if (safeActions.length) pushEvent({ type: 'actions', actions: safeActions });
      }
    }
  }

  async function runActions(actions) {
    if (!actions || !actions.length) return;
    for (const a of actions) {
      if (!a || !a.type) continue;
      if (a.type === 'orderStatus' && Array.isArray(a.steps) && a.steps.length) {
        // Schedule bot messages without blocking UI
        for (const step of a.steps) {
          const delay = Math.max(0, Math.min(parseInt(step.delayMs || 0, 10) || 0, 300_000));
          const text = (step && step.text) ? String(step.text) : '';
          if (!text) continue;
          setTimeout(() => appendMessage('bot', text), delay);
        }
      }
      if (a.type === 'addToCart' && a.productId) {
        const qty = Math.max(1, Math.min(parseInt(a.qty || 1, 10) || 1, 50));
        try {
          const bodyParams = new URLSearchParams();
          bodyParams.set('qty', String(qty));
          if (a.size) bodyParams.set('size', String(a.size));
          if (a.sweetness) bodyParams.set('sweetness', String(a.sweetness));
          if (Array.isArray(a.toppings)) {
            for (const t of a.toppings) bodyParams.append('toppings', String(t));
          }
          const res = await fetch('/cart/add/' + encodeURIComponent(String(a.productId)), {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
            body: bodyParams.toString()
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            appendMessage('bot', 'Mình chưa thêm được vào giỏ. Bạn thử lại hoặc vào menu để thêm giúp mình nhé.');
            if (window.showToast) window.showToast('Thêm vào giỏ thất bại. Bạn thử lại nhé.', 'danger');
          } else {
            if (window.showToast) window.showToast((data && data.message) ? data.message : 'Đã thêm vào giỏ hàng thành công.', 'success');
            if (window.updateCartBadge) window.updateCartBadge(qty);
          }
        } catch (e) {
          appendMessage('bot', 'Kết nối bị lỗi khi thêm vào giỏ. Bạn thử lại nhé.');
        }
      }

      if (a.type === 'clearCart') {
        try {
          const res = await fetch('/cart/clear', {
            method: 'POST',
            headers: { 'Accept': 'application/json' }
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            appendMessage('bot', 'Mình chưa xoá được giỏ hàng. Bạn thử lại nhé.');
            if (window.showToast) window.showToast((data && data.error) ? data.error : 'Xoá giỏ hàng thất bại.', 'danger');
          } else {
            if (window.showToast) window.showToast((data && data.message) ? data.message : 'Đã xoá giỏ hàng.', 'success');
            if (window.updateCartBadge) window.updateCartBadge(-9999);
          }
        } catch (e) {
          appendMessage('bot', 'Kết nối bị lỗi khi xoá giỏ. Bạn thử lại nhé.');
        }
      }
    }
  }

  async function addToCartById(productId, qty) {
    const q = Math.max(1, Math.min(parseInt(qty || 1, 10) || 1, 50));
    try {
      const bodyParams = new URLSearchParams();
      bodyParams.set('qty', String(q));
      const res = await fetch('/cart/add/' + encodeURIComponent(String(productId)), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
        body: bodyParams.toString()
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (window.showToast) window.showToast((data && data.error) ? data.error : 'Thêm vào giỏ thất bại.', 'danger');
        return;
      }
      if (window.showToast) window.showToast((data && data.message) ? data.message : 'Đã thêm vào giỏ hàng thành công.', 'success');
      if (window.updateCartBadge) window.updateCartBadge(q);
      if (data && data.redirect) window.location.href = data.redirect;
    } catch (e) {
      if (window.showToast) window.showToast('Kết nối bị lỗi. Bạn thử lại nhé.', 'danger');
    }
  }

  async function sendMessage(message) {
    const trimmed = (message || '').trim();
    if (!trimmed) return;

    if (/^(xoa chat|xoá chat|clear chat|reset chat|dọn chat|don chat)$/i.test(trimmed)) {
      clearHistory();
      appendMessage('bot', 'Ok! Mình đã xoá lịch sử chat trên trình duyệt này.');
      return;
    }

    if (isSending) {
      appendMessage('bot', 'Bạn đợi mình trả lời xong nhé.');
      return;
    }

    isSending = true;
    input.disabled = true;
    if (submitBtn) submitBtn.disabled = true;

    appendMessage('user', trimmed);

    // typing indicator
    const typing = document.createElement('div');
    typing.className = 'chatbot-msg bot chatbot-typing';
    typing.innerHTML = '<div class="bubble">Đang trả lời…</div>';
    body.appendChild(typing);
    scrollToBottom();

    try {
      const res = await fetch('/chat/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ message: trimmed, history: buildClientHistoryForApi() })
      });
      const data = await res.json().catch(() => ({}));
      typing.remove();
      appendMessage('bot', (data && data.reply) ? data.reply : 'Mình chưa hiểu lắm. Bạn thử hỏi lại giúp mình nhé.');
      const actions = (data && Array.isArray(data.actions)) ? data.actions : [];
      await runActions(actions);
      appendActions(actions);
    } catch (e) {
      typing.remove();
      appendMessage('bot', 'Hiện chatbot đang bận. Bạn thử lại sau nhé.');
    } finally {
      isSending = false;
      input.disabled = false;
      if (submitBtn) submitBtn.disabled = false;
      try { input.focus(); } catch (e) {}
    }
  }

  fab.addEventListener('click', () => setOpen(panel.hidden));
  closeBtn.addEventListener('click', () => setOpen(false));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !panel.hidden) setOpen(false);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const msg = input.value;
    input.value = '';
    sendMessage(msg);
  });

  body.addEventListener('click', (e) => {
    const addBtn = e.target && e.target.closest ? e.target.closest('[data-add-to-cart]') : null;
    if (addBtn) {
      const pid = addBtn.getAttribute('data-add-to-cart');
      const qty = addBtn.getAttribute('data-qty') || '1';
      if (pid) addToCartById(pid, qty);
      return;
    }

    const btn = e.target && e.target.closest ? e.target.closest('[data-hint]') : null;
    if (!btn) return;
    const hint = btn.getAttribute('data-hint') || '';
    sendMessage(hint);
  });

  // restore open state
  try {
    const open = localStorage.getItem(KEY_OPEN) === '1';
    if (open) setOpen(true);
  } catch (e) {}

  // restore chat history across page navigation
  restoreHistory();
})();

document.addEventListener('DOMContentLoaded', () => {
  const root = document.querySelector('[data-product-detail]');
  if (!root) return;

  const qtyInput = root.querySelector('input[name="qty"]');
  const btnMinus = root.querySelector('[data-qty-minus]');
  const btnPlus = root.querySelector('[data-qty-plus]');
  const basePriceEl = root.querySelector('[data-base-price]');
  const toppingsTotalEl = root.querySelector('[data-toppings-total]');
  const totalEl = root.querySelector('[data-total-price]');
  const cartForm = root.querySelector('form[action^="/cart/add/"]');

  const getBasePrice = () => {
    const v = parseFloat(root.getAttribute('data-base-price') || '0');
    return Number.isFinite(v) ? v : 0;
  };

  const getQty = () => {
    const q = parseInt(qtyInput?.value || '1', 10);
    return Number.isFinite(q) && q > 0 ? q : 1;
  };

  const getSelectedToppingPrice = () => {
    let sum = 0;
    root.querySelectorAll('input[name="toppings"]:checked').forEach((cb) => {
      const p = parseFloat(cb.getAttribute('data-price') || '0');
      if (Number.isFinite(p)) sum += p;
    });
    return sum;
  };

  const formatVnd = (n) => {
    try {
      return Math.round(n).toLocaleString('vi-VN') + ' VND';
    } catch {
      return Math.round(n) + ' VND';
    }
  };

  const recalc = () => {
    const base = getBasePrice();
    const toppings = getSelectedToppingPrice();
    const qty = getQty();
    const unit = base + toppings;
    const total = unit * qty;

    if (basePriceEl) basePriceEl.textContent = formatVnd(base);
    if (toppingsTotalEl) toppingsTotalEl.textContent = formatVnd(toppings);
    if (totalEl) totalEl.textContent = formatVnd(total);
  };

  // Legacy size variants: selecting size can change base price and which productId is added.
  const variantHidden = root.querySelector('input[name="variantProductId"]');
  root.querySelectorAll('input[name="size"][data-variant-product-id]').forEach((r) => {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      const pid = r.getAttribute('data-variant-product-id');
      const price = parseFloat(r.getAttribute('data-variant-price') || '0');
      if (pid && variantHidden) variantHidden.value = String(pid);
      if (Number.isFinite(price) && price > 0) root.setAttribute('data-base-price', String(price));
      recalc();
    });
  });

  // If variantProductId exists, ensure the form submits to the chosen productId.
  if (cartForm && variantHidden) {
    cartForm.addEventListener('submit', () => {
      const pid = parseInt(variantHidden.value || '', 10);
      if (Number.isFinite(pid) && pid > 0) {
        cartForm.setAttribute('action', '/cart/add/' + encodeURIComponent(String(pid)));
      }
    });
  }

  if (btnMinus && qtyInput) {
    btnMinus.addEventListener('click', () => {
      const q = getQty();
      qtyInput.value = String(Math.max(1, q - 1));
      recalc();
    });
  }

  if (btnPlus && qtyInput) {
    btnPlus.addEventListener('click', () => {
      const q = getQty();
      qtyInput.value = String(q + 1);
      recalc();
    });
  }

  if (qtyInput) {
    qtyInput.addEventListener('change', recalc);
    qtyInput.addEventListener('input', recalc);
  }

  root.querySelectorAll('input[name="toppings"]').forEach((cb) => {
    cb.addEventListener('change', recalc);
  });

  // Quick add-ons: click a suggestion to toggle its checkbox
  root.querySelectorAll('[data-quick-addon]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const slug = btn.getAttribute('data-quick-addon');
      if (!slug) return;
      const cb = root.querySelector(`input[name="toppings"][value="${CSS.escape(slug)}"]`);
      if (cb) {
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  });

  // Buy now: set hidden field so /cart/add redirects to /cart
  const buyNowBtn = root.querySelector('[data-buy-now]');
  const buyNowInput = root.querySelector('input[name="buyNow"]');
  if (buyNowBtn && buyNowInput) {
    buyNowBtn.addEventListener('click', () => {
      buyNowInput.value = '1';
    });
  }

  recalc();
});

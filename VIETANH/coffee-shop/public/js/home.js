document.addEventListener('DOMContentLoaded', () => {
  const pageSize = 4; // items per page
  document.querySelectorAll('.product-list').forEach(list => {
    const slug = list.dataset.slug;
    const items = Array.from(list.querySelectorAll('.product-item'));
    const total = items.length;
    const showingCountEl = list.querySelector('.showing-count');
    let pageIndex = 0;

    // Only apply paging when the UI controls exist.
    const prevBtn = list.querySelector('.prev-btn');
    const nextBtn = list.querySelector('.next-btn');
    if (!prevBtn && !nextBtn) return;

    function renderPage() {
      const start = pageIndex * pageSize;
      const end = start + pageSize;
      items.forEach((it, idx) => {
        it.style.display = (idx >= start && idx < end) ? '' : 'none';
      });
      if (showingCountEl) showingCountEl.textContent = Math.min(end, total) + '/' + total;
    }

    prevBtn && prevBtn.addEventListener('click', () => {
      if (pageIndex > 0) { pageIndex--; renderPage(); }
    });
    nextBtn && nextBtn.addEventListener('click', () => {
      if ((pageIndex+1)*pageSize < total) { pageIndex++; renderPage(); }
    });

    // initial render
    renderPage();
  });
});

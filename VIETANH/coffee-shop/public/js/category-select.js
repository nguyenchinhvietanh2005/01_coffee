document.addEventListener('DOMContentLoaded', () => {
  const sel = document.getElementById('category-compact-select');
  if (!sel) return;
  sel.addEventListener('change', (e) => {
    const val = e.target.value;
    if (!val) return;
    // navigate to products listing for the category
    const url = '/products?category=' + encodeURIComponent(val);
    // collapse sidebar if present
    const aside = document.querySelector('aside');
    if (aside) {
      aside.style.display = 'none';
      // add a small 'show categories' button to bring it back
      if (!document.getElementById('show-cats-btn')) {
        const btn = document.createElement('button');
        btn.id = 'show-cats-btn';
        btn.className = 'btn btn-sm btn-outline-secondary ms-2';
        btn.textContent = 'Hiện danh mục';
        btn.addEventListener('click', () => { aside.style.display = ''; btn.remove(); });
        // put it near the select
        sel.parentNode.appendChild(btn);
      }
    }
    window.location.href = url;
  });
});

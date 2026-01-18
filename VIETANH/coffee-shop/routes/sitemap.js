const express = require('express');
const router = express.Router();

router.get('/', (req, res) => {
  const urls = [
    { url: '/', title: 'Trang chủ' },
    { url: '/products?category=all', title: 'Sản phẩm - Tất cả' },
    { url: '/products?category=do-an-vat', title: 'Sản phẩm - Đồ ăn vặt' },
    { url: '/products?category=do-uong', title: 'Sản phẩm - Đồ uống' },
    { url: '/news', title: 'Tin tức' },
    { url: '/contact', title: 'Liên hệ' },
    { url: '/account', title: 'Tài khoản' }
  ];
  res.render('sitemap', { urls });
});

module.exports = router;

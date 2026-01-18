module.exports = {
  ensureAuthenticated: (req, res, next) => {
    if (req.session && req.session.user) return next();
    const nextUrl = encodeURIComponent(req.originalUrl || '/');
    res.redirect('/auth/login?next=' + nextUrl);
  },
  ensureAdmin: (req, res, next) => {
    if (!req.session || !req.session.user) {
      const nextUrl = encodeURIComponent(req.originalUrl || '/admin');
      return res.redirect('/auth/login?next=' + nextUrl + '&admin=1');
    }
    if (req.session.user.role === 'admin') return next();

    const status = 403;
    if (req.accepts('html')) return res.status(status).render('error', { status, message: 'Bạn không có quyền truy cập trang quản trị.' });
    if (req.accepts('json')) return res.status(status).json({ error: 'Forbidden' });
    res.status(status).type('txt').send('Forbidden');
  }
};

const express = require('express');
const router = express.Router();
const { models } = require('../models');

router.get('/', async (req, res) => {
  const type = req.query.type || 'all';
  let where = {};
  if (type === 'news') where.type = 'news';
  if (type === 'announcement') where.type = 'announcement';
  const posts = await models.News.findAll({ where, order: [['publishedAt','DESC']] });
  res.render('news', { posts, type });
});

router.get('/:slug', async (req, res) => {
  const post = await models.News.findOne({ where: { slug: req.params.slug } });
  if (!post) return res.status(404).send('Not found');
  res.render('news_detail', { post });
});

module.exports = router;

const express = require('express');
const router = express.Router();
const { models } = require('../models');

router.get('/', (req, res) => res.render('contact'));

router.post('/', async (req, res) => {
  const { name, email, message } = req.body;
  await models.Contact.create({ name, email, message });
  res.render('contact', { success: true });
});

module.exports = router;

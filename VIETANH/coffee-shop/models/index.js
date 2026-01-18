const { Sequelize, DataTypes } = require('sequelize');
const path = require('path');

const dbPath = path.join(__dirname, '..', 'database.sqlite');
const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: dbPath,
  logging: false
});

const models = {};

models.User = require('./user')(sequelize, DataTypes);
models.Category = require('./category')(sequelize, DataTypes);
models.Product = require('./product')(sequelize, DataTypes);
models.Order = require('./order')(sequelize, DataTypes);
models.OrderItem = require('./orderItem')(sequelize, DataTypes);
models.News = require('./news')(sequelize, DataTypes);
models.Contact = require('./contact')(sequelize, DataTypes);
models.Cart = require('./cart')(sequelize, DataTypes);
models.CartItem = require('./cartItem')(sequelize, DataTypes);

// associations
models.Category.hasMany(models.Product, { foreignKey: 'categoryId' });
models.Product.belongsTo(models.Category, { foreignKey: 'categoryId' });

models.User.hasMany(models.Order, { foreignKey: 'userId' });
models.Order.belongsTo(models.User, { foreignKey: 'userId' });

models.Order.hasMany(models.OrderItem, { foreignKey: 'orderId' });
models.OrderItem.belongsTo(models.Order, { foreignKey: 'orderId' });

models.Product.hasMany(models.OrderItem, { foreignKey: 'productId' });
models.OrderItem.belongsTo(models.Product, { foreignKey: 'productId' });

// carts
models.User.hasOne(models.Cart, { foreignKey: 'userId' });
models.Cart.belongsTo(models.User, { foreignKey: 'userId' });
models.Cart.hasMany(models.CartItem, { foreignKey: 'cartId', as: 'items' });
models.CartItem.belongsTo(models.Cart, { foreignKey: 'cartId' });
models.Product.hasMany(models.CartItem, { foreignKey: 'productId' });
models.CartItem.belongsTo(models.Product, { foreignKey: 'productId' });

// news, contact (no complex associations)

module.exports = { sequelize, models };

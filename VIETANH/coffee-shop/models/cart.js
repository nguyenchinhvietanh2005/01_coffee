module.exports = (sequelize, DataTypes) => {
  const Cart = sequelize.define('Cart', {
    userId: { type: DataTypes.INTEGER, allowNull: false }
  }, { timestamps: true });

  Cart.associate = models => {
    Cart.belongsTo(models.User, { foreignKey: 'userId' });
    Cart.hasMany(models.CartItem, { foreignKey: 'cartId', as: 'items', onDelete: 'CASCADE' });
  };

  return Cart;
};

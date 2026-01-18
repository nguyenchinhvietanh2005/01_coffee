module.exports = (sequelize, DataTypes) => {
  const OrderItem = sequelize.define('OrderItem', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    orderId: { type: DataTypes.INTEGER, allowNull: false },
    productId: { type: DataTypes.INTEGER, allowNull: false },
    quantity: { type: DataTypes.INTEGER, defaultValue: 1 },
    unitPrice: { type: DataTypes.DECIMAL(10,2), defaultValue: 0 },
    subtotal: { type: DataTypes.DECIMAL(10,2), defaultValue: 0 },
    // Variant choices
    size: { type: DataTypes.STRING, allowNull: true },
    toppings: { type: DataTypes.TEXT, allowNull: true }, // JSON array string of topping slugs/names
    sweetness: { type: DataTypes.STRING, allowNull: true }
  });
  return OrderItem;
};

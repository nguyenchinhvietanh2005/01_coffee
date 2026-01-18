module.exports = (sequelize, DataTypes) => {
  const Order = sequelize.define('Order', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    userId: { type: DataTypes.INTEGER, allowNull: false },
    totalAmount: { type: DataTypes.DECIMAL(10,2), defaultValue: 0 },
    subtotalAmount: { type: DataTypes.DECIMAL(10,2), defaultValue: 0 },
    discountAmount: { type: DataTypes.DECIMAL(10,2), defaultValue: 0 },
    shippingFee: { type: DataTypes.DECIMAL(10,2), defaultValue: 0 },
    voucherCode: { type: DataTypes.STRING },
    status: { type: DataTypes.STRING, defaultValue: 'pending' },
    address: { type: DataTypes.TEXT },
    phone: { type: DataTypes.STRING }
  });
  return Order;
};

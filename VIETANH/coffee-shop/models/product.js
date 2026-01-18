module.exports = (sequelize, DataTypes) => {
  const Product = sequelize.define('Product', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    name: { type: DataTypes.STRING, allowNull: false },
    slug: { type: DataTypes.STRING, allowNull: false },
    description: { type: DataTypes.TEXT },
    price: { type: DataTypes.DECIMAL(10,2), allowNull: false, defaultValue: 0 },
      // stock removed: products are variants by size/toppings
      availableSizes: { type: DataTypes.TEXT, allowNull: true }, // JSON array string of sizes e.g. ["M","L"]
      availableToppings: { type: DataTypes.TEXT, allowNull: true }, // JSON array string of topping slugs available for this product
    imageUrl: { type: DataTypes.STRING },
    isFeatured: { type: DataTypes.BOOLEAN, defaultValue: false },
    salesCount: { type: DataTypes.INTEGER, defaultValue: 0 }
  });
  return Product;
};

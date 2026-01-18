module.exports = (sequelize, DataTypes) => {
  const News = sequelize.define('News', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    title: { type: DataTypes.STRING, allowNull: false },
    slug: { type: DataTypes.STRING, allowNull: false },
    content: { type: DataTypes.TEXT },
    imageUrl: { type: DataTypes.STRING },
    publishedAt: { type: DataTypes.DATE },
    type: { type: DataTypes.STRING, defaultValue: 'news' }
  });
  return News;
};

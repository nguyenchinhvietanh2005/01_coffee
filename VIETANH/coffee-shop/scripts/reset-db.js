const fs = require('fs');
const path = require('path');
const dbPath = path.join(__dirname, '..', 'database.sqlite');
if (!fs.existsSync(dbPath)) {
  console.log('No database.sqlite found. Nothing to reset.');
  process.exit(0);
}
const bak = dbPath + '.bak.' + Date.now();
fs.copyFileSync(dbPath, bak);
console.log('Backup created:', bak);
fs.unlinkSync(dbPath);
console.log('database.sqlite removed. Next run will recreate DB and seed.');

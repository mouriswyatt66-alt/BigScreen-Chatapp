const config = require('../../shared/config');
const { db } = require('../src/db');

const username = process.argv[2];

console.log('');
console.log('=== Admin Secret Key ===');
console.log(config.adminSecret);
console.log('(stored in .secrets.json at the project root)');
console.log('');

if (username) {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user) {
    console.log(`User "${username}" not found.`);
    process.exit(1);
  }
  db.prepare('UPDATE users SET is_admin = 1, disabled = 0 WHERE id = ?').run(user.id);
  console.log(`User "${username}" is now an administrator.`);
} else {
  console.log('Tip: run "npm run reset-admin <username>" to grant that user admin rights.');
}
process.exit(0);

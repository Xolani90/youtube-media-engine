#!/usr/bin/env node
// Usage:
//   node scripts/backup-db.mjs backup <dbPath> <backupPath> [--force]
//   node scripts/backup-db.mjs verify <dbPath>
//   node scripts/backup-db.mjs restore <backupPath> <targetPath> [--force]
// Stop the application before a forced restore. Never run against a
// database the application is writing to with --force blindly.
import { backupDatabase, verifyDatabaseFile, restoreDatabase } from '../src/state/databaseBackup.js';

const [cmd, a, b, ...rest] = process.argv.slice(2);
const force = rest.includes('--force');
try {
  if (cmd === 'backup' && a && b) {
    console.log(JSON.stringify(await backupDatabase(a, b, { force })));
  } else if (cmd === 'verify' && a) {
    console.log(JSON.stringify(verifyDatabaseFile(a)));
  } else if (cmd === 'restore' && a && b) {
    console.log(JSON.stringify(restoreDatabase(a, b, { force })));
  } else {
    console.error('usage: backup|verify|restore ... (see file header)');
    process.exit(2);
  }
} catch (e) {
  console.error(`backup-db ${cmd} failed: ${e.message}`);
  process.exit(1);
}

import Database from 'better-sqlite3';
import path from 'node:path';
import { getDb, initSchema, withTransaction } from './postgres-db.js';

const tableColumns = {
  companies: ['id', 'name', 'country', 'regime_tva', 'created_at', 'currency', 'ninea', 'tva_rate', 'phone', 'address', 'legal_form', 'activity'],
  users: ['id', 'company_id', 'whatsapp_number', 'name', 'role', 'email', 'password_hash'],
  accounts: ['company_id', 'code', 'label', 'class', 'type'],
  journal_entries: ['id', 'company_id', 'entry_date', 'description', 'type', 'montant', 'source', 'confidence', 'status', 'created_at'],
  journal_lines: ['entry_id', 'account_code', 'debit_amount', 'credit_amount', 'label'],
  conversations: ['company_id', 'message_raw', 'response_json', 'created_at'],
  auth_sessions: ['token_hash', 'user_id', 'expires_at', 'created_at']
};
const conflictKeys = {
  companies: 'id', users: 'id', accounts: 'company_id, code',
  journal_entries: 'id', auth_sessions: 'token_hash'
};

async function main() {
  const sqlitePath = process.env.DATABASE_PATH || './xidmatech.db';
  const absolutePath = path.isAbsolute(sqlitePath) ? sqlitePath : path.resolve(process.cwd(), sqlitePath);
  const legacy = new Database(absolutePath, { readonly: true, fileMustExist: true });
  const postgres = getDb();
  try {
    await initSchema(postgres);
    const target = await postgres.query(`SELECT
      (SELECT COUNT(*) FROM companies) AS companies,
      (SELECT COUNT(*) FROM users) AS users,
      (SELECT COUNT(*) FROM accounts) AS accounts,
      (SELECT COUNT(*) FROM journal_entries) AS entries,
      (SELECT COUNT(*) FROM journal_lines) AS lines,
      (SELECT COUNT(*) FROM conversations) AS conversations,
      (SELECT COUNT(*) FROM auth_sessions) AS sessions`);
    const counts = target.rows[0];
    const empty = ['companies', 'users', 'accounts', 'entries', 'lines', 'conversations', 'sessions']
      .every(key => Number(counts[key]) === 0);
    if (!empty) {
      throw new Error('La base PostgreSQL contient déjà des données. Import annulé pour éviter les doublons.');
    }
    await withTransaction(postgres, async tx => {
      for (const [table, columns] of Object.entries(tableColumns)) {
        const sourceTables = legacy.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!sourceTables) continue;
        const rows = legacy.prepare(`SELECT * FROM ${table}`).all();
        for (const row of rows) {
          const present = columns.filter(column => Object.hasOwn(row, column));
          const values = present.map(column => row[column]);
          const placeholders = present.map((_, index) => `$${index + 1}`).join(', ');
          const names = present.map(column => `"${column}"`).join(', ');
          const conflictKey = conflictKeys[table];
          const updates = present.slice(1).map(column => `"${column}" = EXCLUDED."${column}"`).join(', ');
          const onConflict = conflictKey
            ? ` ON CONFLICT (${conflictKey}) DO UPDATE SET ${present.slice(1).map(column => `"${column}" = EXCLUDED."${column}"`).join(', ')}`
            : '';
          const sql = `INSERT INTO "${table}" (${names}) VALUES (${placeholders})${onConflict}`;
          await tx.query(sql, values);
        }
      }
    });
    console.log(`Import SQLite → PostgreSQL terminé depuis ${path.basename(absolutePath)}.`);
  } finally {
    legacy.close();
    await postgres.end();
  }
}

main().catch(error => {
  console.error('Échec de l’import SQLite vers PostgreSQL :', error.message);
  process.exitCode = 1;
});

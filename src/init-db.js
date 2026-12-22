import { getDb, initSchema, SYSCOHADA_ACCOUNTS } from './postgres-db.js';

async function main() {
  const db = getDb();
  try {
    await initSchema(db);
    console.log(`Schéma PostgreSQL prêt. ${SYSCOHADA_ACCOUNTS.length} comptes SYSCOHADA seront ajoutés à chaque nouvelle entreprise.`);
  } finally {
    await db.end();
  }
}

main().catch(error => {
  console.error('Erreur lors de l’initialisation PostgreSQL :', error.message);
  process.exitCode = 1;
});

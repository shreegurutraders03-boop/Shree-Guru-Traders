import 'dotenv/config';
import Database from 'better-sqlite3';
import path from 'path';
import { createDatabase } from '../db';

/**
 * One-time migration utility: copies all rows from local SQLite (sgt_database.sqlite)
 * into Supabase PostgreSQL (DATABASE_URL) in foreign-key dependency order.
 *
 * Usage:
 *   DATABASE_URL="postgresql://..." npm run db:migrate:supabase
 */
const TABLES_IN_FK_ORDER: Array<{ name: string; conflictCol: string; updateOnConflict?: boolean }> = [
  { name: 'users', conflictCol: 'id', updateOnConflict: true },
  { name: 'company_settings', conflictCol: 'id', updateOnConflict: true },
  { name: 'policy_versions', conflictCol: 'id' },
  { name: 'number_series', conflictCol: 'id', updateOnConflict: true },
  { name: 'issued_numbers_log', conflictCol: 'id' },
  { name: 'audit_logs', conflictCol: 'id' },
  { name: 'accounts', conflictCol: 'id' },
  { name: 'commodities', conflictCol: 'id' },
  { name: 'parties', conflictCol: 'id' },
  { name: 'bank_accounts', conflictCol: 'id' },
  { name: 'journal_entries', conflictCol: 'id' },
  { name: 'journal_lines', conflictCol: 'id' },
  { name: 'stock_movements', conflictCol: 'id' },
  { name: 'cheques', conflictCol: 'id' },
  { name: 'bank_statement_lines', conflictCol: 'id' },
  { name: 'loans', conflictCol: 'id' },
  { name: 'loan_transactions', conflictCol: 'id' },
  { name: 'farmer_pattis', conflictCol: 'id' },
  { name: 'farmer_patti_items', conflictCol: 'id' },
  { name: 'kharidi_pattis', conflictCol: 'id' },
  { name: 'kharidi_patti_items', conflictCol: 'id' },
  { name: 'dalali_vikri_pattis', conflictCol: 'id' },
  { name: 'dalali_vikri_items', conflictCol: 'id' },
  { name: 'dalali_kharidi_pattis', conflictCol: 'id' },
  { name: 'dalali_kharidi_items', conflictCol: 'id' },
  { name: 'cash_credit_bills', conflictCol: 'id' },
  { name: 'cash_credit_bill_items', conflictCol: 'id' },
  { name: 'collections_receipts', conflictCol: 'id' },
  { name: 'expenses_commitments', conflictCol: 'id' },
  { name: 'day_closes', conflictCol: 'business_date' },
  { name: 'sms_logs', conflictCol: 'id' },
  { name: 'schema_migrations', conflictCol: 'id' },
];

async function migrateSqliteToSupabase() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl || (!databaseUrl.startsWith('postgres://') && !databaseUrl.startsWith('postgresql://'))) {
    throw new Error('DATABASE_URL environment variable must be set to your Supabase PostgreSQL connection string.');
  }

  const sqlitePath = process.env.SGT_DB_PATH ?? path.resolve(process.cwd(), 'sgt_database.sqlite');
  console.log(`Reading source SQLite database: ${sqlitePath}`);
  const sqlite = new Database(sqlitePath, { readonly: true });

  console.log('Connecting to Supabase PostgreSQL & ensuring schema...');
  const pg = await createDatabase(databaseUrl);

  const summary: Record<string, number> = {};

  try {
    await pg.transaction(async (tx) => {
      for (const tbl of TABLES_IN_FK_ORDER) {
        const exists = sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
          .get(tbl.name);
        if (!exists) continue;

        const rows = sqlite.prepare(`SELECT * FROM ${tbl.name}`).all() as Record<string, unknown>[];
        if (rows.length === 0) {
          summary[tbl.name] = 0;
          continue;
        }

        const cols = Object.keys(rows[0]);
        const placeholders = cols.map(() => '?').join(', ');
        const colList = cols.join(', ');

        let conflictClause = `ON CONFLICT (${tbl.conflictCol}) DO NOTHING`;
        if (tbl.updateOnConflict) {
          const updates = cols
            .filter((c) => c !== tbl.conflictCol)
            .map((c) => `${c} = EXCLUDED.${c}`)
            .join(', ');
          conflictClause = `ON CONFLICT (${tbl.conflictCol}) DO UPDATE SET ${updates}`;
        }

        const insertSql = `INSERT INTO ${tbl.name} (${colList}) VALUES (${placeholders}) ${conflictClause}`;
        let count = 0;
        for (const row of rows) {
          const values = cols.map((c) => row[c] ?? null);
          await tx.run(insertSql, ...values);
          count++;
        }
        summary[tbl.name] = count;
        console.log(`  ✓ ${tbl.name}: ${count} rows migrated`);
      }
    });

    console.log('\nMigration complete! Summary:', JSON.stringify(summary, null, 2));
  } finally {
    sqlite.close();
    await pg.close();
  }
}

migrateSqliteToSupabase().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});

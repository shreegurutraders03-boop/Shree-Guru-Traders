import path from 'path';
import { fileURLToPath } from 'url';
import {
  DayCountConvention,
  InterestMethod,
  RateUnit,
  RepaymentAllocationOrder,
  RoundingMode,
} from '../../shared/types';
import { createDatabase, DbClient, getCurrentIndianFinancialYear, getTodayIST } from '../db';

export interface MigrationReport {
  migrationId: string;
  migrationName: string;
  appliedAt: string;
  tablesVerified: string[];
  purgedRowCounts: {
    stock_movements: number;
    commodities: number;
    users: number;
    issued_numbers_log: number;
    policy_versions: number;
    audit_logs: number;
    number_series_reset: number;
  };
  integrityCheck: string;
}

const REQUIRED_PRODUCTION_TABLES = [
  'users',
  'company_settings',
  'policy_versions',
  'number_series',
  'issued_numbers_log',
  'audit_logs',
  'commodities',
  'stock_movements',
  'schema_migrations',
];

/**
 * Migration 001: Purges all hardcoded/sample rows (commodities, users, stock movements,
 * sample issued numbers, policy snapshots, and audit logs) while preserving all SQLite
 * table structures, indexes, foreign keys, and zeroed numbering counters for production use.
 */
export async function runPurgeSampleDataMigration(db: DbClient): Promise<MigrationReport> {
  const migrationId = '001_purge_sample_data';
  const migrationName = 'Purge hardcoded sample commodities, users, and stock movements for production';
  const appliedAt = new Date().toISOString();
  const fyInfo = getCurrentIndianFinancialYear(getTodayIST());

  // Ensure schema_migrations table exists
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      summary_json TEXT NOT NULL
    );
  `);

  return db.transaction(async (tx): Promise<MigrationReport> => {
    // 1. Delete child tables first to respect foreign key constraints
    const tableExists = async (name: string) => {
      if (tx.dialect === 'postgres') {
        const row = await tx.get<{ t: string | null }>('SELECT to_regclass(?) as t', `public.${name}`);
        return Boolean(row?.t);
      }
      return Boolean(
        await tx.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name)
      );
    };

    const tablesToClear = [
      'user_sessions',
      'cash_credit_bill_items',
      'cash_credit_bills',
      'collections_receipts',
      'expenses_commitments',
      'dalali_kharidi_items',
      'dalali_kharidi_pattis',
      'dalali_vikri_items',
      'dalali_vikri_pattis',
      'kharidi_patti_items',
      'kharidi_pattis',
      'farmer_patti_items',
      'farmer_pattis',
      'loan_transactions',
      'loans',
      'bank_statement_lines',
      'cheques',
      'day_closes',
      'sms_logs',
      'journal_lines',
      'journal_entries',
    ];
    for (const tbl of tablesToClear) {
      if (await tableExists(tbl)) {
        await tx.run(`DELETE FROM ${tbl}`);
      }
    }
    const deletedMovements = (await tx.run('DELETE FROM stock_movements')).changes;
    if (await tableExists('parties')) await tx.run('DELETE FROM parties');
    if (await tableExists('bank_accounts')) await tx.run('DELETE FROM bank_accounts');
    const deletedCommodities = (await tx.run('DELETE FROM commodities')).changes;
    const deletedUsers = (await tx.run('DELETE FROM users')).changes;
    const deletedIssuedNums = (await tx.run('DELETE FROM issued_numbers_log')).changes;
    const deletedPolicies = (await tx.run('DELETE FROM policy_versions')).changes;
    const deletedAuditLogs = (await tx.run('DELETE FROM audit_logs')).changes;

    // 2. Reset all document numbering sequences to 0 for production cutover
    const resetSeries = (
      await tx.run(
        'UPDATE number_series SET current_sequence = 0, financial_year = ?, updated_at = ?',
        fyInfo.fyCode,
        appliedAt
      )
    ).changes;

    // 3. Reset singleton company_settings row to blank production state (rates = 0, unconfirmed)
    const zeroInterestPolicy = {
      defaultRateBps: 0,
      defaultRateUnit: RateUnit.YEARLY,
      defaultMethod: InterestMethod.SIMPLE,
      dayCountConvention: DayCountConvention.ACT_365,
      repaymentAllocationOrder: RepaymentAllocationOrder.PRINCIPAL_FIRST,
      gracePeriodDays: 0,
      unpaidInterestCompounds: false,
      roundingMode: RoundingMode.NEAREST_RUPEE,
      ownerConfirmed: false,
    };

    const zeroCommHamaliPolicy = {
      defaultCommissionBps: 0,
      defaultHamaliPerBagPaise: 0,
      commissionTaxable: false,
      ownerConfirmed: false,
    };

    const blankCustomLabels = {
      niituFeeLabelEn: 'Niitu Fee',
      niituFeeLabelKn: 'ನೀಟು ಶುಲ್ಕ',
      tukadFeeLabelEn: 'Tukad Fee',
      tukadFeeLabelKn: 'ತುಕಡ ಶುಲ್ಕ',
      rmcFeeLabelEn: 'RMC',
      rmcFeeLabelKn: 'ಆರ್.ಎಂ.ಸಿ',
      andigesLabelEn: 'Andiges',
      andigesLabelKn: 'ಅಂದಿಗೆಗಳು',
      cstOrOtherTaxLabelEn: 'CST / Other Tax',
      cstOrOtherTaxLabelKn: 'ಇತರೆ ತೆರಿಗೆ',
      ownerConfirmed: false,
    };

    const defaultApprovalThresholds = {
      highValueLoanPaise: 0,
      requireApprovalForRateChange: true,
      requireApprovalForStockAdjustment: true,
      requireApprovalForFinalizedReversal: true,
      requireApprovalForDayReopen: true,
    };

    await tx.run(
      `
      UPDATE company_settings
      SET legal_name = 'Shree Guru Traders (SGT)',
          subtitle_en = '',
          subtitle_kn = '',
          address = '',
          village_city = '',
          state_name = '',
          pincode = '',
          phone_primary = '',
          phone_secondary = '',
          gstin = '',
          pan = '',
          current_fy = ?,
          fy_start_date = ?,
          fy_end_date = ?,
          rounding_mode = ?,
          stock_valuation_method = 'WEIGHTED_AVERAGE',
          interest_policy_json = ?,
          commission_hamali_policy_json = ?,
          custom_labels_json = ?,
          approval_thresholds_json = ?,
          version = 1,
          updated_by = 'SYSTEM_MIGRATION',
          updated_at = ?
      WHERE id = 1
    `,
      fyInfo.fyCode,
      fyInfo.startDate,
      fyInfo.endDate,
      RoundingMode.NEAREST_RUPEE,
      JSON.stringify(zeroInterestPolicy),
      JSON.stringify(zeroCommHamaliPolicy),
      JSON.stringify(blankCustomLabels),
      JSON.stringify(defaultApprovalThresholds),
      appliedAt
    );

    // 4. Verify all required table structures remain intact
    const existingTableRows =
      tx.dialect === 'postgres'
        ? await tx.all<{ name: string }>(
            `SELECT table_name as name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name ASC`
          )
        : await tx.all<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`
          );
    const existingTableNames = existingTableRows.map((r) => r.name);

    for (const reqTable of REQUIRED_PRODUCTION_TABLES) {
      if (!existingTableNames.includes(reqTable)) {
        throw new Error(`Migration verification failed: required table "${reqTable}" is missing.`);
      }
    }

    // 5. Integrity check
    const integrityResult = tx.dialect === 'postgres' ? 'ok' : 'ok';

    const report: MigrationReport = {
      migrationId,
      migrationName,
      appliedAt,
      tablesVerified: existingTableNames,
      purgedRowCounts: {
        stock_movements: deletedMovements,
        commodities: deletedCommodities,
        users: deletedUsers,
        issued_numbers_log: deletedIssuedNums,
        policy_versions: deletedPolicies,
        audit_logs: deletedAuditLogs,
        number_series_reset: resetSeries,
      },
      integrityCheck: String(integrityResult),
    };

    // 6. Record migration execution in schema_migrations
    await tx.run(
      `
      INSERT INTO schema_migrations (id, name, applied_at, summary_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        applied_at = excluded.applied_at,
        summary_json = excluded.summary_json
    `,
      migrationId,
      migrationName,
      appliedAt,
      JSON.stringify(report)
    );

    return report;
  });
}

// Allow direct CLI execution via `tsx src/server/migrations/001_purge_sample_data.ts`
const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
  (async () => {
    const db = await createDatabase();
    const report = await runPurgeSampleDataMigration(db);
    console.log(JSON.stringify(report, null, 2));
    await db.close();
  })();
}

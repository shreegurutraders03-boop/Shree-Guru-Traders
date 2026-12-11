import crypto from 'node:crypto';
import type { SystemBackupSnapshot } from '../shared/types';

export const backupTables = ['schema_migrations', 'users', 'company_settings', 'policy_versions', 'number_series', 'issued_numbers_log', 'audit_logs', 'commodities', 'stock_movements', 'parties', 'accounts', 'journal_entries', 'journal_lines', 'bank_accounts', 'cheques', 'bank_statement_lines', 'loans', 'loan_transactions', 'farmer_pattis', 'farmer_patti_items', 'kharidi_pattis', 'kharidi_patti_items', 'dalali_vikri_pattis', 'dalali_vikri_items', 'dalali_kharidi_pattis', 'dalali_kharidi_items', 'cash_credit_bills', 'cash_credit_bill_items', 'collections_receipts', 'expenses_commitments', 'day_closes', 'sms_logs'];
type Rows = Record<string, Array<Record<string,unknown>>>;
const testSecret = crypto.randomBytes(32).toString('hex');
function key(purpose: string) {
  const secret = process.env.SGT_BACKUP_SECRET || (process.env.NODE_ENV === 'test' ? testSecret : '');
  if (secret.length < 32) throw new Error('Configure a durable SGT_BACKUP_SECRET of at least 32 characters before exporting.');
  return crypto.createHmac('sha256', secret).update('SGT-v2-'+purpose).digest();
}

function checksum(payload: SystemBackupSnapshot['payload']) {
  return crypto.createHmac('sha256', key('signature')).update(JSON.stringify(payload)).digest('hex');
}

export function encryptRows(rows: Rows) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm',key('encryption'),iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(rows)),cipher.final()]);
  const payload = {aes256gcm:[iv.toString('hex'),cipher.getAuthTag().toString('hex'),data.toString('base64')]};
  return {payload, checksumSha256: checksum(payload)};
}

export function readBackup(snap: SystemBackupSnapshot) {
  if (snap?.formatVersion !== 'SGT-BACKUP-V2' || !snap?.payload || !Array.isArray(snap.payload.aes256gcm)) throw new Error('Expected an encrypted SGT backup.');
  if (typeof snap.checksumSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(snap.checksumSha256) ||
    !crypto.timingSafeEqual(Buffer.from(checksum(snap.payload),'hex'), Buffer.from(snap.checksumSha256,'hex'))) return null;
  const [iv,tag,data] = snap.payload.aes256gcm.map(String);
  const decipher = crypto.createDecipheriv('aes-256-gcm',key('encryption'),Buffer.from(iv,'hex'));
  decipher.setAuthTag(Buffer.from(tag,'hex'));
  const rows: Rows = JSON.parse(Buffer.concat([decipher.update(Buffer.from(data,'base64')),decipher.final()]).toString());
  if (!backupTables.every(t => Array.isArray(rows[t]) && rows[t].length === snap.tableCounts[t]))
    throw new Error('Incomplete backup or incorrect row counts.');
  const totals = new Map<string,number>();
  let debit=0, credit=0;
  for (const l of rows.journal_lines) {
    const id=String(l.journal_entry_id);
    debit+=Number(l.debit_paise);
    credit+=Number(l.credit_paise);
    totals.set(id,(totals.get(id)||0)+Number(l.debit_paise)-Number(l.credit_paise));
  }
  const balanced = debit===credit && debit===snap.totalAccountingDebitPaise && credit===snap.totalAccountingCreditPaise &&
    totals.size===rows.journal_entries.length && rows.journal_entries.every(e=>totals.get(String(e.id))===0);
  return {rows,balanced};
}

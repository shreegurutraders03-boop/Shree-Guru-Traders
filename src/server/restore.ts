import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { backupTables, readBackup } from './backup';
import { initializeSchemaAndBaseline, SqliteDbClient } from './db';
import type { SystemBackupSnapshot } from '../shared/types';

// Build an independent SQLite image. This never opens the configured business database.
export async function restoreImage(snapshot: SystemBackupSnapshot) {
  const decoded = readBackup(snapshot);
  if (!decoded?.balanced) throw new Error('Backup signature or journal check failed.');
  const raw = new Database(':memory:');
  try {
    raw.pragma('foreign_keys = ON');
    await initializeSchemaAndBaseline(new SqliteDbClient(raw, true));
    raw.transaction(() => {
      for (const table of [...backupTables].reverse()) raw.prepare('DELETE FROM '+table).run();
      for (const table of backupTables) {
        const columns = raw.pragma('table_info('+table+')') as {name:string}[];
        const names = columns.map(c=>c.name);
        const insert = raw.prepare('INSERT INTO '+table+' ('+names.join(',')+') VALUES ('+names.map(()=>'?').join(',')+')');
        for (const row of decoded.rows[table]) {
          if (Object.keys(row).some(k=>!names.includes(k))) throw new Error('Unsupported column in '+table);
          insert.run(...names.map(n=>row[n] ?? null));
        }
      }
    })();
    if ((raw.pragma('foreign_key_check') as unknown[]).length || raw.pragma('integrity_check',{simple:true}) !== 'ok')
      throw new Error('SQLite integrity check failed.');
    return raw.serialize();
  } finally { raw.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [, , source, target] = process.argv;
  if (!source || !target) throw new Error('Usage: npm run db:restore -- snapshot.json new-file.sqlite');
  const image = await restoreImage(JSON.parse(fs.readFileSync(source,'utf8')));
  fs.writeFileSync(target,image,{flag:'wx',mode:0o600});
  console.log('Restored and checked a new SQLite database. Existing databases were left untouched.');
}

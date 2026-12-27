/** A baseline change without a new schema version bricks every existing workspace.
 * Compare native SQLite objects against the actual Git base, not a self-edited fixture. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
const file='packages/principles-core/src/runtime/store/sqlite-connection.ts';
const base=process.argv[2];
if(!base) throw new Error('Expected the actual PR merge base.');
function inspect(source) {
  const version=source.match(/STATE_DB_SCHEMA_VERSION = '(\d+)'/)?.[1];
  const ddl=source.match(/const STATE_DB_BASELINE_SCHEMA_SQL = `([\s\S]*?)`;/)?.[1];
  if(!version||!ddl)throw new Error('Cannot inspect state baseline source.');
  const db=new Database(':memory:');
  try {
    db.exec(ddl);
    const objects=db.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type,name").all().map(row=>({...row,sql:row.sql.replace(/\s+/g,' ').replace(/ IF NOT EXISTS/g,'').trim()}));
    return {version,objects:JSON.stringify(objects)};
  }finally{db.close();}
}
const previous=inspect(execFileSync('git',['show',`${base}:${file}`],{encoding:'utf8'}));
const current=inspect(readFileSync(file,'utf8'));
if(previous.objects!==current.objects && Number(current.version)<=Number(previous.version)) {
  throw new Error('State database baseline DDL changed without increasing STATE_DB_SCHEMA_VERSION. Provide the explicit versioned installer upgrade and tests.');
}
console.log(`State schema version gate passed (${previous.version} → ${current.version}).`);

import SQLite from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const models = sqliteTable('llm_configs', {
  id: text().primaryKey(),
  name: text().notNull().unique(),
  provider: text().notNull(),
  model: text().notNull(),
  baseUrl: text('base_url').notNull(),
  encrypted: text('api_key_encrypted').notNull(),
  isDefault: integer('is_default', {mode:'boolean'}).notNull()
})
export const spaces = sqliteTable('workspaces', {
  id: text().primaryKey(),
  name: text().notNull().unique(),
  llmConfigId: text('llm_config_id').references(()=>models.id,{onDelete:'set null'})
})

export const turns = sqliteTable('chat_turns',{
  id:integer().primaryKey({autoIncrement:true}),
  workspaceId:text('workspace_id').notNull().references(()=>spaces.id,{onDelete:'cascade'}),
  encrypted:text('payload').notNull()
})

export function database(path: string) {
  mkdirSync(dirname(path), {recursive:true, mode:0o700})
  const sqlite = new SQLite(path)
  sqlite.pragma('foreign_keys=ON')
  sqlite.pragma('journal_mode=WAL')
  const version = sqlite.pragma('user_version',{simple:true})
  if (version === 0) sqlite.transaction(()=>sqlite.exec(`
    CREATE TABLE llm_configs (
      id TEXT PRIMARY KEY NOT NULL, name TEXT UNIQUE NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT NOT NULL,
      api_key_encrypted TEXT NOT NULL, is_default INTEGER NOT NULL CHECK(is_default IN (0,1))
    );
    CREATE UNIQUE INDEX one_default ON llm_configs(is_default) WHERE is_default=1;
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY NOT NULL, name TEXT UNIQUE NOT NULL,
      llm_config_id TEXT REFERENCES llm_configs(id) ON DELETE SET NULL
    );
    PRAGMA user_version=1;
  `))()
  if (version===0 || version===1) sqlite.transaction(()=>sqlite.exec(`
    CREATE TABLE chat_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      payload TEXT NOT NULL
    );
    CREATE INDEX turns_workspace ON chat_turns(workspace_id,id);
    PRAGMA user_version=2;
  `))()
  else if (version !== 2) throw new Error('Unsupported database version')
  return drizzle(sqlite)
}

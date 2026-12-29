// 数据层：node:sqlite（Node 22.5+ 内置），零外部依赖。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PATH = join(HERE, 'data', 'booking.db');

export const DEFAULT_SETTINGS = {
  weekly: {
    '0': [],
    '1': ['20:00'],
    '2': ['20:00'],
    '3': ['20:00'],
    '4': ['20:00'],
    '5': ['20:00'],
    '6': ['10:00'],
  },
  blockedDates: [],
  daysAhead: 30,
};

export function openDb(path = process.env.DB_PATH || DEFAULT_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      title      TEXT NOT NULL DEFAULT '',
      company    TEXT NOT NULL,
      contact    TEXT NOT NULL,
      identity   TEXT NOT NULL DEFAULT '',
      scale      TEXT NOT NULL DEFAULT '',
      industry   TEXT NOT NULL DEFAULT '',
      role       TEXT NOT NULL DEFAULT '',
      business   TEXT NOT NULL DEFAULT '',
      position   TEXT NOT NULL DEFAULT '',
      wechat     TEXT NOT NULL DEFAULT '',
      email      TEXT NOT NULL DEFAULT '',
      problem    TEXT NOT NULL,
      note       TEXT NOT NULL DEFAULT '',
      consent    INTEGER NOT NULL DEFAULT 0,
      slot       TEXT NOT NULL,
      slot_end   TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ip         TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_active_slot
      ON bookings(slot) WHERE status <> 'cancelled';
    CREATE INDEX IF NOT EXISTS idx_bookings_slot ON bookings(slot);
  `);

  // 老库迁移：预约信息从「一个 contact / company」拆成结构化字段。
  const columns = new Set(db.prepare('PRAGMA table_info(bookings)').all().map((r) => r.name));
  const extra = [
    ['title', "TEXT NOT NULL DEFAULT ''"],
    ['identity', "TEXT NOT NULL DEFAULT ''"],
    ['scale', "TEXT NOT NULL DEFAULT ''"],
    ['industry', "TEXT NOT NULL DEFAULT ''"],
    ['role', "TEXT NOT NULL DEFAULT ''"],
    ['business', "TEXT NOT NULL DEFAULT ''"],
    ['position', "TEXT NOT NULL DEFAULT ''"],
    ['wechat', "TEXT NOT NULL DEFAULT ''"],
    ['email', "TEXT NOT NULL DEFAULT ''"],
    ['note', "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [name, def] of extra) {
    if (!columns.has(name)) db.exec(`ALTER TABLE bookings ADD COLUMN ${name} ${def}`);
  }
  return db;
}

export function getSettings(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'availability'").get();
  if (!row) return structuredClone(DEFAULT_SETTINGS);
  try {
    const raw = JSON.parse(row.value);
    const merged = { ...structuredClone(DEFAULT_SETTINGS), ...raw };
    merged.weekly = { ...structuredClone(DEFAULT_SETTINGS.weekly), ...(raw.weekly || {}) };
    return merged;
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function saveSettings(db, settings) {
  db.prepare(
    "INSERT INTO settings(key, value) VALUES('availability', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(JSON.stringify(settings));
}

export const nowIso = () => new Date().toISOString();

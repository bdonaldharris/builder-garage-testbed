import Database from "better-sqlite3";

export function createDatabase(path: string) {
  const database = new Database(path);
  try {
    database.pragma("journal_mode = WAL");
    database.pragma("foreign_keys = ON");
    database.transaction(() => {
      const version = database.pragma("user_version", { simple: true });
      if (version === 2) return;
      if (version !== 0 && version !== 1) throw new Error("Unsupported reading-list database version");
      // Each step upgrades one version, so an older file passes through every step in order.
      if (version === 0) database.exec(`
        CREATE TABLE IF NOT EXISTS reading_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        ALTER TABLE reading_items ADD COLUMN author TEXT;
        ALTER TABLE reading_items ADD COLUMN url TEXT;
        ALTER TABLE reading_items ADD COLUMN status TEXT NOT NULL DEFAULT 'unread'
          CHECK (status IN ('unread', 'reading', 'finished'));
        PRAGMA user_version = 1;
      `);
      database.exec(`
        CREATE TABLE item_tags (
          item_id INTEGER NOT NULL REFERENCES reading_items(id) ON DELETE CASCADE,
          tag TEXT NOT NULL,
          PRIMARY KEY (item_id, tag)
        );
        CREATE INDEX item_tags_by_tag ON item_tags (tag, item_id);
        PRAGMA user_version = 2;
      `);
    }).immediate();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

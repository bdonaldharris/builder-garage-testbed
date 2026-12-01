import Database from "better-sqlite3";

export function createDatabase(path: string) {
  const database = new Database(path);
  try {
    database.pragma("journal_mode = WAL");
    database.transaction(() => {
      const version = database.pragma("user_version", { simple: true });
      if (version === 1) return;
      if (version !== 0) throw new Error("Unsupported reading-list database version");
      database.exec(`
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
    }).immediate();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

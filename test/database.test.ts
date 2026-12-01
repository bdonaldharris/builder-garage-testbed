import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createDatabase } from "../src/database.js";

test("upgrades existing SQLite items and preserves updates across reopen", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reading-list-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "items.sqlite");
  const legacy = new Database(path);
  legacy.exec(`
    CREATE TABLE reading_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO reading_items VALUES (7, 'Kindred', '2026-01-01');
  `);
  legacy.close();
  const upgraded = createDatabase(path);
  assert.deepEqual(upgraded.prepare("SELECT * FROM reading_items").get(), {
    id: 7, title: "Kindred", created_at: "2026-01-01", author: null, url: null, status: "unread",
  });
  upgraded.prepare("UPDATE reading_items SET status = 'finished' WHERE id = 7").run();
  upgraded.close();
  const reopened = createDatabase(path);
  assert.deepEqual(reopened.prepare("SELECT status FROM reading_items WHERE id = 7").get(), {
    status: "finished",
  });
  reopened.close();
});

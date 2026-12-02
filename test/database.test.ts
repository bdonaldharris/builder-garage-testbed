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

test("upgrades version 0 and version 1 files to version 2 with tags, preserving data across reopen", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reading-list-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A version 1 file, as #3's migration left it.
  const path = join(directory, "v1.sqlite");
  const v1 = new Database(path);
  v1.exec(`
    CREATE TABLE reading_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      author TEXT, url TEXT,
      status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'reading', 'finished'))
    );
    INSERT INTO reading_items VALUES (3, 'Dune', '2026-01-02', 'Frank Herbert', NULL, 'reading');
    PRAGMA user_version = 1;
  `);
  v1.close();
  const upgraded = createDatabase(path);
  assert.equal(upgraded.pragma("user_version", { simple: true }), 2);
  assert.deepEqual(upgraded.prepare("SELECT * FROM reading_items").all(), [
    { id: 3, title: "Dune", created_at: "2026-01-02", author: "Frank Herbert", url: null, status: "reading" },
  ]);
  assert.deepEqual(upgraded.prepare("SELECT * FROM item_tags").all(), []);
  upgraded.prepare("INSERT INTO item_tags VALUES (3, 'sci-fi')").run();
  assert.throws(() => upgraded.prepare("INSERT INTO item_tags VALUES (99, 'orphan')").run(), /FOREIGN KEY/);
  upgraded.close();
  const reopened = createDatabase(path);
  assert.equal(reopened.pragma("user_version", { simple: true }), 2);
  assert.deepEqual(reopened.prepare("SELECT * FROM item_tags").all(), [{ item_id: 3, tag: "sci-fi" }]);
  reopened.close();

  // A version 0 file passes through both steps.
  const v0path = join(directory, "v0.sqlite");
  const v0 = new Database(v0path);
  v0.exec("CREATE TABLE reading_items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP); INSERT INTO reading_items VALUES (1, 'Kindred', '2026-01-01');");
  v0.close();
  const fromV0 = createDatabase(v0path);
  assert.equal(fromV0.pragma("user_version", { simple: true }), 2);
  assert.deepEqual(fromV0.prepare("SELECT id, title, status FROM reading_items").all(), [{ id: 1, title: "Kindred", status: "unread" }]);
  fromV0.close();

  // An unknown future version is refused.
  const futurePath = join(directory, "future.sqlite");
  const future = new Database(futurePath);
  future.pragma("user_version = 3");
  future.close();
  assert.throws(() => createDatabase(futurePath), /Unsupported reading-list database version/);
});

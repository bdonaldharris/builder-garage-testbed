import express from "express";
import type Database from "better-sqlite3";

type ReadingItem = {
  id: number;
  title: string;
  created_at: string;
};

export function createApp(database: Database.Database) {
  const app = express();
  app.use(express.json());

  app.get("/health", (_request, response) => {
    response.json({ status: "ok" });
  });

  app.post("/items", (request, response) => {
    const title = request.body?.title;
    if (typeof title !== "string" || title.trim().length === 0) {
      response.status(400).json({ error: "title is required" });
      return;
    }

    const result = database
      .prepare<[string]>("INSERT INTO reading_items (title) VALUES (?)")
      .run(title.trim());
    const item = database
      .prepare<[number], ReadingItem>(
        "SELECT id, title, created_at FROM reading_items WHERE id = ?",
      )
      .get(Number(result.lastInsertRowid));
    if (!item) {
      throw new Error("Inserted reading item could not be loaded");
    }

    response.status(201).json(item);
  });

  app.get("/items", (_request, response) => {
    const items = database
      .prepare<[], ReadingItem>(
        "SELECT id, title, created_at FROM reading_items ORDER BY id",
      )
      .all();
    response.json(items);
  });

  return app;
}

import express from "express";
import type Database from "better-sqlite3";

const itemColumns = "id, title, created_at, author, url, status";
const editableFields = new Set(["author", "url", "status"]);
const statuses = ["unread", "reading", "finished"];

function metadataError(body: Record<string, unknown>): string | undefined {
  const { author, url, status } = body;
  if (author != null && (typeof author !== "string" || !author.trim())) {
    return "author must be a non-empty string or null";
  }
  if (url != null) {
    if (typeof url !== "string" || !/^https?:\/\/[^/?#]/i.test(url) ||
        /[\s\\]/.test(url) || !URL.canParse(url)) {
      return "url must be an absolute HTTP(S) URL or null";
    }
  }
  if (status !== undefined && !statuses.some(value => value === status)) {
    return "status must be unread, reading, or finished";
  }
}

export function createApp(database: Database.Database) {
  const app = express();
  app.use(express.json());

  app.get("/health", (_request, response) => {
    response.json({ status: "ok" });
  });

  app.post("/items", (request, response) => {
    const title = request.body?.title;
    if (typeof title !== "string" || !title.trim()) {
      response.status(400).json({ error: "title is required" });
      return;
    }
    const error = metadataError(request.body);
    if (error) {
      response.status(400).json({ error });
      return;
    }
    const { author, url, status } = request.body;
    const item = database.prepare(`
      INSERT INTO reading_items (title, author, url, status) VALUES (?, ?, ?, ?)
      RETURNING ${itemColumns}
    `).get(title.trim(), author?.trim() ?? null, url ?? null, status ?? "unread");
    response.status(201).json(item);
  });

  app.patch("/items/:id", (request, response) => {
    const id = Number(request.params.id);
    if (!/^\d+$/.test(request.params.id) || !Number.isSafeInteger(id) || id <= 0) {
      response.status(400).json({ error: "id must be a positive integer" });
      return;
    }
    const body = request.body;
    const fields = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    if (!fields.length || fields.some(field => !editableFields.has(field))) {
      response.status(400).json({ error: "provide only author, url or status, with at least one field" });
      return;
    }
    const error = metadataError(body);
    if (error) {
      response.status(400).json({ error });
      return;
    }
    // Only the allowlisted column names enter SQL. Bind all client values.
    const assignments = fields.map(field => field + " = ?").join(", ");
    const values = fields.map(field => field === "author" ? body.author?.trim() ?? null : body[field]);
    const item = database.prepare(`
      UPDATE reading_items SET ${assignments} WHERE id = ? RETURNING ${itemColumns}
    `).get(...values, id);
    if (!item) {
      response.status(404).json({ error: "item not found" });
      return;
    }
    response.json(item);
  });

  app.get("/items", (request, response) => {
    const { q, status } = request.query;
    const conditions: string[] = [];
    const values: string[] = [];
    // A repeated parameter parses as an array, so only a single string is accepted.
    if (status !== undefined) {
      if (typeof status !== "string" || !statuses.includes(status)) {
        response.status(400).json({ error: "status must be a single value: unread, reading, or finished" });
        return;
      }
      conditions.push("status = ?");
      values.push(status);
    }
    if (q !== undefined) {
      if (typeof q !== "string" || !q.trim()) {
        response.status(400).json({ error: "q must be a single non-empty search string" });
        return;
      }
      // LIKE is case-insensitive for ASCII only. Escape its wildcards so they match literally.
      const pattern = "%" + q.trim().replace(/[\\%_]/g, "\\$&") + "%";
      conditions.push("(title LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\')");
      values.push(pattern, pattern);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    response.json(database.prepare(`SELECT ${itemColumns} FROM reading_items${where} ORDER BY id`).all(...values));
  });

  const handleClientError: express.ErrorRequestHandler = (error, _request, response, next) => {
    if (error.type === "entity.parse.failed") {
      response.status(400).json({ error: "invalid JSON body" });
      return;
    }
    if (error instanceof URIError && "status" in error && error.status === 400) {
      response.status(400).json({ error: "invalid URL encoding in item identifier" });
      return;
    }
    next(error);
  };
  app.use(handleClientError);

  return app;
}

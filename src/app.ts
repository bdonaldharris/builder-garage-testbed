import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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

// One component of the total order: a fixed SQL expression over a column (or a bound value),
// and its direction. Only these fixed expressions enter SQL.
type SortKey = { column: string; expr: (operand: string) => string; direction: "ASC" | "DESC" };

type ItemFilter =
  | { error: string }
  | { where: string; values: string[]; orderBy: string; keys: SortKey[]; binding: Record<string, string | null> };

// Each sort field's keys before the id tie-break. Text compares ASCII case-insensitively,
// missing authors always sort last, and status follows the reading workflow rather than
// the alphabet.
const sortKeys: Record<string, (direction: "ASC" | "DESC") => SortKey[]> = {
  title: direction => [{ column: "title", expr: x => `${x} COLLATE NOCASE`, direction }],
  author: direction => [
    { column: "author", expr: x => `(${x} IS NULL)`, direction: "ASC" },
    { column: "author", expr: x => `${x} COLLATE NOCASE`, direction },
  ],
  status: direction => [{
    column: "status",
    expr: x => `CASE ${x} WHEN 'unread' THEN 0 WHEN 'reading' THEN 1 ELSE 2 END`,
    direction,
  }],
  created_at: direction => [{ column: "created_at", expr: x => x, direction }],
};

function itemOrder(sort: unknown, order: unknown): { error: string } | { keys: SortKey[]; sort: string | null; order: string | null } {
  if (sort === undefined) {
    return order === undefined
      ? { keys: [{ column: "id", expr: x => x, direction: "ASC" }], sort: null, order: null }
      : { error: "order is only valid with sort" };
  }
  if (typeof sort !== "string" || !Object.hasOwn(sortKeys, sort)) {
    return { error: "sort must be a single value: title, author, status, or created_at" };
  }
  if (order !== undefined && order !== "asc" && order !== "desc") {
    return { error: "order must be a single value: asc or desc" };
  }
  const direction = order === "desc" ? "DESC" : "ASC";
  return {
    keys: [...sortKeys[sort](direction), { column: "id", expr: x => x, direction }],
    sort,
    order: direction.toLowerCase(),
  };
}

// The list and export endpoints share these filters and this order, so they validate,
// match, and sort identically.
function itemFilter(query: Record<string, unknown>): ItemFilter {
  const { q, status } = query;
  const conditions: string[] = [];
  const values: string[] = [];
  // A repeated parameter parses as an array, so only a single string is accepted.
  if (status !== undefined) {
    if (typeof status !== "string" || !statuses.includes(status)) {
      return { error: "status must be a single value: unread, reading, or finished" };
    }
    conditions.push("status = ?");
    values.push(status);
  }
  if (q !== undefined) {
    if (typeof q !== "string" || !q.trim()) {
      return { error: "q must be a single non-empty search string" };
    }
    // LIKE is case-insensitive for ASCII only. Escape its wildcards so they match literally.
    const pattern = "%" + q.trim().replace(/[\\%_]/g, "\\$&") + "%";
    conditions.push("(title LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\')");
    values.push(pattern, pattern);
  }
  const order = itemOrder(query.sort, query.order);
  if ("error" in order) {
    return order;
  }
  return {
    where: conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "",
    values,
    orderBy: order.keys.map(key => `${key.expr(key.column)} ${key.direction}`).join(", "),
    keys: order.keys,
    // What a pagination cursor is bound to: a cursor is valid only for the same sort and filters.
    binding: {
      sort: order.sort,
      order: order.order,
      status: typeof status === "string" ? status : null,
      q: typeof q === "string" ? q.trim() : null,
    },
  };
}

const defaultPageSize = 20;
const maxPageSize = 100;

type Cursor = { binding: Record<string, string | null>; position: Record<string, string | number | null> };

// A cursor is base64url(JSON) and an HMAC-SHA256 tag over it, so any edit is detected.
function encodeCursor(secret: Buffer, cursor: Cursor): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, ...cursor })).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

function decodeCursor(secret: Buffer, text: string): Cursor | undefined {
  const [payload, tag, extra] = text.split(".");
  if (!payload || !tag || extra !== undefined) {
    return undefined;
  }
  const expected = createHmac("sha256", secret).update(payload).digest();
  const given = Buffer.from(tag, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const cursor = parsed as { v?: unknown; binding?: unknown; position?: unknown };
  if (cursor?.v !== 1 || typeof cursor.binding !== "object" || cursor.binding === null ||
      typeof cursor.position !== "object" || cursor.position === null) {
    return undefined;
  }
  return cursor as Cursor;
}

// Whether a cursor's position holds a value of the right type for every key of the order.
function positionFits(keys: SortKey[], position: Record<string, unknown>) {
  return keys.every(key => {
    const value = position[key.column];
    return key.column === "id" ? Number.isSafeInteger(value) : value === null || typeof value === "string";
  });
}

// Rows strictly after position in the total order: the earlier keys equal, then one key past.
function afterPosition(keys: SortKey[], position: Cursor["position"]) {
  const terms: string[] = [];
  const values: (string | number | null)[] = [];
  keys.forEach((key, index) => {
    const parts: string[] = [];
    for (const earlier of keys.slice(0, index)) {
      parts.push(`${earlier.expr(earlier.column)} IS ${earlier.expr("?")}`);
      values.push(position[earlier.column]);
    }
    parts.push(`${key.expr(key.column)} ${key.direction === "ASC" ? ">" : "<"} ${key.expr("?")}`);
    values.push(position[key.column]);
    terms.push(`(${parts.join(" AND ")})`);
  });
  return { condition: `(${terms.join(" OR ")})`, values };
}

function sameBinding(a: Record<string, unknown>, b: Record<string, unknown>) {
  const names = ["sort", "order", "status", "q"];
  return Object.keys(a).length === names.length && names.every(name => Object.hasOwn(a, name) && a[name] === b[name]);
}

const csvColumns = ["id", "title", "author", "url", "status", "created_at"] as const;

// RFC 4180: quote only when needed, doubling internal quotes. Null is an empty field.
function csvField(value: unknown): string {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export type AppOptions = {
  // Signs pagination cursors. Without one, a random per-process secret is used, so
  // cursors do not survive a restart.
  cursorSecret?: string;
};

export function createApp(database: Database.Database, options: AppOptions = {}) {
  const cursorSecret = options.cursorSecret ? Buffer.from(options.cursorSecret, "utf8") : randomBytes(32);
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
    const filter = itemFilter(request.query);
    if ("error" in filter) {
      response.status(400).json({ error: filter.error });
      return;
    }
    const { limit, cursor } = request.query;
    if (limit === undefined && cursor === undefined) {
      response.json(database.prepare(`SELECT ${itemColumns} FROM reading_items${filter.where} ORDER BY ${filter.orderBy}`)
        .all(...filter.values));
      return;
    }
    let pageSize = defaultPageSize;
    if (limit !== undefined) {
      if (typeof limit !== "string" || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > maxPageSize) {
        response.status(400).json({ error: `limit must be a single integer from 1 to ${maxPageSize}` });
        return;
      }
      pageSize = Number(limit);
    }
    const conditions = filter.where ? [filter.where.slice(" WHERE ".length)] : [];
    const values: (string | number | null)[] = [...filter.values];
    if (cursor !== undefined) {
      const decoded = typeof cursor === "string" ? decodeCursor(cursorSecret, cursor) : undefined;
      if (!decoded) {
        response.status(400).json({ error: "cursor is not a valid cursor from this API" });
        return;
      }
      if (!sameBinding(decoded.binding, filter.binding)) {
        response.status(400).json({ error: "cursor was issued for a different sort or filter" });
        return;
      }
      if (!positionFits(filter.keys, decoded.position)) {
        response.status(400).json({ error: "cursor is not a valid cursor from this API" });
        return;
      }
      const after = afterPosition(filter.keys, decoded.position);
      conditions.push(after.condition);
      values.push(...after.values);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
    // One extra row shows whether another page follows.
    const rows = database.prepare(`SELECT ${itemColumns} FROM reading_items${where} ORDER BY ${filter.orderBy} LIMIT ?`)
      .all(...values, pageSize + 1) as Record<string, string | number | null>[];
    const page = rows.slice(0, pageSize);
    if (rows.length > pageSize) {
      const last = page[page.length - 1];
      const position = Object.fromEntries(filter.keys.map(key => [key.column, last[key.column]]));
      const next = encodeCursor(cursorSecret, { binding: filter.binding, position });
      const params = new URLSearchParams(request.originalUrl.split("?")[1] ?? "");
      params.set("cursor", next);
      response.set({ "Link": `</items?${params}>; rel="next"`, "X-Next-Cursor": next });
    }
    response.json(page);
  });

  app.get("/items/export.csv", (request, response) => {
    const filter = itemFilter(request.query);
    if ("error" in filter) {
      response.status(400).json({ error: filter.error });
      return;
    }
    const rows = database.prepare(`SELECT ${csvColumns.join(", ")} FROM reading_items${filter.where} ORDER BY ${filter.orderBy}`)
      .all(...filter.values) as Record<string, unknown>[];
    const lines = [csvColumns.join(","), ...rows.map(row => csvColumns.map(column => csvField(row[column])).join(","))];
    response.set({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="reading-list.csv"',
    });
    response.send(lines.map(line => line + "\r\n").join(""));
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

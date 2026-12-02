import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import express from "express";
import type Database from "better-sqlite3";

const itemColumns = "id, title, created_at, author, url, status";
const editableFields = new Set(["author", "url", "status", "tags"]);
const statuses = ["unread", "reading", "finished"];

const maxTags = 10;
const tagPattern = /^[a-z0-9-]{1,30}$/;

// A tag is trimmed and lowercased, then must be 1-30 characters of a-z, 0-9, and "-".
function normalizeTag(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const tag = value.trim().toLowerCase();
  return tagPattern.test(tag) ? tag : undefined;
}

// Normalizes a full tag set: duplicates after normalization collapse, and the result is sorted.
function normalizeTags(value: unknown): { error: string } | { tags: string[] } {
  if (!Array.isArray(value)) {
    return { error: "tags must be an array of tags" };
  }
  const tags = new Set<string>();
  for (const entry of value) {
    const tag = normalizeTag(entry);
    if (tag === undefined) {
      return { error: "each tag must be 1 to 30 characters of a-z, 0-9, or -, after trimming and lowercasing" };
    }
    tags.add(tag);
  }
  if (tags.size > maxTags) {
    return { error: `an item has at most ${maxTags} tags` };
  }
  return { tags: [...tags].sort() };
}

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
  if (body.tags !== undefined) {
    const tags = normalizeTags(body.tags);
    if ("error" in tags) return tags.error;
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
  const { q, status, tag } = query;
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
  let tagValue: string | null = null;
  if (tag !== undefined) {
    const normalized = normalizeTag(tag);
    if (normalized === undefined) {
      return { error: "tag must be a single tag of 1 to 30 characters of a-z, 0-9, or -" };
    }
    tagValue = normalized;
    // EXISTS never duplicates an item, whatever its other tags, and leaves the order alone.
    conditions.push("EXISTS (SELECT 1 FROM item_tags WHERE item_tags.item_id = reading_items.id AND item_tags.tag = ?)");
    values.push(normalized);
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
      tag: tagValue,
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
  const names = ["sort", "order", "status", "q", "tag"];
  return Object.keys(a).length === names.length && names.every(name => Object.hasOwn(a, name) && a[name] === b[name]);
}

const csvColumns = ["id", "title", "author", "url", "status", "created_at", "tags"] as const;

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

  const replaceTags = (id: number, tags: string[]) => {
    database.prepare("DELETE FROM item_tags WHERE item_id = ?").run(id);
    const insert = database.prepare("INSERT INTO item_tags (item_id, tag) VALUES (?, ?)");
    for (const tag of tags) insert.run(id, tag);
  };

  // Adds each item's sorted tags with one query for the whole response.
  const withTags = <T extends Record<string, unknown>>(rows: T[]): (T & { tags: string[] })[] => {
    const tagsById = new Map<number, string[]>();
    const ids = rows.map(row => row.id as number);
    if (ids.length) {
      const tagRows = database.prepare(
        "SELECT item_id, tag FROM item_tags WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY tag",
      ).all(JSON.stringify(ids)) as { item_id: number; tag: string }[];
      for (const { item_id, tag } of tagRows) {
        tagsById.set(item_id, [...(tagsById.get(item_id) ?? []), tag]);
      }
    }
    return rows.map(row => ({ ...row, tags: tagsById.get(row.id as number) ?? [] }));
  };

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
    const tags = request.body.tags === undefined ? [] : (normalizeTags(request.body.tags) as { tags: string[] }).tags;
    const item = database.transaction(() => {
      const created = database.prepare(`
        INSERT INTO reading_items (title, author, url, status) VALUES (?, ?, ?, ?)
        RETURNING ${itemColumns}
      `).get(title.trim(), author?.trim() ?? null, url ?? null, status ?? "unread") as Record<string, unknown>;
      replaceTags(created.id as number, tags);
      return created;
    })();
    response.status(201).json(withTags([item])[0]);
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
      response.status(400).json({ error: "provide only author, url, status or tags, with at least one field" });
      return;
    }
    const error = metadataError(body);
    if (error) {
      response.status(400).json({ error });
      return;
    }
    // Only the allowlisted column names enter SQL. Bind all client values.
    const columns = fields.filter(field => field !== "tags");
    const assignments = columns.map(field => field + " = ?").join(", ");
    const values = columns.map(field => field === "author" ? body.author?.trim() ?? null : body[field]);
    const item = database.transaction(() => {
      const updated = (columns.length
        ? database.prepare(`UPDATE reading_items SET ${assignments} WHERE id = ? RETURNING ${itemColumns}`).get(...values, id)
        : database.prepare(`SELECT ${itemColumns} FROM reading_items WHERE id = ?`).get(id)) as Record<string, unknown> | undefined;
      if (updated && body.tags !== undefined) {
        replaceTags(id, (normalizeTags(body.tags) as { tags: string[] }).tags);
      }
      return updated;
    })();
    if (!item) {
      response.status(404).json({ error: "item not found" });
      return;
    }
    response.json(withTags([item])[0]);
  });

  app.get("/items", (request, response) => {
    const filter = itemFilter(request.query);
    if ("error" in filter) {
      response.status(400).json({ error: filter.error });
      return;
    }
    const { limit, cursor } = request.query;
    if (limit === undefined && cursor === undefined) {
      response.json(withTags(database.prepare(`SELECT ${itemColumns} FROM reading_items${filter.where} ORDER BY ${filter.orderBy}`)
        .all(...filter.values) as Record<string, unknown>[]));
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
    response.json(withTags(page));
  });

  app.get("/items/export.csv", (request, response) => {
    const filter = itemFilter(request.query);
    if ("error" in filter) {
      response.status(400).json({ error: filter.error });
      return;
    }
    const rows = withTags(database.prepare(`SELECT ${itemColumns} FROM reading_items${filter.where} ORDER BY ${filter.orderBy}`)
      .all(...filter.values) as Record<string, unknown>[]);
    const lines = [csvColumns.join(","), ...rows.map(row => csvColumns.map(column =>
      csvField(column === "tags" ? row.tags.join(";") : row[column])).join(","))];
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

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { createDatabase } from "../src/database.js";

let server: Server;
let database: ReturnType<typeof createDatabase>;
let baseUrl: string;

beforeEach(async () => {
  database = createDatabase(":memory:");
  server = createApp(database).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  database.close();
});

test("health endpoint reports service availability", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "ok" });
});

test("items can be created and listed from SQLite", async () => {
  const created = await fetch(`${baseUrl}/items`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Designing Data-Intensive Applications" }),
  });

  assert.equal(created.status, 201);
  const item = await created.json();

  const listed = await fetch(`${baseUrl}/items`);
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), [item]);
});

test("creating an item requires a non-empty title", async () => {
  const response = await fetch(`${baseUrl}/items`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "   " }),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "title is required" });
});

function writeItem(path: string, method: string, body: unknown) {
  return fetch(baseUrl + path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("create and partial update preserve omitted fields and support explicit clearing", async () => {
  const created = await writeItem("/items", "POST", {
    title: "Kindred", author: "Octavia Butler", url: "https://example.com/book", status: "reading",
  });
  assert.equal(created.status, 201);
  const item = await created.json();
  assert.equal(item.author, "Octavia Butler");
  assert.equal(item.url, "https://example.com/book");
  assert.equal(item.status, "reading");
  const path = "/items/" + item.id;
  const updated = await writeItem(path, "PATCH", { status: "finished" });
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { ...item, status: "finished" });
  const cleared = await writeItem(path, "PATCH", { author: null, url: null });
  assert.equal(cleared.status, 200);
  const expected = { ...item, status: "finished", author: null, url: null };
  assert.deepEqual(await cleared.json(), expected);
  assert.deepEqual(await (await fetch(baseUrl + "/items")).json(), [expected]);
});

test("rejects invalid requests atomically and distinguishes missing items", async () => {
  const created = await writeItem("/items", "POST", { title: "Kindred" });
  const item = await created.json();
  assert.equal(item.status, "unread");
  assert.equal(item.author, null);
  assert.equal(item.url, null);
  for (const invalid of [{ author: " " }, { url: "/relative" }, { url: "ftp://example.com" },
    { status: null }, { status: "unknown" }, { url: 42 }]) {
    for (const response of [
      await writeItem("/items", "POST", { title: "invalid", ...invalid }),
      await writeItem("/items/" + item.id, "PATCH", { author: "changed", ...invalid }),
    ]) {
      assert.equal(response.status, 400);
      assert.ok((await response.json()).error);
    }
  }
  for (const body of [{}, [], { title: "changed" }]) {
    assert.equal((await writeItem("/items/" + item.id, "PATCH", body)).status, 400);
  }
  const malformed = await fetch(baseUrl + "/items/" + item.id, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.ok((await malformed.json()).error);
  assert.equal((await writeItem("/items/bad", "PATCH", { status: "reading" })).status, 400);
  assert.equal((await writeItem("/items/999", "PATCH", { status: "reading" })).status, 404);
  assert.deepEqual(await (await fetch(baseUrl + "/items")).json(), [item]);
});

test("PATCH identifier errors have a JSON response across routing and lookup", async () => {
  for (const [id, status, error] of [
    ["%", 400, "invalid URL encoding in item identifier"],
    ["%GG", 400, "invalid URL encoding in item identifier"],
    ["%C3", 400, "invalid URL encoding in item identifier"],
    ["bad", 400, "id must be a positive integer"],
    ["999", 404, "item not found"],
  ] as const) {
    const response = await writeItem("/items/" + id, "PATCH", { status: "reading" });
    assert.equal(response.status, status, id);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/, id);
    assert.deepEqual(await response.json(), { error }, id);
  }
});

async function listItems(query: string) {
  const response = await fetch(baseUrl + "/items" + query);
  return { status: response.status, body: await response.json() };
}

async function seedFilterItems() {
  const items = [];
  for (const body of [
    { title: "Kindred", author: "Octavia Butler", status: "reading" },
    { title: "Parable of the Sower", author: "Octavia E. BUTLER", status: "finished" },
    { title: "The Dispossessed", author: "Ursula K. Le Guin", status: "reading" },
    { title: "100% Coverage_Notes", status: "unread" },
    { title: "Émile", author: "Jean-Jacques Rousseau", status: "unread" },
  ]) {
    items.push(await (await writeItem("/items", "POST", body)).json());
  }
  return items;
}

test("list filters by status and by case-insensitive text over title and author", async () => {
  const [kindred, parable, dispossessed, coverage, emile] = await seedFilterItems();
  assert.deepEqual(await listItems("?status=reading"), { status: 200, body: [kindred, dispossessed] });
  assert.deepEqual(await listItems("?status=unread"), { status: 200, body: [coverage, emile] });
  assert.deepEqual(await listItems("?q=butler"), { status: 200, body: [kindred, parable] });
  assert.deepEqual(await listItems("?q=DISPOSSESSED"), { status: 200, body: [dispossessed] });
  assert.deepEqual(await listItems("?q=%20sower%20"), { status: 200, body: [parable] });
  // Wildcards match literally; items without an author still match on title.
  assert.deepEqual(await listItems("?q=" + encodeURIComponent("100%")), { status: 200, body: [coverage] });
  assert.deepEqual(await listItems("?q=e_n"), { status: 200, body: [coverage] });
  assert.deepEqual(await listItems("?q=" + encodeURIComponent("%")), { status: 200, body: [coverage] });
  assert.deepEqual(await listItems("?q=" + encodeURIComponent("\\")), { status: 200, body: [] });
  // Case-insensitivity is ASCII only.
  assert.deepEqual(await listItems("?q=" + encodeURIComponent("Émile")), { status: 200, body: [emile] });
  assert.deepEqual(await listItems("?q=" + encodeURIComponent("émile")), { status: 200, body: [] });
});

test("list filters combine in id order, and unfiltered or unknown-parameter lists are unchanged", async () => {
  const items = await seedFilterItems();
  const [kindred, parable] = items;
  assert.deepEqual(await listItems("?q=octavia&status=reading"), { status: 200, body: [kindred] });
  assert.deepEqual(await listItems("?status=finished&q=OCTAVIA"), { status: 200, body: [parable] });
  assert.deepEqual(await listItems("?q=octavia&status=unread"), { status: 200, body: [] });
  assert.deepEqual(await listItems("?q=no-such-text"), { status: 200, body: [] });
  assert.deepEqual(await listItems(""), { status: 200, body: items });
  assert.deepEqual(await listItems("?view=compact&page=2"), { status: 200, body: items });
});

test("invalid list filters return a JSON client error", async () => {
  await seedFilterItems();
  for (const query of ["?status=unknown", "?status=", "?status=Reading", "?status=reading&status=unread",
    "?q=", "?q=%20%20", "?q=a&q=b", "?q=a&status=bad", "?status=reading&q="]) {
    const response = await fetch(baseUrl + "/items" + query);
    assert.equal(response.status, 400, query);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/, query);
    assert.ok((await response.json()).error, query);
  }
});

const csvHeader = "id,title,author,url,status,created_at,tags\r\n";

async function exportItems(query: string) {
  const response = await fetch(baseUrl + "/items/export.csv" + query);
  return { response, text: await response.text() };
}

function assertCsvResponse(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="reading-list.csv"');
}

test("CSV export of an empty list is the header row only", async () => {
  const { response, text } = await exportItems("");
  assertCsvResponse(response);
  assert.equal(text, csvHeader);
});

test("CSV export lists items in id order with RFC 4180 escaping and empty nulls", async () => {
  const plain = await (await writeItem("/items", "POST", { title: "Kindred", status: "reading" })).json();
  const tricky = await (await writeItem("/items", "POST", {
    title: 'Comma, "Quote"\nand\r\nbreaks',
    author: "Le Guin, Ursula",
    url: "https://example.com/a?b=1,2",
  })).json();
  const { response, text } = await exportItems("");
  assertCsvResponse(response);
  assert.equal(text, csvHeader +
    `${plain.id},Kindred,,,reading,${plain.created_at},\r\n` +
    `${tricky.id},"Comma, ""Quote""\nand\r\nbreaks","Le Guin, Ursula","https://example.com/a?b=1,2",unread,${tricky.created_at},\r\n`);
  // Formula-like values are exported as stored.
  const formula = await (await writeItem("/items", "POST", { title: "=1+1", author: "@handle" })).json();
  assert.ok((await exportItems("")).text.endsWith(`${formula.id},=1+1,@handle,,unread,${formula.created_at},\r\n`));
});

test("CSV export applies the list filters and matches the list for the same query", async () => {
  await seedFilterItems();
  for (const query of ["?status=reading", "?q=butler", "?q=octavia&status=finished", "?q=" + encodeURIComponent("100%"),
    "?q=no-such-text", "?sort=title"]) {
    const listed = (await listItems(query)).body as { id: number; title: string }[];
    const { response, text } = await exportItems(query);
    assertCsvResponse(response);
    const rows = text.split("\r\n").slice(1, -1);
    assert.deepEqual(rows.map(row => Number(row.split(",")[0])), listed.map(item => item.id), query);
    assert.ok(text.startsWith(csvHeader), query);
    assert.ok(text.endsWith("\r\n"), query);
  }
});

test("CSV export rejects invalid filters exactly like the list endpoint", async () => {
  for (const query of ["?status=unknown", "?status=reading&status=unread", "?q=", "?q=%20", "?q=a&q=b"]) {
    const exported = await fetch(baseUrl + "/items/export.csv" + query);
    const listed = await fetch(baseUrl + "/items" + query);
    assert.equal(exported.status, 400, query);
    assert.match(exported.headers.get("content-type") ?? "", /^application\/json\b/, query);
    assert.deepEqual(await exported.json(), await listed.json(), query);
  }
});

async function seedSortItems() {
  const items = [];
  for (const [body, createdAt] of [
    [{ title: "banana", author: "Zed", status: "finished" }, "2026-01-03 00:00:00"],
    [{ title: "Apple", status: "reading" }, "2026-01-01 00:00:00"],
    [{ title: "cherry", author: "amy", status: "unread" }, "2026-01-02 00:00:00"],
    [{ title: "apple", author: "Bob", status: "reading" }, "2026-01-01 00:00:00"],
  ] as const) {
    const item = await (await writeItem("/items", "POST", body)).json();
    database.prepare("UPDATE reading_items SET created_at = ? WHERE id = ?").run(createdAt, item.id);
    items.push({ ...item, created_at: createdAt });
  }
  return items;
}

const ids = (items: { id: number }[]) => items.map(item => item.id);

test("list sorts by each field in both directions with id breaking ties", async () => {
  const [banana, apple, cherry, apple2] = await seedSortItems();
  const expectations: [string, number[]][] = [
    ["sort=title", ids([apple, apple2, banana, cherry])],
    ["sort=title&order=asc", ids([apple, apple2, banana, cherry])],
    ["sort=title&order=desc", ids([cherry, banana, apple2, apple])],
    // Missing authors sort last in both directions.
    ["sort=author", ids([cherry, apple2, banana, apple])],
    ["sort=author&order=desc", ids([banana, apple2, cherry, apple])],
    // Workflow order: unread, reading, finished.
    ["sort=status", ids([cherry, apple, apple2, banana])],
    ["sort=status&order=desc", ids([banana, apple2, apple, cherry])],
    ["sort=created_at", ids([apple, apple2, cherry, banana])],
    ["sort=created_at&order=desc", ids([banana, cherry, apple2, apple])],
  ];
  for (const [query, expected] of expectations) {
    const { status, body } = await listItems("?" + query);
    assert.equal(status, 200, query);
    assert.deepEqual(ids(body), expected, query);
  }
  assert.deepEqual((await listItems("?sort=title")).body[0], apple);
});

test("sorting combines with filters, applies to the export, and leaves unsorted output unchanged", async () => {
  const [banana, apple, cherry, apple2] = await seedSortItems();
  assert.deepEqual(ids((await listItems("?status=reading&sort=title&order=desc")).body), ids([apple2, apple]));
  assert.deepEqual(ids((await listItems("?q=b&sort=title")).body), ids([apple2, banana]));
  assert.deepEqual(ids((await listItems("")).body), ids([banana, apple, cherry, apple2]));
  for (const query of ["", "?sort=author", "?sort=status&order=desc", "?q=a&sort=created_at&order=desc"]) {
    const listed = ids((await listItems(query)).body);
    const { response, text } = await exportItems(query);
    assertCsvResponse(response);
    assert.deepEqual(text.split("\r\n").slice(1, -1).map(row => Number(row.split(",")[0])), listed, query);
  }
});

test("invalid sorting returns a JSON client error from the list and the export", async () => {
  for (const query of ["?sort=", "?sort=id", "?sort=Title", "?sort=title&sort=author", "?order=desc",
    "?sort=title&order=up", "?sort=title&order=asc&order=desc", "?sort=__proto__"]) {
    for (const path of ["/items", "/items/export.csv"]) {
      const response = await fetch(baseUrl + path + query);
      assert.equal(response.status, 400, path + query);
      assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/, path + query);
      assert.ok((await response.json()).error, path + query);
    }
  }
});

// Follows X-Next-Cursor from the first page to the last, checking each page's headers.
async function traverse(query: string, limit: number) {
  const seen: number[] = [];
  let next: string | null = `?${query}${query ? "&" : ""}limit=${limit}`;
  let pages = 0;
  while (next !== null) {
    const response: Response = await fetch(baseUrl + "/items" + next);
    assert.equal(response.status, 200, next);
    const page = await response.json();
    assert.ok(page.length <= limit, next);
    seen.push(...ids(page));
    const cursor = response.headers.get("x-next-cursor");
    const link = response.headers.get("link");
    if (cursor === null) {
      assert.equal(link, null, next);
      next = null;
    } else {
      assert.equal(page.length, limit, next);
      const params: URLSearchParams = new URLSearchParams(next.slice(1));
      params.set("cursor", cursor);
      assert.equal(link, `</items?${params}>; rel="next"`, next);
      next = "?" + params;
    }
    pages += 1;
  }
  return { seen, pages };
}

test("pagination visits every item once in each sort order, with Link and X-Next-Cursor", async () => {
  await seedSortItems();
  await seedFilterItems();
  for (const query of ["", "sort=title", "sort=title&order=desc", "sort=author", "sort=author&order=desc",
    "sort=status", "sort=status&order=desc", "sort=created_at", "sort=created_at&order=desc",
    "status=reading&sort=title", "q=o&sort=author&order=desc"]) {
    const expected = ids((await listItems(query ? "?" + query : "")).body);
    for (const limit of [1, 2, 3, 100]) {
      const { seen, pages } = await traverse(query, limit);
      assert.deepEqual(seen, expected, `${query} limit=${limit}`);
      assert.equal(pages, Math.max(1, Math.ceil(expected.length / limit)), `${query} limit=${limit}`);
    }
  }
});

test("pagination neither skips nor repeats items inserted between pages", async () => {
  await seedSortItems();
  const first = await fetch(baseUrl + "/items?sort=title&limit=2");
  const firstPage = ids(await first.json());
  const cursor = first.headers.get("x-next-cursor");
  assert.ok(cursor);
  // One item sorts before the cursor's position and one after it.
  await writeItem("/items", "POST", { title: "Aardvark" });
  const late = await (await writeItem("/items", "POST", { title: "zebra" })).json();
  const rest: number[] = [];
  let next: string | null = cursor;
  while (next) {
    const response: Response = await fetch(baseUrl + "/items?sort=title&limit=2&cursor=" + encodeURIComponent(next));
    rest.push(...ids(await response.json()));
    next = response.headers.get("x-next-cursor");
  }
  const all = ids((await listItems("?sort=title")).body);
  assert.deepEqual([...firstPage, ...rest], all.filter(id => all.indexOf(id) >= 2 || firstPage.includes(id)));
  assert.equal(new Set([...firstPage, ...rest]).size, firstPage.length + rest.length);
  assert.ok(rest.includes(late.id));
});

test("pagination validates limit and uses 20 when only a cursor is given", async () => {
  for (let i = 0; i < 45; i += 1) {
    await writeItem("/items", "POST", { title: `Item ${i}` });
  }
  const first = await fetch(baseUrl + "/items?limit=5");
  assert.equal((await first.json()).length, 5);
  const second = await fetch(baseUrl + "/items?cursor=" + encodeURIComponent(first.headers.get("x-next-cursor")!));
  const secondPage = await second.json();
  assert.equal(secondPage.length, 20);
  assert.equal(secondPage[0].id, 6);
  assert.deepEqual(ids((await listItems("")).body).length, 45);
  assert.equal((await listItems("")).status, 200);
  const unpaginated = await fetch(baseUrl + "/items");
  assert.equal(unpaginated.headers.get("link"), null);
  assert.equal(unpaginated.headers.get("x-next-cursor"), null);
  for (const query of ["?limit=0", "?limit=101", "?limit=-1", "?limit=2.5", "?limit=", "?limit=abc", "?limit=1&limit=2"]) {
    const response = await fetch(baseUrl + "/items" + query);
    assert.equal(response.status, 400, query);
    assert.match((await response.json()).error, /limit/, query);
  }
});

test("pagination rejects cursors that are reused with other parameters, tampered with, or foreign", async () => {
  await seedSortItems();
  await seedFilterItems();
  const first = await fetch(baseUrl + "/items?sort=title&status=reading&q=a&limit=1");
  const cursor = first.headers.get("x-next-cursor")!;
  assert.ok(cursor);
  for (const query of ["sort=title&status=reading", "sort=title&order=desc&status=reading&q=a",
    "sort=author&status=reading&q=a", "sort=title&status=unread&q=a", "sort=title&status=reading&q=b",
    "status=reading&q=a"]) {
    const response = await fetch(`${baseUrl}/items?${query}&limit=1&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(response.status, 400, query);
    assert.deepEqual(await response.json(), { error: "cursor was issued for a different sort or filter" }, query);
  }
  const [payload, tag] = cursor.split(".");
  const edited = Buffer.from(payload, "base64url").toString().replace(/"id":\d+/, '"id":999');
  const foreign = (await import("node:crypto")).createHmac("sha256", "another secret").update(payload).digest("base64url");
  for (const bad of [`${Buffer.from(edited).toString("base64url")}.${tag}`, `${payload}.${foreign}`, payload,
    `${payload}.${tag}.x`, cursor.slice(0, -2), "garbage", "", `${payload}.`]) {
    const response = await fetch(`${baseUrl}/items?sort=title&status=reading&q=a&cursor=${encodeURIComponent(bad)}`);
    assert.equal(response.status, 400, bad);
    assert.deepEqual(await response.json(), { error: "cursor is not a valid cursor from this API" }, bad);
  }
  const repeated = await fetch(`${baseUrl}/items?cursor=${encodeURIComponent(cursor)}&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(repeated.status, 400);
  // A cursor from another server instance with a different secret is foreign.
  const other = createApp(database).listen(0, "127.0.0.1");
  await new Promise<void>(resolve => other.once("listening", resolve));
  const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const response = await fetch(`${otherUrl}/items?sort=title&status=reading&q=a&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(response.status, 400);
  await new Promise<void>((resolve, reject) => other.close(error => (error ? reject(error) : resolve())));
});

test("a configured cursor secret keeps cursors valid across app instances", async () => {
  const servers = [createApp(database, { cursorSecret: "shared" }), createApp(database, { cursorSecret: "shared" })]
    .map(app => app.listen(0, "127.0.0.1"));
  await Promise.all(servers.map(server => new Promise<void>(resolve => server.once("listening", resolve))));
  const [a, b] = servers.map(server => `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  await seedSortItems();
  const first = await fetch(`${a}/items?sort=author&limit=2`);
  const second = await fetch(`${b}/items?sort=author&limit=2&cursor=${encodeURIComponent(first.headers.get("x-next-cursor")!)}`);
  assert.equal(second.status, 200);
  assert.deepEqual([...ids(await first.json()), ...ids(await second.json())], ids((await listItems("?sort=author")).body));
  await Promise.all(servers.map(server => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))));
});

test("tags are normalized, deduplicated, sorted, replaced as a set, and returned on every item", async () => {
  const created = await writeItem("/items", "POST", { title: "Dune", tags: [" Sci-Fi ", "classic", "SCI-FI", "a1"] });
  assert.equal(created.status, 201);
  const item = await created.json();
  assert.deepEqual(item.tags, ["a1", "classic", "sci-fi"]);
  const plain = await (await writeItem("/items", "POST", { title: "Kindred" })).json();
  assert.deepEqual(plain.tags, []);
  const path = "/items/" + item.id;
  // Omitting tags keeps them; replacing swaps the whole set; [] clears it.
  assert.deepEqual((await (await writeItem(path, "PATCH", { status: "finished" })).json()).tags, ["a1", "classic", "sci-fi"]);
  const replaced = await (await writeItem(path, "PATCH", { tags: ["space"] })).json();
  assert.deepEqual(replaced, { ...item, status: "finished", tags: ["space"] });
  assert.deepEqual((await listItems("")).body, [{ ...item, status: "finished", tags: ["space"] }, plain]);
  assert.deepEqual((await (await writeItem(path, "PATCH", { tags: [] })).json()).tags, []);
  assert.equal((await writeItem("/items/999", "PATCH", { tags: ["x"] })).status, 404);
  const ten = Array.from({ length: 10 }, (_, i) => `t${i}`);
  assert.deepEqual((await (await writeItem(path, "PATCH", { tags: [...ten, "T0"] })).json()).tags, [...ten].sort());
});

test("invalid tags return a JSON client error and change nothing", async () => {
  const item = await (await writeItem("/items", "POST", { title: "Dune", tags: ["keep"] })).json();
  const invalid = [{ tags: "sci-fi" }, { tags: [1] }, { tags: [""] }, { tags: ["  "] }, { tags: ["has space"] },
    { tags: ["under_score"] }, { tags: ["é"] }, { tags: ["x".repeat(31)] }, { tags: null },
    { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }];
  for (const body of invalid) {
    for (const response of [await writeItem("/items", "POST", { title: "Bad", ...body }),
      await writeItem("/items/" + item.id, "PATCH", { status: "reading", ...body })]) {
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.ok((await response.json()).error, JSON.stringify(body));
    }
  }
  assert.deepEqual((await listItems("")).body, [item]);
});

async function seedTagItems() {
  const items = [];
  for (const body of [
    { title: "banana", author: "Zed", tags: ["fruit", "yellow", "long"] },
    { title: "Apple", tags: ["fruit", "red"] },
    { title: "cherry", author: "amy", tags: ["red"] },
    { title: "apple", author: "Bob", tags: ["fruit"] },
    { title: "kale", tags: [] },
  ]) {
    items.push(await (await writeItem("/items", "POST", body)).json());
  }
  return items;
}

test("the tag filter combines with filters and sorting without duplicates", async () => {
  const [banana, apple, cherry, apple2] = await seedTagItems();
  assert.deepEqual(ids((await listItems("?tag=fruit")).body), ids([banana, apple, apple2]));
  assert.deepEqual(ids((await listItems("?tag=%20FRUIT%20")).body), ids([banana, apple, apple2]));
  assert.deepEqual(ids((await listItems("?tag=fruit&sort=title&order=desc")).body), ids([banana, apple2, apple]));
  assert.deepEqual(ids((await listItems("?tag=red&sort=author")).body), ids([cherry, apple]));
  assert.deepEqual(ids((await listItems("?tag=fruit&q=app")).body), ids([apple, apple2]));
  assert.deepEqual((await listItems("?tag=none")).body, []);
  const listed = (await listItems("?tag=fruit&sort=title")).body;
  assert.equal(new Set(ids(listed)).size, listed.length);
  for (const query of ["?tag=", "?tag=has%20space", "?tag=a&tag=b", "?tag=" + "x".repeat(31)]) {
    for (const path of ["/items", "/items/export.csv"]) {
      const response = await fetch(baseUrl + path + query);
      assert.equal(response.status, 400, path + query);
      assert.match((await response.json()).error, /tag/, path + query);
    }
  }
});

test("pagination works across a tag filter and binds cursors to the tag", async () => {
  await seedTagItems();
  for (const query of ["tag=fruit", "tag=fruit&sort=title", "tag=red&sort=author&order=desc", "tag=fruit&q=a"]) {
    const expected = ids((await listItems("?" + query)).body);
    for (const limit of [1, 2]) {
      assert.deepEqual((await traverse(query, limit)).seen, expected, `${query} limit=${limit}`);
    }
  }
  const first = await fetch(baseUrl + "/items?tag=fruit&limit=1");
  const cursor = encodeURIComponent(first.headers.get("x-next-cursor")!);
  const untagged = await fetch(baseUrl + "/items?limit=1");
  const untaggedCursor = encodeURIComponent(untagged.headers.get("x-next-cursor")!);
  for (const url of [`/items?tag=red&limit=1&cursor=${cursor}`, `/items?limit=1&cursor=${cursor}`,
    `/items?tag=fruit&limit=1&cursor=${untaggedCursor}`]) {
    const response = await fetch(baseUrl + url);
    assert.equal(response.status, 400, url);
    assert.deepEqual(await response.json(), { error: "cursor was issued for a different sort or filter" }, url);
  }
  assert.equal((await fetch(baseUrl + `/items?tag=FRUIT&limit=1&cursor=${cursor}`)).status, 200);
});

test("the CSV export filters by tag and lists sorted tags joined by semicolons", async () => {
  const [banana, apple, , , kale] = await seedTagItems();
  const { response, text } = await exportItems("?tag=fruit&sort=title");
  assertCsvResponse(response);
  const rows = text.split("\r\n").slice(1, -1);
  assert.deepEqual(rows.map(row => row.split(",")[0]).map(Number), ids((await listItems("?tag=fruit&sort=title")).body));
  assert.ok(rows.some(row => row === `${banana.id},banana,Zed,,unread,${banana.created_at},fruit;long;yellow`));
  assert.ok(rows.some(row => row === `${apple.id},Apple,,,unread,${apple.created_at},fruit;red`));
  assert.ok((await exportItems("")).text.includes(`${kale.id},kale,,,unread,${kale.created_at},\r\n`));
});

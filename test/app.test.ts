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

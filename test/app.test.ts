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

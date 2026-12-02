import { createApp } from "./app.js";
import { createDatabase } from "./database.js";

const port = Number(process.env.PORT ?? 3000);
const database = createDatabase(process.env.DB_PATH ?? "./reading-list.sqlite");
if (!process.env.CURSOR_SECRET) {
  console.warn("CURSOR_SECRET is not set: pagination cursors will not survive a restart.");
}
const app = createApp(database, { cursorSecret: process.env.CURSOR_SECRET });

const server = app.listen(port, "127.0.0.1", () => {
  console.log(`Reading-list API listening on http://127.0.0.1:${port}`);
});

function shutdown() {
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

# Builder Garage Consumer Testbed

This repository is an independent, working reading-list API used to verify
Builder Garage compatibility in a real consumer repository. It is not a
Builder Garage development repository.

The API stores reading-list items in SQLite and exposes health, create, update, and
list endpoints, with status, text, and tag filters, sorting, pagination, and a filtered CSV export. These
changes were delivered as a dependency-ordered E12 stack. Compatibility is not
claimed until those changes are exercised through real GitHub issues, pull
requests, required checks, and protected branches.

## Requirements

- Node.js 22
- npm
- A current Builder Garage binary for workflow-status checks

## Development

```sh
npm ci
npm run check
npm test
npm run build
npm start
```

By default, the API listens on `127.0.0.1:3000` and stores data in
`reading-list.sqlite`. Set `PORT` or `DB_PATH` to override those defaults.

Set `CURSOR_SECRET` to keep pagination cursors valid across restarts and server instances. Without it, the server generates a random secret at startup, logs a warning, and cursors issued before a restart are rejected.

## API

- `GET /health` returns `{"status":"ok"}`.
- `POST /items` accepts a required non-empty `title` and optional `author`, `url`, `status`, and `tags`. For example, `{"title":"Kindred","author":"Octavia Butler","status":"reading"}` returns the created item with HTTP 201.
- `GET /items` returns items in ID order, including their IDs, titles, creation times, metadata, and tags. Optional query parameters narrow the list, and the order stays by ID:
  - `status` keeps items with that one status: `unread`, `reading`, or `finished`.
  - `q` keeps items whose title or author contains the text, ignoring surrounding whitespace. Matching ignores case for ASCII letters only, so `butler` matches `Butler` but `émile` does not match `Émile`. `%`, `_`, and `\` match themselves.
  - Supplying both keeps items that match both, for example `GET /items?q=butler&status=reading`. No match returns `[]`.
  - `sort` orders the results by `title`, `author`, `status`, or `created_at`, and `order` is `asc` (the default) or `desc`. Equal values fall back to ID in the same direction. Titles and authors compare ignoring case for ASCII letters only. Items with no author come last in both directions, and `status` sorts in reading order: `unread`, `reading`, `finished`. Without `sort`, results stay in ID order.
  - An unsupported `status`, an empty or whitespace-only `q`, an unsupported `sort` or `order`, `order` without `sort`, or a repeated `status`, `q`, `sort`, or `order` returns HTTP 400 with a JSON error. Other query parameters are ignored.
  - `limit`, an integer from 1 to 100, returns one page of results in the current order. When more items follow, the response adds a `Link: </items?…&cursor=…>; rel="next"` header and an `X-Next-Cursor` header; the body stays a JSON array. Pass the cursor as `cursor` to fetch the next page, with the same `sort`, `order`, `status`, and `q`. A request with only `cursor` uses a page size of 20. Paging positions after the last item rather than at an offset, so items added between requests are neither skipped nor repeated.
  - `tag` keeps items that have that tag, compared after the same trimming and lowercasing as stored tags. It combines with every other parameter, returns each item at most once, and keeps the current order. An invalid or repeated `tag` returns HTTP 400 with a JSON error. Cursors are bound to `tag` as well.
  - Cursors are signed. A cursor that was edited, comes from another server secret, or is reused with a different sort or filter returns HTTP 400 with a JSON error, as does a `limit` outside 1 to 100 or a repeated `limit` or `cursor`. Without `limit` or `cursor`, the full list is returned as before.
- `GET /items/export.csv` downloads the same items as `GET /items` as CSV, accepting the same `status`, `q`, `tag`, `sort`, and `order` parameters with the same matching, ordering, and HTTP 400 JSON errors. The response has `Content-Type: text/csv; charset=utf-8` and `Content-Disposition: attachment; filename="reading-list.csv"`.
  - The header row is `id,title,author,url,status,created_at,tags`. The `tags` field lists the item's tags sorted and joined by `;`. A missing author or URL, or an item without tags, is an empty field. An export with no matching items is the header row only.
  - The file is UTF-8 without a byte-order mark. Every line, including the last, ends with CRLF. A field containing a comma, double quote, CR, or LF is wrapped in double quotes, and its double quotes are doubled.
  - Values are exported exactly as stored. Fields that begin with `=`, `+`, `-`, or `@` are not altered, so a spreadsheet may treat them as formulas.
- `PATCH /items/:id` accepts one or more of `author`, `url`, `status`, and `tags` and returns the updated item. `tags` replaces the item's whole tag set, and `[]` clears it. Omitted fields keep their previous values. Send `{"url":null}` to clear a URL or `{"author":null}` to clear an author. Titles cannot be edited through this endpoint.
- Authors must be non-empty strings when supplied as text. URLs must be absolute HTTP(S) URLs. Status is one of `unread`, `reading`, and `finished`. Title-only creates and existing rows default to `unread` with null metadata.
- Every item has `tags`, an array sorted alphabetically, empty when it has none. A tag is trimmed and lowercased, and must then be 1 to 30 characters of `a-z`, `0-9`, or `-`. Duplicates after normalization collapse, and an item has at most 10 tags. Invalid tags return HTTP 400 with a JSON error and change nothing.
- Invalid input returns HTTP 400 with a JSON error. Updating a valid ID with no matching row returns HTTP 404.

On first startup after upgrade, the application updates its SQLite file in a transaction, to schema version 2, which adds item tags. Files from earlier versions pass through each step. The process needs write access to the database and its directory.

## Builder Garage

The project configuration is `.garage/config.yaml`. This testbed uses the
three-entry E12 stack recorded on issue #1. The stack is trusted only after
its configuration is reviewed and merged to `staging`.

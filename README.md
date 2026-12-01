# Builder Garage Consumer Testbed

This repository is an independent, working reading-list API used to verify
Builder Garage compatibility in a real consumer repository. It is not a
Builder Garage development repository.

The API stores reading-list items in SQLite and exposes health, create, update, and
list endpoints. Follow-up issues will add
filtering and export as a dependency-ordered E12 stack. Compatibility is not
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

## API

- `GET /health` returns `{"status":"ok"}`.
- `POST /items` accepts a required non-empty `title` and optional `author`, `url`, and `status`. For example, `{"title":"Kindred","author":"Octavia Butler","status":"reading"}` returns the created item with HTTP 201.
- `GET /items` returns items in ID order, including their IDs, titles, creation times, and metadata.
- `PATCH /items/:id` accepts one or more of `author`, `url`, and `status` and returns the updated item. Omitted fields keep their previous values. Send `{"url":null}` to clear a URL or `{"author":null}` to clear an author. Titles cannot be edited through this endpoint.
- Authors must be non-empty strings when supplied as text. URLs must be absolute HTTP(S) URLs. Status is one of `unread`, `reading`, and `finished`. Title-only creates and existing rows default to `unread` with null metadata.
- Invalid input returns HTTP 400 with a JSON error. Updating a valid ID with no matching row returns HTTP 404.

On first startup after upgrade, the application updates its SQLite file in a transaction. The process needs write access to the database and its directory.

## Builder Garage

The project configuration is `.garage/config.yaml`. This testbed uses the
three-entry E12 stack recorded on issue #1. The stack is trusted only after
its configuration is reviewed and merged to `staging`.

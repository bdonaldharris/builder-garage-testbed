# Builder Garage Consumer Testbed

This repository is an independent, working reading-list API used to verify
Builder Garage compatibility in a real consumer repository. It is not a
Builder Garage development repository.

The API stores reading-list items in SQLite and exposes health, create, and
list endpoints. Follow-up issues will add metadata and status updates, then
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
- `POST /items` creates an item from a JSON `title`.
- `GET /items` returns the saved items.

## Builder Garage

The project configuration is `.garage/config.yaml`. Stacked pull requests are
optional and remain disabled until a reviewed configuration change activates
an E12 registry on `staging`.

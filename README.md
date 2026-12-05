# Receipt Box

[![Docker Image](https://img.shields.io/badge/ghcr.io-receipt--box-blue?logo=docker)](https://ghcr.io/davidski/receipt-box)

Receipt Box is a self-hosted receipt tracker designed for quick browser
entry. It turns grocery receipts into searchable purchase history,
normalized price comparisons, and data highlights.

## Disclaimer

Receipt Box is a personal project, developed with AI assistance. Review the
code, configuration, security assumptions, and have a backup plan before
relying on it.

## License

Receipt Box is licensed under the [MIT License](LICENSE).

## Overview

Receipt Box is a self-hosted web app with a browser interface and an
application server. The app server stores receipt data in a PostgreSQL
database. The included local Docker Compose setup runs the app server and
database server in separate containers; you can also connect the app to an
existing PostgreSQL server. CSV and XLSX import and export are handled in the
browser.

## Features

- Multi-line receipt entry with shared date and store, item suggestions, and reused item details
- Purchases grouped by store and day, with later entries and imports appended
- Searchable, sortable, editable history with sale and previous-price comparisons
- Normalized price comparisons and per-item history graphs
- Highlights for totals, price changes, stores, categories, and sales
- Store and category management
- CSV and XLSX import and export

## Requirements

- Node.js 26 or Docker
- pnpm 11.18
- PostgreSQL 18 with the `pg_trgm` extension, used for food suggestions

The database role needs permission to connect and create tables and indexes,
which are created automatically on first start. It must also be able to enable
`pg_trgm`, or that extension must already be enabled in the database: on an
external server, run `CREATE EXTENSION pg_trgm` as a permitted role first. The
app does not start without it.

## Installation

### Complete local Docker stack

Start the app and a database instance:

```sh
docker compose up -d --build
```

Open `http://localhost:3000`.

### Local development

Start only PostgreSQL:

```sh
docker compose up -d postgres
```

Create the local environment file:

```sh
cp .env.example .env
```

Use this connection string in `.env`:

```dotenv
DATABASE_URL=postgres://receiptbox:local-receipt-box-only@127.0.0.1:5432/receiptbox
```

Install the dependencies and start Nuxt:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:3000`.

## Deployment

Use the repository's `compose.yaml` to run the app server and PostgreSQL
database together. It publishes both services on loopback by default; see
[Reverse proxy](#reverse-proxy) to route public traffic to the app.

> **Security note:** Authentication is disabled by default. Do not expose an
> unauthenticated deployment directly to the public internet. Use the
> optional OIDC mode described below, a private network, a VPN, or authentication
> at the reverse proxy.

### Optional OIDC authentication

While not enabled by default, an OIDC provider such as [Pocket ID](https://pocket-id.org/) can be used to auth users.

A user-set `NUXT_APP_SECRET` is used to seal Receipt Box's
session cookies. This can be generated with `openssl rand -base64 48`, after which it
should be treated as a secret.

Assign the command's output to `NUXT_APP_SECRET` in `.env`, then set the
OIDC variables on the application container:

```dotenv
AUTH_MODE=oidc
NUXT_APP_SECRET=replace-with-at-least-32-random-characters
NUXT_OAUTH_OIDC_CLIENT_ID=receipt-box
NUXT_OAUTH_OIDC_CLIENT_SECRET=replace-with-the-oidc-client-secret
NUXT_OAUTH_OIDC_OPENID_CONFIG=https://auth.example.com/application/o/receipt-box/.well-known/openid-configuration
NUXT_OAUTH_OIDC_REDIRECT_URL=https://receiptbox.example.com/receipt-box/auth/oidc
```

Register the exact redirect URL with the OIDC provider. Receipt Box requests
the `openid`, `profile`, and `email` scopes.

When OIDC mode is enabled, all Receipt Box data API routes require auth. The
OIDC callback, session-management endpoint, authentication-status endpoint,
and `/api/health` remain unauthenticated.

### Optional Mealie recipe costing

While not enabled by default, a [Mealie](https://mealie.io/) instance can be
connected to price its recipes from your Receipt Box purchase history. Set both
variables on the application container:

```dotenv
MEALIE_URL=https://mealie.example.com
MEALIE_API_TOKEN=replace-with-a-mealie-api-token
```

Use Mealie's base URL, without `/api`. The token stays on the server and
Receipt Box only reads from Mealie. If either variable is unset, Mealie features
stay hidden.

Foods and units sync when the app starts. To sync again, use **Sync now** at
`/data/mealie`, where you also map grocery items to Mealie foods.

### Optional AI spending summary

The highlights tab can show a one- or two-sentence summary of how recent
spending changed. It is off by default. Set `AI_API_KEY` on the application
container to turn it on:

```dotenv
AI_API_KEY=replace-with-an-api-key
AI_MODEL=gpt-6-luna
AI_BASE_URL=https://api.openai.com/v1
```

`AI_BASE_URL` can point at any OpenAI-compatible [Responses API](https://platform.openai.com/docs/api-reference/responses) (`POST {AI_BASE_URL}/responses`). Receipt
Box sends the selected period's monthly spending totals and month-over-month
changes, plus up to six item-level changes: the largest increases and decreases
between the latest month and the month before it. Each item name is capped at
40 characters and sent with its rounded dollar totals. Store names and receipts
are never included. The key stays on the server.

The server caches up to 100 summaries in memory; a restart clears them, and
failed requests are not cached. The browser also keeps the last summary for each
period in local storage. When a refresh fails or returns no summary, the
highlights tab shows that saved summary labelled **Cached** (and **Cached ·
updating…** while a refresh runs). With nothing saved, a failed request shows no
summary.

### Optional Ask chat

With `AI_API_KEY` set, the **Ask** page answers questions about your receipts
("what got more expensive?", "where am I overpaying?") with streamed replies. The
model calls read-only tools on the server (item search, price history, price
anomalies, store price gaps, spending changes) and the page shows each tool it
ran. Tool results, which include item names, stores, dates and prices from your
receipts, are sent to the AI provider as part of the conversation. Conversations
are not saved on the server, but requests use the provider's default response
storage (Receipt Box does not set `store: false`) because follow-up rounds
continue with `previous_response_id`. With OpenAI that means tool outputs are
retained under your account's data-retention settings. Provider and database
errors are logged on the server; the browser only sees generic messages (except
`run_sql` database errors, which the model needs).

Ask has no rate limit or spending cap, and one question can make up to six
provider calls. With `AUTH_MODE=disabled`, anyone who can reach the API can spend
your key, so keep it behind your proxy or enable OIDC.

`GET /api/ask` returns `{ enabled, sql }`. `POST /api/ask` takes
`{ messages: [{ role, content }] }` (1-50 messages, 4000 characters each, ending
with a user message) and streams server-sent events: `text` `{delta}`, `tool`
`{name, args, rows, truncated, items?, error?}` (`items`: up to 50 distinct item
names in the result, omitted when there are none), `done` `{}` and `error` `{message}`.

#### Optional free-form SQL tool

Set `AI_DATABASE_PASSWORD` to also let the model write its own `SELECT`
queries. On startup the application creates or updates a `receiptbox_ai`
database role with that password and gives it `SELECT` on only
`grocery_entry_details`, `grocery_receipt_details` and `grocery_categories`
(no other tables, no writes). Queries run in a read-only transaction with a
5 second timeout and return at most 200 rows. Setting the password again to a new
value changes it on the next start.

The SQL connection uses the same host, port, database and `DATABASE_SOCKET_PATH`
as the main connection, with only the user and password replaced, so your
`pg_hba.conf` must allow password authentication for `receiptbox_ai` on that path
(for a Unix socket: `local receiptbox receiptbox_ai scram-sha-256`).

Creating the role needs a database user with `CREATEROLE`. Without it, and
with no `receiptbox_ai` role already present, the application logs one warning
and leaves the SQL tool off; everything else in Ask still works. To set the role
up by hand instead, run this as a privileged user after the application has
started once (so the views exist), using the same password as
`AI_DATABASE_PASSWORD`, then restart the application:

```sql
CREATE ROLE receiptbox_ai LOGIN PASSWORD 'replace-me' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
GRANT USAGE ON SCHEMA public TO receiptbox_ai;
GRANT SELECT ON grocery_entry_details, grocery_receipt_details, grocery_categories TO receiptbox_ai;
```

## Configuration

The application uses these settings:

| Setting | Applied | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | At container start | Private PostgreSQL connection string used only by the server |
| `DATABASE_SOCKET_PATH` | At container start | Optional full Unix socket filename that overrides the URL host and port |
| `AUTH_MODE` | At container start | Optional authentication mode: `disabled` by default or `oidc` |
| `NUXT_APP_SECRET` | At container start | Secret of at least 32 characters from which app session cookies are sealed; required for OIDC sign-in (replaces `NUXT_SESSION_PASSWORD`, ignored since nuxt-auth-utils 0.6) |
| `NUXT_OAUTH_OIDC_CLIENT_ID` | At container start | OIDC relying-party client identifier |
| `NUXT_OAUTH_OIDC_CLIENT_SECRET` | At container start | OIDC relying-party client secret |
| `NUXT_OAUTH_OIDC_OPENID_CONFIG` | At container start | Full URL of the provider's OpenID configuration document |
| `NUXT_OAUTH_OIDC_REDIRECT_URL` | At container start | Optional explicit public callback URL; recommended behind a reverse proxy |
| `MEALIE_URL` | At container start | Optional base URL of a Mealie instance; Mealie is disabled unless this and `MEALIE_API_TOKEN` are set |
| `MEALIE_API_TOKEN` | At container start | Optional Mealie API token used only by the server |
| `AI_API_KEY` | At container start | Optional API key for the AI spending summary and the Ask page; both are disabled when unset |
| `AI_MODEL` | At container start | Optional model name for the summary; defaults to `gpt-6-luna` |
| `AI_REASONING_EFFORT` | At container start | Optional reasoning effort (`reasoning.effort`); defaults to `none` for fast replies. Set it empty to omit the parameter for providers that reject it |
| `AI_BASE_URL` | At container start | Optional OpenAI-compatible API base URL (Responses API); defaults to `https://api.openai.com/v1` |
| `AI_DATABASE_PASSWORD` | At container start | Optional password for the read-only `receiptbox_ai` role; enables the Ask SQL tool when the application can create the role |
| `APP_PORT` | At container start | Host loopback port used to reach the app server |
| `NUXT_APP_BASE_URL` | At image build | Public path where the app is mounted; must start and end with `/` |
| `NUXT_PUBLIC_API_BASE` | At image build | URL used by the browser for API requests; may be a path or full URL |

## Reverse proxy

The Compose setup binds the app server to `127.0.0.1:3000` by default. Configure
your reverse proxy to forward public requests to that address. If the proxy
runs in another container, connect it to a Docker network shared with the app
and forward requests to the app service on port `3000`.

For a deployment under a path prefix such as `/receipt-box/`, build the app
with matching public URL settings:

```dotenv
NUXT_APP_BASE_URL=/receipt-box/
NUXT_PUBLIC_API_BASE=/receipt-box/api
```

These public URL settings are embedded in the app image at build time. Rebuild
the image after changing either setting.

Configure the proxy to forward the `/receipt-box/` path to the app without
stripping the prefix. If `NUXT_PUBLIC_API_BASE` is omitted, it defaults to the
API path under `NUXT_APP_BASE_URL`.

If the reverse proxy exposes the API at the origin root, use:

```dotenv
NUXT_APP_BASE_URL=/receipt-box/
NUXT_PUBLIC_API_BASE=/api
```

In this setup, configure the proxy to forward public `/api/*` requests to the
app's `/receipt-box/api/*` path. To use another API origin, provide a full URL
and allow the app origin in that API's CORS policy.

## Export and backup

**Manage → Import & export** exports the complete purchase history as a single flat CSV or XLSX table with these columns:

`purchase_date`, `item`, `category`, `store`, `package_size`, `package_unit`, `price`, `normalized_price`, `normalized_basis`, `on_sale`, `non_grocery`, and `notes`.

An export is not a full backup. It does not include saved recipes, Mealie food mappings, preferences, or stores and categories with no purchases, and restoring only from an export means recreating them. To keep everything, back up the database:

```sh
docker compose exec -T postgres pg_dump -U receiptbox -d receiptbox --clean --if-exists > receiptbox.sql
```

## Development commands

```sh
pnpm dev        # development server
pnpm typecheck  # Vue and TypeScript checks
pnpm build      # production build
pnpm generate   # static client-only route output
pnpm start      # run the production build
```

The Postgres tests are skipped, with a warning, unless `TEST_DATABASE_URL` is set. CI requires it. It needs a role that may create databases: each run creates and drops its own database and never writes to the one named in the URL.

```sh
TEST_DATABASE_URL=postgres://receiptbox:local-receipt-box-only@127.0.0.1:5432/receiptbox pnpm test
```

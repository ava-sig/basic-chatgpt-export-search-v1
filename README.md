# basic-chatgpt-export-search v1.0.0

`basic-chatgpt-export-search` is a local browser for ChatGPT exports.

It exists because the official export is good at portability and bad at interactive use. OpenAI's export bundle preserves the data, but it does not behave like a responsive archive browser. This project turns exports into a local search surface with media resolution, direct thread jumps, asset jumps, and built-in ingestion.

## What this repo contains

This repo is intentionally clean:

- [`web/`](./web) contains the app
- [`assets/images/`](./assets/images) and [`assets/audio/`](./assets/audio) are empty tracked folders
- [`chats/`](./chats) is an empty tracked folder for canonical NDJSON shards

Private exports, imported conversations, and linked media are **not** committed.

## Current model

There are two canonical local stores:

1. `chats/`
   Imported conversations are stored as `*.ndjson` shards.

2. `assets/`
   Imported media is exposed through:
   - `assets/images/`
   - `assets/audio/`

## Important asset behavior

Assets are currently **symlinked, not copied**.

That is intentional.

Importing an archive:

- converts new conversations from `conversations.json` into NDJSON shards under `chats/`
- symlinks discovered image/audio files into `assets/images/` and `assets/audio/`

This keeps imports fast, avoids duplicating storage, and leaves the original export folders untouched.

## What the app can do

The UI supports:

- text search across ingested assistant messages
- direct conversation-id lookup
- direct asset-id / asset-filename lookup
- media rendering for resolved images and audio
- missing-asset reporting with visible `asset_id`
- archive discovery and ingestion from common export locations
- overlap reporting for both conversations and assets

The import panel reports deltas like:

- how many new conversations an export would add
- how many images are already linked vs new
- how many audio files are already linked vs new

## Local run

No dependencies beyond Node are required.

```bash
node web/server.js
```

Then open:

```text
http://127.0.0.1:4312
```

By default the server uses:

- `./chats`
- `./assets`
- common Downloads folders for archive discovery

## Environment variables

The server supports these environment variables:

- `HOST`
- `PORT`
- `CHATS_DIR`
- `ASSETS_DIR`
- `IMPORT_ROOTS`

`IMPORT_ROOTS` is a comma-separated list of directories to scan for ChatGPT export folders containing `conversations.json`.

## Docker

The container is designed so that `chats` and `assets` live on a host-mounted volume. That means users retain direct access to imported conversations and media from their own machine.

Inside Docker the recommended data layout is:

- `/data/chats`
- `/data/assets`
- `/imports` for read-only export discovery

### Build

```bash
docker build -t ava2016/basic-chatgpt-export-search:v1 .
```

### Run

```bash
docker run --rm \
  -p 4312:4312 \
  -e HOST=0.0.0.0 \
  -e CHATS_DIR=/data/chats \
  -e ASSETS_DIR=/data/assets \
  -e IMPORT_ROOTS=/imports \
  -v "$(pwd)/chats:/data/chats" \
  -v "$(pwd)/assets:/data/assets" \
  -v "/path/to/chatgpt-exports:/imports:ro" \
  ava2016/basic-chatgpt-export-search:v1
```

That setup means:

- imported NDJSON shards are written into your host `chats/`
- linked media appears in your host `assets/`
- source exports stay readable at `/imports`

### Push to Docker Hub

```bash
docker push ava2016/basic-chatgpt-export-search:v1
```

## Repo layout

- [`web/server.js`](./web/server.js): HTTP server, search, asset resolution, ingest APIs
- [`web/index.html`](./web/index.html): single-file UI
- [`chats/`](./chats): canonical imported conversation shards
- [`assets/images/`](./assets/images): canonical linked image attachments
- [`assets/audio/`](./assets/audio): canonical linked audio attachments

## Changelog

### v1.0.0

- local NDJSON-backed search UI
- direct conversation-id lookup
- direct asset-id / asset-filename lookup
- rendered image and audio attachments
- explicit missing-asset reporting
- clickable conversation provenance links
- compact multi-image layout with click-through full-size assets
- import discovery for ChatGPT export folders
- conversation overlap reporting
- asset overlap reporting
- archive ingestion into canonical `chats/` and `assets/`
- Docker deployment with host-shared data volumes

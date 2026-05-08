# basic-chatgpt-export-search v1.1.1

`basic-chatgpt-export-search` is a local browser for ChatGPT exports.

It exists because the official export is good at portability and bad at interactive use. OpenAI's export bundle preserves the data, but it does not behave like a responsive archive browser. This project turns exports into a local search surface with media resolution, direct thread jumps, asset jumps, and built-in ingestion.

## What this repo contains

This repo is intentionally clean:

- [`web/`](./web) contains the app
- [`assets/images/`](./assets/images), [`assets/audio/`](./assets/audio), and [`assets/documents/`](./assets/documents) are empty tracked folders
- [`chats/`](./chats) is an empty tracked folder for canonical NDJSON shards
- [`imports/`](./imports) is an empty tracked intake folder for raw exports and supported archive files

Private exports, imported conversations, and imported media are **not** committed.

## Current model

There are two canonical local stores:

1. `chats/`
   Imported conversations are stored as `*.ndjson` shards.

2. `assets/`
   Imported media is exposed through:
   - `assets/images/`
   - `assets/audio/`
   - `assets/documents/`

## Important asset behavior

Assets are **copied into the canonical store**.

Importing an archive:

- converts new conversations from `conversations.json` into NDJSON shards under `chats/`
- copies discovered image/audio/document files into `assets/images/`, `assets/audio/`, and `assets/documents/`

This makes the app self-contained after import, avoids Docker/path-dependent asset breakage, and leaves the original export folders untouched.

## What the app can do

The UI supports:

- text search across ingested assistant messages
- direct conversation-id lookup
- direct asset-id / asset-filename lookup
- media rendering for resolved images and audio
- PDF/document import and link-out rendering
- missing-asset reporting with visible `asset_id`
- archive discovery and ingestion from the canonical `imports/` intake
- overlap reporting for both conversations and assets
- staged import progress with per-archive processing flags

The import panel reports deltas like:

- how many new conversations an export would add
- how many images are already imported vs new
- how many audio files are already imported vs new
- how many documents are already imported vs new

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
- `./imports` for raw ChatGPT export discovery

## Environment variables

The server supports these environment variables:

- `HOST`
- `PORT`
- `CHATS_DIR`
- `ASSETS_DIR`
- `IMPORT_ROOTS`

`IMPORT_ROOTS` is a comma-separated list of directories to scan for ChatGPT export folders containing `conversations.json`.

If `IMPORT_ROOTS` is unset, the app scans only `./imports`.

The `imports/` intake can contain either:

- raw export folders containing `conversations.json`
- archive files such as `.zip` and `.rar`, which the app extracts automatically into a hidden working directory before discovery/import when the local extractor supports them

During discovery, the app descends through the extracted tree until it finds `conversations.json`, then treats that enclosing directory as the export root and pulls nearby assets from the same tree.

During import, the app now keeps explicit per-archive job state and counts:

- conversation ids matched vs imported
- message counts for imported conversations
- copied images, audio files, and documents
- current processing stage for each archive

The importer now also keeps explicit provenance records for:

- imported archives
- imported assets

so archive identity, conversation identity, and asset identity can be audited separately instead of being inferred from filenames alone.

## Docker

The container is designed so that `chats` and `assets` live on a host-mounted volume. That means users retain direct access to imported conversations and media from their own machine.

Inside Docker the recommended data layout is:

- `/data/chats`
- `/data/assets`
- `/imports` for read-only export discovery

### Build

```bash
docker build -t ava2016/basic-chatgpt-export-search:v1.1.1 .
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
  -v "$(pwd)/imports:/imports" \
  ava2016/basic-chatgpt-export-search:v1.1.1
```

That setup means:

- imported NDJSON shards are written into your host `chats/`
- imported media files are copied into your host `assets/`
- source exports dropped into host `imports/` are readable at `/imports`
- only `imports/` is scanned for raw export discovery

### Docker Compose

```bash
docker compose up --build
```

The included [`docker-compose.yml`](./docker-compose.yml) mounts:

- `./chats -> /data/chats`
- `./assets -> /data/assets`
- `./imports -> /imports`

and sets:

- `CHATS_DIR=/data/chats`
- `ASSETS_DIR=/data/assets`
- `IMPORT_ROOTS=/imports`

So the app will:

- read already-ingested NDJSON shards from `./chats`
- write new imported NDJSON shards back into `./chats`
- copy imported media into `./assets`
- discover raw ChatGPT export folders placed in `./imports`

The intended workflow is:

1. drop a raw OpenAI export folder or supported archive file into `./imports`
2. click `Discover exports`
3. let the app match by conversation id against already-ingested chats
4. click `Import discovered`

### Push to Docker Hub

```bash
docker push ava2016/basic-chatgpt-export-search:v1.1.1
```

## Repo layout

- [`web/server.js`](./web/server.js): HTTP server, search, asset resolution, ingest APIs
- [`web/index.html`](./web/index.html): single-file UI
- [`chats/`](./chats): canonical imported conversation shards
- [`assets/images/`](./assets/images): canonical imported image attachments
- [`assets/audio/`](./assets/audio): canonical imported audio attachments
- [`assets/documents/`](./assets/documents): canonical imported document attachments
- [`imports/`](./imports): canonical raw-export intake folder

## Changelog

### v1.1.1

- normalized search and import job APIs around `id`
- kept `job_id` only as a temporary compatibility alias on status endpoints
- added archive provenance records with stable archive fingerprints
- changed imported NDJSON shard naming to include an archive fingerprint, so same-named exports no longer collapse into the same shard
- added asset provenance records and canonical asset keys
- changed asset dedupe/import logic to prefer canonical asset identity over basename-only checks
- seeded provenance-aware dedupe from existing on-disk assets so legacy imports are not blindly duplicated
- tightened asset-to-message matching to reduce false-positive asset hits
- added top-level search `mode` serialization for clearer API behavior
- normalized canonical asset URLs to `/assets/images/...`, `/assets/audio/...`, and `/assets/documents/...`
- kept older singular asset routes as compatibility aliases during the transition

### v1.1.0

- switched import intake to the canonical repo-root `imports/` folder
- added automatic archive extraction for supported import files such as `.zip`
- added recursive export-root detection by descending until `conversations.json` is found
- switched canonical assets from symlinked files to copied files
- added PDF/document import, counting, serving, and UI rendering
- added import job polling with per-archive processing stages
- added imported conversation-id and message-count accounting
- added the preceding user prompt to assistant-only text search results
- added the preceding assistant reply to asset-anchored user posts
- added Docker Compose and tightened the Docker image so it can be pulled and run with mounted data folders more cleanly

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

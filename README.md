# Soundcast

Soundcast is a real-time audio broadcasting platform built with Node.js, Fastify, mediasoup, and WebSockets. One instance runs one broadcast with several channels, one per language. Publishers broadcast from the studio, listeners pick a channel, and the owner can record and live-transcribe.

## Features

- Real-time one-to-many audio broadcasting over WebRTC, one channel per language
- Studio for the owner, co-hosts and publishers: broadcast, monitor, team chat, live channel counts
- Recording with per-track output, labelled with an editable event name
- Live transcription with collaborative editing in the studio (MLX sidecar on macOS Apple Silicon)
- Embedded SFU signaling at `/ws` (client-derived `ws(s)://<host>/ws`)

## Architecture

- Backend: Fastify + mediasoup + SQLite (`better-sqlite3`)
- Frontend: static HTML/CSS/JavaScript served by the backend
- Signaling: WebSocket endpoints for the SFU (`/ws`), listener config (`/ws/listen`), the studio feed (`/ws/studio`) and transcripts (`/ws/transcripts/:channel`)

## Quick Start

1. Install dependencies:

```bash
npm install
```

2. Configure `.env` (minimal example):

```bash
LISTEN_IP=0.0.0.0
ANNOUNCED_IP=127.0.0.1
PORT=3000
HTTPS_PORT=3001
ADMIN_PASSWORD=choose-a-private-owner-password
```

3. Start the server:

```bash
npm run dev
# or
npm start
```

Open `/studio` and sign in as owner with `ADMIN_PASSWORD`. Set the team PIN and the
available languages there, then give co-hosts and publishers the studio address and PIN.
Anyone with the PIN can choose a publisher identity, so share it only with the team.
Use HTTPS when people sign in over a network outside a trusted local setup.

Databases from the multi-room versions are upgraded automatically on first start: the
`main` room's PIN and languages carry over, and event names move onto recordings.
Stop any recording before upgrading, and rehearse on a copy first with
`scripts/rehearse-upgrade.mjs` (see [docs/air-gapped-deployment.md](docs/air-gapped-deployment.md#upgrading-an-existing-install)).

## Tests

- `npm test` runs the end-to-end suite against this build. It uses a stand-in transcription
  engine; `SC_ASR=real npm test` uses the real sidecar (run this before a release).
- `npm run test:diff` runs the same scenarios against an older checkout (`SC_OLD_BUILD`) and
  fails on any difference not listed in `tests/expected-differences.json`.
- `tests/load/` has a listener load test; see its README.

## Primary Endpoints

All endpoints need a studio session. Owner-only ones are marked.

- `POST /api/auth/login` (`{ role: "admin", password }` or `{ role: "team", pin }`), `GET /api/auth/me`, `POST /api/auth/logout`
- `GET|PUT /api/access` (owner: team PIN)
- `GET|PUT /api/languages`
- `GET|POST /api/publishers`, `PUT /api/publishers/:id`
- `POST /api/recordings/start`, `POST /api/recordings/stop` (owner)
- `PUT /api/recordings/:id` (owner: rename the event)
- `GET /api/recordings`, `GET /api/recordings/status`
- `GET /api/transcriptions/current`
- `GET /api/transcriptions/channels/:channel_name`
- `POST /api/transcriptions/channels/:channel_name/restart`
- `GET /api/transcriptions/sessions?limit=&offset=`
- `GET /api/transcriptions/sessions/:session_id`
- `GET /api/transcriptions/sessions/:session_id/channels/:channel_name`
- `POST /api/transcriptions/sessions/:session_id/stop`

## Web UI

- `http://localhost:3000/` (listener)
- `http://localhost:3000/studio` (owner, co-host, and publisher workspace, including transcripts)

## MLX Transcription Sidecar (Local)

For live transcription, start the sidecar:

```bash
cd asr-sidecar
./start.sh
```

Auto-restart on crash (macOS `launchd`):

```bash
./scripts/manage-transcription-sidecar-launchd.sh install
./scripts/manage-transcription-sidecar-launchd.sh status
./scripts/manage-transcription-sidecar-launchd.sh logs
```

Backend defaults:
- `TRANSCRIPTION_SIDECAR_URL=http://127.0.0.1:8765`
- `TRANSCRIPTION_MODEL=mlx-community/Qwen3-ASR-0.6B-8bit`

Current scope:
- transcription is enabled only on macOS Apple Silicon when sidecar health is ready
- recording works cross-platform

See [docs/live-transcription-v1.md](docs/live-transcription-v1.md) for how transcription works.

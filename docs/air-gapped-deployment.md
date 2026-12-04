# Air-Gapped Deployment

This guide covers deploying SoundCast in an air-gapped (offline) environment.

## Overview

- The owner signs in to the studio with `ADMIN_PASSWORD`; co-hosts and publishers use the team PIN
- No internet connection required
- Uses the embedded mediasoup SFU (no separate SFU server needed)

## Quick Start with Docker

### 1. Build the Docker Image

```bash
docker build -t soundcast-local .
```

### 2. Set Your Network IP

Find your server's LAN IP address:

```bash
# Linux/macOS
ip addr show | grep "inet " | grep -v 127.0.0.1

# or
hostname -I
```

Export it:

```bash
export HOST_IP=192.168.1.100  # Replace with your actual IP
```

### 3. Run the Container

```bash
docker run -d \
  --name soundcast \
  -p 3000:3000 \
  -p 40000-40100:40000-40100/udp \
  -e ANNOUNCED_IP=$HOST_IP \
  -v soundcast-data:/app/data \
  soundcast-local
```

Or using docker-compose:

```bash
HOST_IP=192.168.1.100 docker-compose up -d
```

### 4. Access the Web UI

- **Listener**: `http://192.168.1.100:3000/`
- **Studio**: `http://192.168.1.100:3000/studio`

## Setting Up the Broadcast

1. Open the studio and sign in as owner with `ADMIN_PASSWORD`
2. Set the team PIN and, under "Available languages", the channels to offer
3. Give co-hosts and publishers the studio address and PIN; they choose a broadcast name and language there

Listeners open the listener address and pick a channel.

## ICE Configuration for Air-Gapped Networks

For fully air-gapped networks on the same LAN subnet:

```json
[]
```

No STUN/TURN servers are needed when all clients are on the same subnet.

For clients across different subnets (but still local network), you may need a local TURN server.

## Upgrading an Existing Install

1. Stop any recording in the studio, then stop the server. A recording still running when the
   old version stops may not resume after the upgrade.
2. Back up the database and recordings folder, and rehearse the upgrade on a copy:
   `node scripts/rehearse-upgrade.mjs --db <soundcast.db> --recordings <recordings dir> --work <scratch dir> --old-build <checkout of the current version>`.
   It upgrades a copy, checks every recording and transcript carried over, and proves the backup
   restores onto the old version. Your live files are only read.
3. Start the new version. Databases from the multi-room versions upgrade on first start.
4. If team members cannot sign in, set the team PIN in the studio: installs that never had a
   room PIN start without one.

## Transferring to Air-Gapped System

If your target environment has no internet:

### Option 1: Docker Image Transfer (Recommended)

```bash
# On internet-connected machine
docker build -t soundcast-local .
docker save soundcast-local -o soundcast-local.tar

# Transfer soundcast-local.tar to air-gapped system (USB, etc.)

# On air-gapped system
docker load -i soundcast-local.tar
docker run -d \
  --name soundcast \
  -p 3000:3000 \
  -p 40000-40100:40000-40100/udp \
  -e ANNOUNCED_IP=192.168.1.100 \
  -v soundcast-data:/app/data \
  soundcast-local
```

### Option 2: Node.js Direct

If you have Node.js available on the target:

1. Copy the entire project directory
2. Ensure Node.js 22+ is installed
3. Run:

```bash
npm install
ANNOUNCED_IP=192.168.1.100 node src/server.js
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `ANNOUNCED_IP` | `127.0.0.1` | Your server's LAN IP (for WebRTC) |
| `PORT` | `3000` | HTTP server port |
| `DB_PATH` | `./soundcast.db` | SQLite database path |
| `RTC_MIN_PORT` | `40000` | WebRTC UDP port range start |
| `RTC_MAX_PORT` | `40100` | WebRTC UDP port range end |
| `RECORDING_RTP_PORT_MIN` | `30000` | Local UDP ports the recorder uses (127.0.0.1 only; keep below 32768 so other apps' outgoing ports don't collide) |
| `RECORDING_RTP_PORT_MAX` | `30999` | End of the recorder's port range |

## Troubleshooting

### No audio between publisher and listener

1. Verify `ANNOUNCED_IP` is set to the correct LAN IP
2. Ensure UDP ports 40000-40100 are not blocked by firewall
3. Check that both clients can reach the server IP

### Cannot connect to WebSocket

1. Use `http://` not `https://` for local deployments
2. Verify the server is running: `curl http://<ip>:3000/api/config`

### Database errors

Ensure the data directory is writable:
```bash
docker exec soundcast ls -la /app/data
```
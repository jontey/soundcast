#!/usr/bin/env bash
# Drop-in for scripts/start-transcription-sidecar.sh: set TRANSCRIPTION_SIDECAR_START_SCRIPT to this file.
set -euo pipefail
exec "${STUB_NODE:-node}" "$(dirname "$0")/stub-sidecar.mjs"

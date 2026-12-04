# Live Transcription v1 (MLX + Yjs)

This document describes the current implementation.

## Runtime

- Node coordinates the transcription lifecycle; one session runs at a time, alongside the active recording.
- Python sidecar (`asr-sidecar/app.py`) runs `mlx-audio` with:
  - `mlx-community/Qwen3-ASR-0.6B-8bit`
- Scope: macOS Apple Silicon only for transcription.

## Lifecycle

1. The owner starts recording from the studio with:
   - `event_name` (optional; defaults to `Event YYYY-MM-DD HH:MM`, renameable later)
   - `enable_transcription` (default `true`; the studio's Live transcription checkbox)
2. Node verifies sidecar readiness.
3. Recording starts, then transcription session starts.
4. Per-producer recording segments are polled and sent to sidecar.
5. Final ASR text is:
   - stored in `transcript_segments_v2`
   - appended to Yjs channel doc
6. Stop recording stops transcription and persists doc snapshots.

## Collaborative Editing

- WebSocket route: `/ws/transcripts/:channel_name` (add `?sessionId=` for a past session)
- Auth: any signed-in studio session (owner or team PIN).
- Everyone in the studio can view and edit every channel doc.

## Storage

Active tables:
- `transcription_sessions_v2`
- `transcription_streams_v2`
- `transcript_segments_v2`
- `transcript_docs_v2`

`transcription_sessions_v2.event_name` is kept in step with `recordings.event_name` when an event is renamed.

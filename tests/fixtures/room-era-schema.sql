-- Room-era schema, copied verbatim from src/db/schema.sql at commit 192f929 (the last multi-room build).
-- Used to build a room-era database for the upgrade test. Do not edit: it is a historical fixture.
-- Soundcast Database Schema
-- SQLite version

-- 2.2. Room Model
CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL UNIQUE, -- URL-friendly identifier
    room_pin_hash TEXT,
    room_pin TEXT,                               -- Shared co-host PIN, readable so the owner can see it
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS room_languages (
    room_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (room_id, name),
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

-- 2.3. Publisher Model (token-based authentication for broadcasters)
-- Each publisher broadcasts to a specific channel_name
CREATE TABLE IF NOT EXISTS publishers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    channel_name TEXT NOT NULL, -- Channel to broadcast to
    join_token TEXT NOT NULL, -- Plain text token for display in admin UI
    join_token_hash TEXT NOT NULL UNIQUE, -- Secure hash for verification
    transcription_language TEXT DEFAULT 'en', -- Legacy unused column (reserved for future features)
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id)
);

-- 2.55. Events Model (named occasions that group recordings, renameable after recording starts)
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id)
);

CREATE INDEX IF NOT EXISTS idx_events_room_id ON events(room_id);

-- 2.6. Recordings Model (room-level recording sessions)
CREATE TABLE IF NOT EXISTS recordings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    event_id INTEGER REFERENCES events(id),     -- Added by ensureColumns on older databases
    folder_name TEXT NOT NULL,                   -- Unique folder: "roomSlug_YYYYMMDD_HHMMSS"
    status TEXT NOT NULL DEFAULT 'recording',    -- recording, stopped, error
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stopped_at DATETIME,
    FOREIGN KEY (room_id) REFERENCES rooms(id)
);

-- 2.7. Recording Tracks Model (individual producer recordings within a session)
CREATE TABLE IF NOT EXISTS recording_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recording_id INTEGER NOT NULL,
    channel_name TEXT NOT NULL,
    producer_id TEXT NOT NULL,                   -- mediasoup producer ID
    producer_name TEXT,                          -- Publisher name if available
    file_path TEXT NOT NULL,                     -- Relative path within recording folder
    status TEXT NOT NULL DEFAULT 'recording',    -- recording, stopped, error
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stopped_at DATETIME,
    FOREIGN KEY (recording_id) REFERENCES recordings(id)
);

-- Create indexes for better query performance
CREATE INDEX IF NOT EXISTS idx_rooms_slug ON rooms(slug);
CREATE INDEX IF NOT EXISTS idx_publishers_room_id ON publishers(room_id);
CREATE INDEX IF NOT EXISTS idx_publishers_join_token_hash ON publishers(join_token_hash);
CREATE INDEX IF NOT EXISTS idx_recordings_room_id ON recordings(room_id);
CREATE INDEX IF NOT EXISTS idx_recordings_status ON recordings(status);
CREATE INDEX IF NOT EXISTS idx_recording_tracks_recording_id ON recording_tracks(recording_id);

-- 2.8. Legacy Transcripts Model (dormant, retained for compatibility)
CREATE TABLE IF NOT EXISTS transcripts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    channel_name TEXT NOT NULL,
    producer_id TEXT NOT NULL,       -- mediasoup producer UUID
    producer_name TEXT,
    text_content TEXT NOT NULL,
    timestamp_start REAL NOT NULL,   -- Unix timestamp (seconds.milliseconds)
    timestamp_end REAL NOT NULL,
    confidence_score REAL,           -- 0.0 to 1.0
    language TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transcripts_room_id ON transcripts(room_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_producer_id ON transcripts(producer_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_timestamp ON transcripts(timestamp_start);
CREATE INDEX IF NOT EXISTS idx_transcripts_channel ON transcripts(channel_name);

-- 2.9. Legacy Embedding Metadata Model (dormant)
CREATE TABLE IF NOT EXISTS embedding_metadata (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transcript_id INTEGER NOT NULL UNIQUE,
    room_id INTEGER NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (transcript_id) REFERENCES transcripts(id) ON DELETE CASCADE
);

-- 2.10. Legacy Vector Embeddings Table (dormant)
-- Optional: sqlite-vec extension may be loaded if present
CREATE VIRTUAL TABLE IF NOT EXISTS transcript_embeddings USING vec0(
  embedding float[384]
);

-- Index for efficient rowid lookups (transcript_id is stored as rowid)
-- The vec0 virtual table uses rowid as the primary key

-- 3.x. Transcription v2 (active)
CREATE TABLE IF NOT EXISTS transcription_sessions_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id INTEGER NOT NULL,
    recording_id INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    model_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', -- active, stopped, error
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stopped_at DATETIME,
    error_message TEXT,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    FOREIGN KEY (recording_id) REFERENCES recordings(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transcription_streams_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    room_id INTEGER NOT NULL,
    channel_name TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    publisher_id INTEGER,
    producer_name TEXT,
    status TEXT NOT NULL DEFAULT 'active', -- active, stopped, error
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stopped_at DATETIME,
    UNIQUE(session_id, producer_id),
    FOREIGN KEY (session_id) REFERENCES transcription_sessions_v2(id) ON DELETE CASCADE,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transcript_segments_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    stream_id INTEGER NOT NULL,
    room_id INTEGER NOT NULL,
    channel_name TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    publisher_id INTEGER,
    segment_file TEXT,
    text_content TEXT NOT NULL,
    timestamp_start_ms INTEGER,
    timestamp_end_ms INTEGER,
    confidence_score REAL,
    language TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES transcription_sessions_v2(id) ON DELETE CASCADE,
    FOREIGN KEY (stream_id) REFERENCES transcription_streams_v2(id) ON DELETE CASCADE,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transcript_docs_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    room_id INTEGER NOT NULL,
    channel_name TEXT NOT NULL,
    text_content TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_id, channel_name),
    FOREIGN KEY (session_id) REFERENCES transcription_sessions_v2(id) ON DELETE CASCADE,
    FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transcription_sessions_v2_room_status
ON transcription_sessions_v2(room_id, status);

CREATE INDEX IF NOT EXISTS idx_transcription_sessions_v2_room_started
ON transcription_sessions_v2(room_id, started_at);

CREATE INDEX IF NOT EXISTS idx_transcription_streams_v2_session
ON transcription_streams_v2(session_id);

CREATE INDEX IF NOT EXISTS idx_transcript_segments_v2_session_channel
ON transcript_segments_v2(session_id, channel_name, created_at);

CREATE INDEX IF NOT EXISTS idx_transcript_docs_v2_room_channel
ON transcript_docs_v2(room_id, channel_name);

-- Soundcast schema: one instance, one set of channels.
-- Databases created before rooms were removed are upgraded by database.js (upgradeFromRooms).

-- Instance-wide settings (e.g. the team PIN).
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
);

-- Channels listeners can pick, in display order. Each channel is one language.
CREATE TABLE IF NOT EXISTS channels (
    name TEXT PRIMARY KEY,
    position INTEGER NOT NULL
);

-- Broadcast identities created from the studio.
CREATE TABLE IF NOT EXISTS publishers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    channel_name TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS recordings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_name TEXT NOT NULL,                    -- Editable label, defaults to "Event YYYY-MM-DD HH:MM"
    folder_name TEXT NOT NULL,                   -- Unique folder: "soundcast_YYYYMMDD_HHMMSS"
    status TEXT NOT NULL DEFAULT 'recording',    -- recording, stopped, error
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stopped_at DATETIME
);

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

CREATE INDEX IF NOT EXISTS idx_recordings_status ON recordings(status);
CREATE INDEX IF NOT EXISTS idx_recording_tracks_recording_id ON recording_tracks(recording_id);

CREATE TABLE IF NOT EXISTS transcription_sessions_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recording_id INTEGER NOT NULL,
    event_name TEXT NOT NULL,                    -- Copy of recordings.event_name, kept in step on rename
    model_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', -- active, stopped, error
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stopped_at DATETIME,
    error_message TEXT,
    FOREIGN KEY (recording_id) REFERENCES recordings(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transcription_streams_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    channel_name TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    publisher_id INTEGER,
    producer_name TEXT,
    status TEXT NOT NULL DEFAULT 'active', -- active, stopped, error
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stopped_at DATETIME,
    UNIQUE(session_id, producer_id),
    FOREIGN KEY (session_id) REFERENCES transcription_sessions_v2(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transcript_segments_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    stream_id INTEGER NOT NULL,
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
    FOREIGN KEY (stream_id) REFERENCES transcription_streams_v2(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transcript_docs_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    channel_name TEXT NOT NULL,
    text_content TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_id, channel_name),
    FOREIGN KEY (session_id) REFERENCES transcription_sessions_v2(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transcription_sessions_v2_status
ON transcription_sessions_v2(status);

CREATE INDEX IF NOT EXISTS idx_transcription_sessions_v2_started
ON transcription_sessions_v2(started_at);

CREATE INDEX IF NOT EXISTS idx_transcription_streams_v2_session
ON transcription_streams_v2(session_id);

CREATE INDEX IF NOT EXISTS idx_transcript_segments_v2_session_channel
ON transcript_segments_v2(session_id, channel_name, created_at);

CREATE INDEX IF NOT EXISTS idx_transcript_docs_v2_channel
ON transcript_docs_v2(channel_name);

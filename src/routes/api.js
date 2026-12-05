import { requireSession, requireAdmin, revokeTeamSessions } from '../auth.js';
import { getTeamPin, setTeamPin, getChannels, setChannels } from '../db/models/settings.js';
import { createPublisher, listPublishers, getPublisherById, updatePublisher, deletePublishersNotOn } from '../db/models/publisher.js';
import { startRecording, stopRecording, getRecordingStatus, isRecording } from '../recording/recorder.js';
import { listRecordings, renameRecording, defaultEventName, normalizeEventName, MAX_EVENT_NAME_LENGTH } from '../db/models/recording.js';
import { listTranscriptionSessions, countTranscriptionSessions } from '../db/models/transcription.js';

function publicPublisher(publisher) {
  return { id: publisher.id, name: publisher.name, channel_name: publisher.channel_name, created_at: publisher.created_at };
}

function parseSessionId(request, reply) {
  const sessionId = parseInt(request.params.session_id, 10);
  if (!Number.isFinite(sessionId) || sessionId <= 0) {
    reply.code(400).send({ error: 'Bad Request', message: 'Invalid session_id' });
    return null;
  }
  return sessionId;
}

/** Recording status merged with the live transcription status, as sent to the studio. */
export function recordingStatusWithTranscription(status, transcriptionRuntime) {
  const transcription = transcriptionRuntime ? transcriptionRuntime.getTranscriptionStatus() : null;
  return {
    ...(status || { isRecording: false }),
    transcriptionActive: Boolean(transcription),
    transcriptionSessionId: transcription?.transcriptionSessionId || null,
    eventName: status?.eventName || transcription?.eventName || null,
    modelName: transcription?.modelName || null,
    sidecarMode: transcription?.sidecarMode || null,
    sidecarInstanceCount: transcription?.sidecarInstanceCount || 0,
    sidecarCapacity: transcription?.sidecarCapacity || null,
    sidecarOverflow: Boolean(transcription?.sidecarOverflow)
  };
}

/**
 * Register REST API routes
 */
export async function registerApiRoutes(fastify) {
  fastify.addHook('preHandler', requireSession);

  const runtimeOf = request => request.server.transcriptionRuntime || null;
  const requireRuntime = (request, reply) => {
    const runtime = runtimeOf(request);
    if (!runtime) reply.code(503).send({ error: 'Service Unavailable', message: 'Transcription runtime is not configured' });
    return runtime;
  };
  const notifyStatus = request => request.server.notifyRecordingStatusChange?.(getRecordingStatus() || { isRecording: false });

  fastify.get('/api/config', async () => ({}));

  // ============ Team access and channels ============

  fastify.get('/api/access', { preHandler: requireAdmin }, async () => getTeamPin());

  fastify.put('/api/access', { preHandler: requireAdmin }, async (request, reply) => {
    const pin = request.body?.pin;
    if (typeof pin !== 'string' || pin.length < 6 || pin.length > 64) {
      return reply.code(400).send({ message: 'PIN must be 6 to 64 characters' });
    }
    setTeamPin(pin);
    revokeTeamSessions();
    return { ok: true };
  });

  fastify.get('/api/languages', async () => ({ languages: getChannels() }));

  fastify.put('/api/languages', async (request, reply) => {
    const languages = request.body?.languages;
    if (!Array.isArray(languages) || languages.length < 1 || languages.length > 30 ||
        languages.some(name => typeof name !== 'string' || !name.trim() || name.trim().length > 60) ||
        new Set(languages.map(name => name.trim().toLocaleLowerCase())).size !== languages.length) {
      return reply.code(400).send({ message: 'Enter 1 to 30 unique language names, up to 60 characters each' });
    }
    const normalized = languages.map(name => name.trim());
    const isChannelLive = request.server.isChannelLive || (() => false);
    const liveRemoved = getChannels().find(name => !normalized.includes(name) && isChannelLive(name));
    if (liveRemoved) {
      return reply.code(409).send({ message: `Someone is broadcasting in ${liveRemoved}. Stop that broadcast before removing it.` });
    }
    // Publishers are just broadcast names, so ones on a removed language go with it.
    deletePublishersNotOn(normalized);
    setChannels(normalized);
    return { languages: normalized };
  });

  // ============ Publishers ============

  fastify.post('/api/publishers', async (request, reply) => {
    const { name, channel_name } = request.body || {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80 || typeof channel_name !== 'string' || !channel_name) {
      return reply.code(400).send({ error: 'Bad Request', message: 'Missing required fields: name, channel_name' });
    }
    if (!getChannels().includes(channel_name)) return reply.code(400).send({ message: 'Choose an available language' });
    return reply.code(201).send(publicPublisher(createPublisher({ name: name.trim(), channel_name })));
  });

  fastify.get('/api/publishers', async () => ({ publishers: listPublishers().map(publicPublisher) }));

  fastify.put('/api/publishers/:id', async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!getPublisherById(id)) return reply.code(404).send({ error: 'Not Found', message: 'Publisher not found' });
    const { name, channel_name } = request.body || {};
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 80)) {
      return reply.code(400).send({ message: 'Enter a name up to 80 characters' });
    }
    if (channel_name !== undefined && !getChannels().includes(channel_name)) {
      return reply.code(400).send({ message: 'Choose an available language' });
    }
    return publicPublisher(updatePublisher(id, { name: name?.trim(), channel_name }));
  });

  // ============ Recording ============

  // Owner only. event_name is optional: the recording starts under a dated default name the owner can rename later.
  fastify.post('/api/recordings/start', { preHandler: requireAdmin }, async (request, reply) => {
    const body = request.body || {};
    const eventName = normalizeEventName(body.event_name) || defaultEventName();
    const enableTranscription = body.enable_transcription !== false;

    if (isRecording()) {
      return reply.code(409).send({ error: 'Conflict', message: 'Recording already in progress' });
    }

    const transcriptionRuntime = runtimeOf(request);
    if (enableTranscription) {
      if (!transcriptionRuntime) {
        return reply.code(503).send({ error: 'Service Unavailable', message: 'Transcription runtime is not configured' });
      }
      try {
        await transcriptionRuntime.ensureAvailableOrThrow();
      } catch (error) {
        return reply.code(503).send({ error: 'Service Unavailable', message: error.message });
      }
    }

    const result = await startRecording(eventName);
    let transcriptionStatus = null;
    if (enableTranscription) {
      try {
        transcriptionStatus = await transcriptionRuntime.startSession({
          recordingId: result.recordingId,
          folderName: result.folderName,
          eventName,
          initialTracks: result.tracks || []
        });
      } catch (error) {
        await stopRecording();
        await transcriptionRuntime.stopSession('error', error.message);
        const overflow = error.code === 'SIDECAR_CAPACITY_EXCEEDED';
        return reply.code(503).send({
          error: 'Service Unavailable',
          message: overflow ? 'sidecar_capacity_exceeded' : `Failed to start transcription: ${error.message}`,
          code: overflow ? 'sidecar_capacity_exceeded' : 'transcription_start_failed'
        });
      }
    }

    request.server.notifyRecordingStatusChange?.({
      isRecording: true,
      recordingId: result.recordingId,
      folderName: result.folderName,
      startedAt: result.startedAt,
      trackCount: result.trackCount,
      eventName
    });

    return {
      message: 'Recording started',
      ...result,
      eventName,
      transcriptionActive: Boolean(transcriptionStatus),
      transcriptionSessionId: transcriptionStatus?.transcriptionSessionId || null,
      sidecarMode: transcriptionStatus?.sidecarMode || null,
      sidecarInstanceCount: transcriptionStatus?.sidecarInstanceCount || 0,
      sidecarCapacity: transcriptionStatus?.sidecarCapacity || null,
      sidecarOverflow: Boolean(transcriptionStatus?.sidecarOverflow)
    };
  });

  fastify.post('/api/recordings/stop', { preHandler: requireAdmin }, async (request, reply) => {
    if (!isRecording()) {
      return reply.code(404).send({ error: 'Not Found', message: 'No active recording' });
    }
    const result = await stopRecording();
    const transcriptionRuntime = runtimeOf(request);
    const transcriptionStatus = transcriptionRuntime ? await transcriptionRuntime.stopSession() : null;

    request.server.notifyRecordingStatusChange?.({
      isRecording: false,
      recordingId: result.recordingId,
      folderName: result.folderName,
      startedAt: result.startedAt,
      stoppedAt: result.stoppedAt,
      trackCount: result.trackCount,
      eventName: result.eventName
    });

    return { message: 'Recording stopped', ...result, transcription: transcriptionStatus };
  });

  // Rename a recording's event (owner only), during or after recording.
  fastify.put('/api/recordings/:id', { preHandler: requireAdmin }, async (request, reply) => {
    const name = normalizeEventName(request.body?.event_name);
    if (!name) return reply.code(400).send({ error: 'Bad Request', message: 'Event name is required' });
    const recording = renameRecording(Number(request.params.id), name);
    if (!recording) return reply.code(404).send({ error: 'Not Found', message: 'Recording not found' });

    const status = getRecordingStatus();
    if (status?.recordingId === recording.id) {
      runtimeOf(request)?.renameEvent(recording.id, recording.event_name);
      notifyStatus(request);
    }
    return { id: recording.id, eventName: recording.event_name, maxLength: MAX_EVENT_NAME_LENGTH };
  });

  fastify.get('/api/recordings/status', async request => recordingStatusWithTranscription(getRecordingStatus(), runtimeOf(request)));

  fastify.get('/api/recordings', async () => ({
    recordings: listRecordings().map(r => ({
      id: r.id,
      eventName: r.event_name,
      folderName: r.folder_name,
      status: r.status,
      startedAt: r.started_at,
      stoppedAt: r.stopped_at
    }))
  }));

  // ============ Transcription ============

  fastify.get('/api/transcriptions/current', async (request, reply) => {
    const runtime = requireRuntime(request, reply);
    if (!runtime) return;
    const payload = runtime.getCurrentDocs();
    if (!payload) return reply.code(404).send({ error: 'Not Found', message: 'No active transcription session' });
    return payload;
  });

  fastify.get('/api/transcriptions/sessions', async (request) => {
    const rawLimit = parseInt(request.query?.limit ?? '20', 10);
    const rawOffset = parseInt(request.query?.offset ?? '0', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 100)) : 20;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;
    const sessions = listTranscriptionSessions(limit, offset);
    const total = countTranscriptionSessions();
    return {
      sessions: sessions.map(session => ({
        id: session.id,
        recordingId: session.recording_id,
        eventName: session.event_name,
        modelName: session.model_name,
        status: session.status,
        startedAt: session.started_at,
        stoppedAt: session.stopped_at,
        errorMessage: session.error_message
      })),
      pagination: { limit, offset, total, hasMore: offset + sessions.length < total }
    };
  });

  fastify.get('/api/transcriptions/sessions/:session_id', async (request, reply) => {
    const sessionId = parseSessionId(request, reply);
    if (!sessionId) return;
    const runtime = requireRuntime(request, reply);
    if (!runtime) return;
    const payload = runtime.getSessionDocs(sessionId);
    if (!payload) return reply.code(404).send({ error: 'Not Found', message: 'Transcription session not found' });
    return payload;
  });

  fastify.get('/api/transcriptions/sessions/:session_id/channels/:channel_name', async (request, reply) => {
    const sessionId = parseSessionId(request, reply);
    if (!sessionId) return;
    const runtime = requireRuntime(request, reply);
    if (!runtime) return;
    const payload = runtime.getSessionChannelDoc(sessionId, request.params.channel_name);
    if (!payload) return reply.code(404).send({ error: 'Not Found', message: 'Transcription session not found' });
    return payload;
  });

  fastify.post('/api/transcriptions/sessions/:session_id/stop', { preHandler: requireAdmin }, async (request, reply) => {
    const sessionId = parseSessionId(request, reply);
    if (!sessionId) return;
    const runtime = requireRuntime(request, reply);
    if (!runtime) return;
    const reason = (request.body?.reason || 'Stopped by admin').toString().trim().slice(0, 500) || 'Stopped by admin';
    const payload = await runtime.forceStopSession(sessionId, reason);
    if (!payload) return reply.code(404).send({ error: 'Not Found', message: 'Transcription session not found' });
    notifyStatus(request);
    return {
      message: payload.status === 'stopped' ? 'Transcription session stopped' : `Session is already ${payload.status}`,
      ...payload
    };
  });

  fastify.post('/api/transcriptions/channels/:channel_name/restart', { preHandler: requireAdmin }, async (request, reply) => {
    const runtime = requireRuntime(request, reply);
    if (!runtime) return;
    try {
      const payload = await runtime.restartChannel(request.params.channel_name);
      if (!payload) return reply.code(404).send({ error: 'Not Found', message: 'No active transcription session' });
      if (!payload.restarted) {
        return reply.code(404).send({ error: 'Not Found', message: 'No active transcription stream for this channel', ...payload });
      }
      notifyStatus(request);
      return { message: `Transcription restarted for channel ${payload.channelName}`, ...payload };
    } catch (error) {
      const overflow = error.code === 'SIDECAR_CAPACITY_EXCEEDED';
      return reply.code(overflow ? 503 : 500).send({
        error: overflow ? 'Service Unavailable' : 'Internal Server Error',
        message: overflow ? 'sidecar_capacity_exceeded' : (error.message || 'Failed to restart transcription channel'),
        code: overflow ? 'sidecar_capacity_exceeded' : 'transcription_channel_restart_failed'
      });
    }
  });

  fastify.get('/api/transcriptions/channels/:channel_name', async (request, reply) => {
    const runtime = requireRuntime(request, reply);
    if (!runtime) return;
    const payload = runtime.getChannelDoc(request.params.channel_name);
    if (!payload) return reply.code(404).send({ error: 'Not Found', message: 'No active transcription session' });
    return payload;
  });
}

// The Soundcast scenarios, written once and run against either build through its adapter.
// Each scenario records normalised observations (rec.obs) and checks the new build's intended
// behaviour (rec.expect). Scenarios run in order and share one story: sign in, configure,
// broadcast, chat, record, rename, stop, restart mid-recording, revoke sessions.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { HttpClient, RecordedSocket } from './lib/client.mjs';
import { MediaLab, waitForLiveAudio } from './lib/media.mjs';
import { Recorder, shape, sortedKeys, messageTypes, recordingFiles, summariseFiles } from './lib/observe.mjs';
import { SoundcastServer } from './lib/server.mjs';
import { audioFile, timeouts } from './lib/config.mjs';

// First line of an error thrown inside page.evaluate, without Playwright's prefix.
const errorText = error => String(error.message || error).split('\n')[0].replace(/^.*Error: /, '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitUntil(fn, { timeoutMs = 10000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}

function query(ctx, sql, ...params) {
  const db = new Database(ctx.server.dbPath, { readonly: true, timeout: 5000 });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function withDb(ctx, fn) {
  const db = new Database(ctx.server.dbPath, { readonly: true, timeout: 5000 });
  try { return fn(db); } finally { db.close(); }
}

async function login(ctx, role, secret) {
  const client = new HttpClient(ctx.server.base);
  const res = await client.post('/api/auth/login', ctx.adapter.loginBody(role, secret));
  return { client, res };
}

const wsUrl = (ctx, p) => ctx.server.base.replace(/^http/, 'ws') + p;
const api = (ctx, p) => ctx.adapter.api + p;

async function transcriptText(ctx, client) {
  const res = await client.get(api(ctx, '/transcriptions/current'));
  const docs = res.body?.docs || [];
  return { res, docs, withText: docs.filter(doc => (doc.text || '').trim()).map(doc => doc.channelName).sort() };
}

function statusFromSocket(ctx, socket, predicate, from = 0, timeoutMs = 10000) {
  return socket.waitFor(message => {
    const status = ctx.adapter.recordingStatusFrom(message);
    return status && predicate(status);
  }, { timeoutMs, from });
}

/** Recording folders on disk that belong to recordings.folder_name. */
function folderFiles(ctx, folderName) {
  return recordingFiles(path.join(ctx.server.recordingDir, folderName));
}

// ---------------------------------------------------------------------------------------------

export const scenarios = [
  {
    name: 'pages',
    async run(ctx, rec) {
      const anon = new HttpClient(ctx.server.base);
      const pages = { root: '/', studio: '/studio', admin: '/admin', roomListen: '/room/main/listen', roomPublish: '/room/main/publish', listenV2: '/room/main/listen-v2', config: '/api/config' };
      for (const [key, url] of Object.entries(pages)) {
        const status = (await anon.get(url)).status;
        const expected = { root: 200, studio: 200, config: 200 }[key] ?? 404;
        rec.expect(`status.${key}`, status, expected);
      }
    }
  },

  {
    name: 'owner-sign-in',
    async run(ctx, rec) {
      const anon = new HttpClient(ctx.server.base);
      rec.expect('anonymousLanguages.status', (await anon.get(api(ctx, '/languages'))).status, 401);
      rec.expect('wrongPassword.status', (await login(ctx, 'owner', 'nope')).res.status, 401);
      const { client, res } = await login(ctx, 'owner', 'ownerpass');
      rec.expect('login.status', res.status, 200);
      rec.obs('login.body', res.body);
      rec.expect('login.setsHttpOnlyCookie', /HttpOnly/.test(res.headers.get('set-cookie') || ''), true);
      const me = await client.get('/api/auth/me');
      rec.expect('me.status', me.status, 200);
      rec.obs('me.body', me.body);
      ctx.owner = client;
      await ctx.adapter.setup(client);
    }
  },

  {
    name: 'team-pin',
    async run(ctx, rec) {
      const owner = ctx.owner;
      const before = await owner.get(api(ctx, '/access'));
      rec.expect('getAccess.status', before.status, 200);
      rec.expect('getAccess.before', before.body, { pin: null, pinSet: false });
      rec.expect('setShortPin.status', (await owner.put(api(ctx, '/access'), { pin: '123' })).status, 400);
      rec.expect('setPin.status', (await owner.put(api(ctx, '/access'), { pin: '123456' })).status, 200);
      rec.expect('getAccess.after', (await owner.get(api(ctx, '/access'))).body, { pin: '123456', pinSet: true });
      rec.expect('teamWrongPin.status', (await login(ctx, 'team', '000000')).res.status, 401);
      const { client: team, res } = await login(ctx, 'team', '123456');
      rec.expect('teamLogin.status', res.status, 200);
      rec.obs('teamLogin.body', res.body);
      rec.obs('teamMe.body', (await team.get('/api/auth/me')).body);
      rec.expect('teamGetAccess.status', (await team.get(api(ctx, '/access'))).status, 401);
      rec.expect('teamSetPin.status', (await team.put(api(ctx, '/access'), { pin: '999999' })).status, 401);
      rec.expect('teamStartRecording.status', (await team.post(api(ctx, '/recordings/start'), { enable_transcription: false })).status, 401);
      ctx.team = team;
    }
  },

  {
    name: 'languages',
    async run(ctx, rec) {
      const { owner, team } = ctx;
      rec.expect('default', (await owner.get(api(ctx, '/languages'))).body, { languages: ['English'] });
      const add = await team.put(api(ctx, '/languages'), { languages: ['English', 'Malay', 'Tamil'] });
      rec.expect('teamAdd.status', add.status, 200);
      rec.expect('teamAdd.body', add.body, { languages: ['English', 'Malay', 'Tamil'] });
      const remove = await owner.put(api(ctx, '/languages'), { languages: ['English', 'Malay'] });
      rec.expect('removeUnused.status', remove.status, 200);
      rec.expect('duplicate.status', (await owner.put(api(ctx, '/languages'), { languages: ['English', ' english'] })).status, 400);
      rec.expect('empty.status', (await owner.put(api(ctx, '/languages'), { languages: [] })).status, 400);
      rec.expect('after', (await team.get(api(ctx, '/languages'))).body, { languages: ['English', 'Malay'] });

      const listen = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.listenWsPath));
      listen.send({ type: 'get-config' });
      const config = await listen.waitFor(m => m.type === 'config');
      rec.expect('listenConfig.channels', config?.data?.channels, ['English', 'Malay']);
      rec.obs('listenConfig.shape', shape(config));
      listen.close();
    }
  },

  {
    name: 'publishers',
    async run(ctx, rec) {
      const { owner, team } = ctx;
      const ana = await team.post(api(ctx, '/publishers'), { name: 'Ana', channel_name: 'English' });
      rec.expect('teamCreate.status', ana.status, 201);
      rec.obs('teamCreate.shape', shape(ana.body));
      const siti = await owner.post(api(ctx, '/publishers'), { name: 'Siti', channel_name: 'Malay' });
      rec.expect('ownerCreate.status', siti.status, 201);
      rec.obs('ownerCreate.shape', shape(siti.body));
      rec.expect('unknownLanguage.status', (await owner.post(api(ctx, '/publishers'), { name: 'X', channel_name: 'Klingon' })).status, 400);
      rec.expect('missingName.status', (await owner.post(api(ctx, '/publishers'), { channel_name: 'English' })).status, 400);
      const list = await team.get(api(ctx, '/publishers'));
      rec.expect('list.names', (list.body?.publishers || []).map(p => `${p.name}/${p.channel_name}`).sort(), ['Ana/English', 'Siti/Malay']);
      rec.obs('list.itemShape', shape(list.body?.publishers?.[0]));
      ctx.state.ana = ana.body.id;
      ctx.state.siti = siti.body.id;
    }
  },

  {
    name: 'studio-feed',
    async run(ctx, rec) {
      const anon = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.studioWsPath)).catch(() => null);
      const anonClosed = anon ? await anon.waitClosed(5000) : { code: 'refused' };
      rec.expect('anonymous.closeCode', anonClosed?.code ?? null, 1008);
      ctx.ownerWs = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.studioWsPath), { cookie: ctx.owner.cookie });
      ctx.teamWs = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.studioWsPath), { cookie: ctx.team.cookie });
      await sleep(1000);
      rec.obs('owner.initialTypes', messageTypes(ctx.ownerWs.messages));
      rec.obs('team.initialTypes', messageTypes(ctx.teamWs.messages));
      const stats = ctx.ownerWs.messages.map(m => ctx.adapter.channelStatsFrom(m)).find(Boolean);
      rec.obs('owner.initialChannelStats', stats);
      const status = ctx.ownerWs.messages.map(m => ctx.adapter.recordingStatusFrom(m)).find(Boolean);
      rec.expect('owner.initialRecordingStatus.isRecording', status?.isRecording ?? null, false);
      rec.obs('owner.initialRecordingStatus.shape', shape(status));
    }
  },

  {
    name: 'broadcast',
    async run(ctx, rec) {
      const lab = ctx.lab = await MediaLab.launch({ audioFile: audioFile(ctx.asrMode) });
      const base = ctx.server.base;
      const id = ctx.adapter.channelId;

      // Unauthorised publish attempts are refused.
      const stranger = await lab.actor(base, '');
      rec.expect('anonymousPublish.error', await stranger.call('publish', id('English'), ctx.state.ana).then(() => 'published', errorText), 'Publisher access denied');
      await stranger.close();
      const wrongChannel = await lab.actor(base, ctx.team.cookie);
      rec.expect('wrongChannelPublish.error', await wrongChannel.call('publish', id('English'), ctx.state.siti).then(() => 'published', errorText), 'Publisher access denied');
      await wrongChannel.close();

      ctx.pubA = await lab.actor(base, ctx.team.cookie);
      const a = await ctx.pubA.call('publish', id('English'), ctx.state.ana);
      ctx.pubB = await lab.actor(base, ctx.owner.cookie);
      const b = await ctx.pubB.call('publish', id('Malay'), ctx.state.siti);
      rec.expect('publish.producerIds', [Boolean(a.producerId), Boolean(b.producerId)], [true, true]);
      ctx.state.producerA = a.producerId;
      ctx.state.producerB = b.producerId;

      ctx.listenEn = await lab.actor(base, '');
      ctx.listenMs = await lab.actor(base, '');
      rec.expect('listenEnglish.reply', await ctx.listenEn.call('listen', id('English')), 'consumer-created');
      rec.expect('listenMalay.reply', await ctx.listenMs.call('listen', id('Malay')), 'consumer-created');
      const en = await waitForLiveAudio(ctx.listenEn);
      const ms = await waitForLiveAudio(ctx.listenMs);
      const summary = (stats, producerId) => ({
        tracks: stats.length,
        allLive: stats.length > 0 && stats.every(s => s.kind === 'audio' && s.readyState === 'live'),
        receivingBytes: stats.length > 0 && stats.every(s => s.bytesReceived > 0),
        routedToOwnPublisher: stats.length === 1 && stats[0].producerId === producerId
      });
      const live = { tracks: 1, allLive: true, receivingBytes: true, routedToOwnPublisher: true };
      rec.expect('listenerEnglish.audio', summary(en, a.producerId), live);
      rec.expect('listenerMalay.audio', summary(ms, b.producerId), live);
      rec.expect('publisherA.sendingBytes', ((await ctx.pubA.call('publisherStats'))?.bytesSent || 0) > 0, true);

      const unknown = await lab.actor(base, '');
      rec.expect('listenUnknownChannel.reply', await unknown.call('listen', id('Klingon')).catch(errorText), 'Unknown channel');
      await unknown.close();

      // Studio counts: one publisher and one listener per channel.
      const from = ctx.ownerWs.messages.length;
      ctx.ownerWs.send({ type: 'refresh' });
      const statsMessage = await ctx.ownerWs.waitFor(m => ctx.adapter.channelStatsFrom(m), { from });
      const stats = ctx.adapter.channelStatsFrom(statsMessage || {}) || {};
      const counts = Object.fromEntries(Object.entries(stats).map(([name, s]) => [name, `${s.publishers}p/${s.subscribers}s`]));
      rec.expect('studioStats', counts, { English: '1p/1s', Malay: '1p/1s' });
      rec.obs('studioUpdateTypes', messageTypes(ctx.ownerWs.messages.slice(0, from)));

      if (ctx.build === 'new') {
        // The owner switches a live publisher's noise suppression; only owners see and use the control.
        const liveFrom = ctx.ownerWs.messages.length;
        ctx.ownerWs.send({ type: 'refresh' });
        const liveMessage = await ctx.ownerWs.waitFor(m => m.type === 'live-publishers', { from: liveFrom });
        const ana = liveMessage?.publishers?.find(p => p.publisherId === ctx.state.ana);
        rec.expect('livePublishers.ana', ana && { channelName: ana.channelName, noiseSuppression: ana.noiseSuppression }, { channelName: 'English', noiseSuppression: false });
        rec.expect('team.seesLivePublishers', ctx.teamWs.messages.some(m => m.type === 'live-publishers'), false);
        ctx.teamWs.send({ type: 'set-noise-suppression', data: { clientId: ana?.clientId, enabled: true } });
        ctx.ownerWs.send({ type: 'set-noise-suppression', data: { clientId: ana?.clientId, enabled: true } });
        await sleep(1000);
        const asked = (await ctx.pubA.call('pushedMessages')).filter(m => m.action === 'noise-suppression');
        rec.expect('noiseSuppression.relayed', asked.map(m => m.data), [{ enabled: true }]);
        const reportFrom = ctx.ownerWs.messages.length;
        await ctx.pubA.call('send', JSON.stringify({ action: 'noise-suppression-state', data: { enabled: true } }));
        const reported = await ctx.ownerWs.waitFor(m => m.type === 'live-publishers', { from: reportFrom });
        rec.expect('noiseSuppression.reported', reported?.publishers?.find(p => p.clientId === ana?.clientId)?.noiseSuppression ?? null, true);
      }

      const removeLive = await ctx.owner.put(api(ctx, '/languages'), { languages: ['English'] });
      rec.expect('removeLiveLanguage.status', removeLive.status, 409);

      // iPhones listen with Safari's engine.
      const safari = await lab.actor(base, '', { engine: 'webkit' });
      rec.expect('listenEnglishWebKit.reply', await safari.call('listen', id('English')).catch(errorText), 'consumer-created');
      rec.expect('listenerEnglishWebKit.audio', summary(await waitForLiveAudio(safari), a.producerId), live);
      await safari.close();
    }
  },

  {
    name: 'chat',
    async run(ctx, rec) {
      const { ownerWs, teamWs } = ctx;
      const chat = ctx.adapter.chat;
      const ownerFrom = ownerWs.messages.length;
      const teamFrom = teamWs.messages.length;
      teamWs.send(chat.send('hello from Ana', 'everyone', 'Ana'));
      const atOwner = await ownerWs.waitFor(m => m.type === chat.messageType && m.data?.text === 'hello from Ana', { from: ownerFrom });
      const atTeam = await teamWs.waitFor(m => m.type === chat.messageType && m.data?.text === 'hello from Ana', { from: teamFrom });
      rec.expect('everyone.reachesOwner', Boolean(atOwner), true);
      rec.expect('everyone.reachesSender', Boolean(atTeam), true);
      rec.obs('message.type', atOwner?.type ?? null);
      rec.obs('message.shape', shape(atOwner?.data));
      rec.expect('message.sender', atOwner ? { senderName: atOwner.data.senderName, scope: atOwner.data.scope } : null, { senderName: 'Ana', scope: 'everyone' });

      ownerWs.send(chat.send('owners only', 'owner'));
      rec.expect('ownerScope.reachesOwner', Boolean(await ownerWs.waitFor(m => m.type === chat.messageType && m.data?.text === 'owners only', { from: ownerFrom })), true);
      rec.expect('ownerScope.hiddenFromTeam', !(await teamWs.waitFor(m => m.type === chat.messageType && m.data?.text === 'owners only', { from: teamFrom, timeoutMs: 1500 })), true);

      const tFrom = teamWs.messages.length;
      teamWs.send(chat.historyRequest());
      const history = await teamWs.waitFor(m => m.type === chat.historyType, { from: tFrom });
      rec.obs('history.type', history?.type ?? null);
      rec.expect('history.teamSees', (history?.data?.messages || []).map(m => m.text), ['hello from Ana']);
      const oFrom = ownerWs.messages.length;
      ownerWs.send(chat.historyRequest());
      const ownerHistory = await ownerWs.waitFor(m => m.type === chat.historyType, { from: oFrom });
      rec.expect('history.ownerSees', (ownerHistory?.data?.messages || []).map(m => m.text), ['hello from Ana', 'owners only']);
    }
  },

  {
    name: 'recording',
    async run(ctx, rec) {
      const { owner, team, ownerWs } = ctx;
      rec.expect('teamStart.status', (await team.post(api(ctx, '/recordings/start'), { event_name: 'X', enable_transcription: true })).status, 401);
      const wsFrom = ownerWs.messages.length;
      const started = Date.now();
      const start = await owner.post(api(ctx, '/recordings/start'), { event_name: 'Test service', enable_transcription: true });
      ctx.metrics.recordingStartMs = Date.now() - started;
      rec.expect('start.status', start.status, 200);
      rec.obs('start.keys', sortedKeys(start.body));
      rec.expect('start.transcriptionActive', start.body?.transcriptionActive, true);
      rec.expect('start.trackCount', start.body?.trackCount, 2);
      rec.expect('startAgain.status', (await owner.post(api(ctx, '/recordings/start'), { enable_transcription: false })).status, 409);

      const status = (await team.get(api(ctx, '/recordings/status'))).body;
      rec.expect('status.summary', { isRecording: status?.isRecording, transcriptionActive: status?.transcriptionActive, eventName: status?.eventName }, { isRecording: true, transcriptionActive: true, eventName: 'Test service' });
      rec.obs('status.keys', sortedKeys(status));
      ctx.state.recording1 = status;
      const pushed = await statusFromSocket(ctx, ownerWs, s => s.isRecording === true, wsFrom);
      rec.expect('ws.recordingStatusPushed', Boolean(pushed), true);

      // Live transcription: text appears for both channels.
      const text = await waitUntil(async () => {
        const t = await transcriptText(ctx, owner);
        return t.withText.length === 2 ? t : null;
      }, { timeoutMs: timeouts(ctx.asrMode).transcriptMs, intervalMs: 2000 });
      ctx.metrics.firstTranscriptMs = text ? Date.now() - started : null;
      const current = await transcriptText(ctx, team);
      rec.expect('transcript.channelsWithText', current.withText, ['English', 'Malay']);
      rec.obs('transcript.currentShape', shape(current.res.body));
      if (ctx.asrMode === 'stub') rec.expect('transcript.stubText', current.docs.every(d => /stub transcript segment \d+/.test(d.text)), true);
      ctx.metrics.transcriptSample = current.docs.map(d => `${d.channelName}: ${(d.text || '').slice(0, 80)}`);

      // Yjs transcript socket for a signed-in user; refused when anonymous.
      const sessionId = status?.transcriptionSessionId;
      const tws = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.transcriptWsPath('English', sessionId)), { cookie: owner.cookie });
      rec.expect('transcriptWs.firstFrame', messageTypes([await tws.waitFor(() => true)].filter(Boolean)), ['binary']);
      tws.close();
      const anonTws = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.transcriptWsPath('English', sessionId)));
      const anonFrame = await anonTws.waitFor(() => true, { timeoutMs: 3000 });
      rec.expect('transcriptWs.anonymous', anonFrame ? (anonFrame.type || 'binary') : null, 'error');
      anonTws.close();

      // Files on disk and DB rows while recording.
      const recRow = query(ctx, 'SELECT * FROM recordings ORDER BY id DESC LIMIT 1')[0];
      ctx.state.folder1 = recRow.folder_name;
      const files = summariseFiles(folderFiles(ctx, recRow.folder_name));
      rec.expect('files.whileRecording', {
        englishSegments: (files['English/Ana_<ts>_<seq>.ogg'] || 0) > 0,
        malaySegments: (files['Malay/Siti_<ts>_<seq>.ogg'] || 0) > 0
      }, { englishSegments: true, malaySegments: true });
      rec.obs('files.whileRecording.kinds', Object.keys(files).sort());
      rec.expect('db.recordings', query(ctx, 'SELECT status FROM recordings').map(r => r.status), ['recording']);
      rec.expect('db.tracks', query(ctx, 'SELECT channel_name, producer_name, status FROM recording_tracks ORDER BY channel_name').map(r => `${r.channel_name}/${r.producer_name}/${r.status}`), ['English/Ana/recording', 'Malay/Siti/recording']);
      rec.expect('db.sessions', query(ctx, 'SELECT status, event_name FROM transcription_sessions_v2').map(r => `${r.status}/${r.event_name}`), ['active/Test service']);
      rec.expect('db.streams', query(ctx, 'SELECT channel_name, status FROM transcription_streams_v2 ORDER BY channel_name').map(r => `${r.channel_name}/${r.status}`), ['English/active', 'Malay/active']);
      rec.expect('db.segmentsPerChannel', query(ctx, 'SELECT DISTINCT channel_name FROM transcript_segments_v2 ORDER BY channel_name').map(r => r.channel_name), ['English', 'Malay']);
      rec.expect('db.docs', query(ctx, "SELECT channel_name FROM transcript_docs_v2 WHERE text_content != '' ORDER BY channel_name").map(r => r.channel_name), ['English', 'Malay']);
      rec.obs('db.segmentColumns', sortedKeys(query(ctx, 'SELECT * FROM transcript_segments_v2 LIMIT 1')[0]));
    }
  },

  {
    name: 'rename',
    async run(ctx, rec) {
      const { owner, team, ownerWs } = ctx;
      const status = (await owner.get(api(ctx, '/recordings/status'))).body;
      rec.expect('teamRename.status', (await ctx.adapter.rename(team, status, 'Team name')).status, 401);
      rec.expect('empty.status', (await ctx.adapter.renameEmpty(owner, status)).status, 400);
      const wsFrom = ownerWs.messages.length;
      const res = await ctx.adapter.rename(owner, status, 'Renamed service');
      rec.expect('rename.status', res.status, 200);
      rec.obs('rename.keys', sortedKeys(res.body));
      rec.expect('status.eventName', (await team.get(api(ctx, '/recordings/status'))).body?.eventName, 'Renamed service');
      rec.expect('ws.pushedNewName', Boolean(await statusFromSocket(ctx, ownerWs, s => s.eventName === 'Renamed service', wsFrom)), true);
      rec.expect('db.eventName', withDb(ctx, db => ctx.adapter.dbEventName(db, status.recordingId)), 'Renamed service');
      rec.expect('db.sessionEventName', query(ctx, 'SELECT event_name FROM transcription_sessions_v2 WHERE id = ?', status.transcriptionSessionId)[0]?.event_name, 'Renamed service');
      rec.expect('transcript.eventName', (await owner.get(api(ctx, '/transcriptions/current'))).body?.eventName, 'Renamed service');
    }
  },

  {
    name: 'stop',
    async run(ctx, rec) {
      const { owner, team, ownerWs } = ctx;
      rec.expect('teamStop.status', (await team.post(api(ctx, '/recordings/stop'))).status, 401);
      const wsFrom = ownerWs.messages.length;
      const res = await owner.post(api(ctx, '/recordings/stop'));
      rec.expect('stop.status', res.status, 200);
      rec.obs('stop.keys', sortedKeys(res.body));
      rec.expect('status.isRecording', (await owner.get(api(ctx, '/recordings/status'))).body?.isRecording, false);
      rec.expect('ws.pushedStopped', Boolean(await statusFromSocket(ctx, ownerWs, s => s.isRecording === false, wsFrom)), true);
      rec.expect('stopAgain.status', (await owner.post(api(ctx, '/recordings/stop'))).status, 404);

      // Segments are merged into one .ogg per track and removed.
      const folder = ctx.state.folder1;
      const files = await waitUntil(() => {
        const summary = summariseFiles(folderFiles(ctx, folder));
        return Object.keys(summary).some(k => k.endsWith('_<seq>.ogg')) ? null : summary;
      }, { timeoutMs: 30000 }) || summariseFiles(folderFiles(ctx, folder));
      rec.expect('files.afterStop', files, { 'English/Ana_<ts>.ogg': 1, 'Malay/Siti_<ts>.ogg': 1, 'metadata.json': 1 });
      rec.expect('files.mergedNonEmpty', folderFiles(ctx, folder).filter(f => f.path.endsWith('.ogg')).every(f => f.size > 1000), true);

      rec.expect('db.recordings', query(ctx, 'SELECT status, stopped_at IS NOT NULL AS stopped FROM recordings').map(r => `${r.status}/${r.stopped}`), ['stopped/1']);
      rec.expect('db.tracks', query(ctx, 'SELECT status FROM recording_tracks').map(r => r.status), ['stopped', 'stopped']);
      rec.expect('db.sessions', query(ctx, 'SELECT status FROM transcription_sessions_v2').map(r => r.status), ['stopped']);
      rec.expect('db.streams', query(ctx, 'SELECT status FROM transcription_streams_v2').map(r => r.status), ['stopped', 'stopped']);

      const list = await team.get(api(ctx, '/recordings'));
      rec.expect('list', (list.body?.recordings || []).map(r => `${r.eventName}/${r.status}`), ['Renamed service/stopped']);
      rec.obs('list.itemKeys', sortedKeys(list.body?.recordings?.[0]));
      const sessions = await team.get(api(ctx, '/transcriptions/sessions'));
      rec.expect('sessions', (sessions.body?.sessions || []).map(s => `${s.eventName}/${s.status}`), ['Renamed service/stopped']);
      rec.obs('sessions.itemKeys', sortedKeys(sessions.body?.sessions?.[0]));
      const sessionId = sessions.body?.sessions?.[0]?.id;
      const docs = await team.get(api(ctx, `/transcriptions/sessions/${sessionId}`));
      rec.expect('sessionDocs.channelsWithText', (docs.body?.docs || []).filter(d => (d.text || '').trim()).map(d => d.channelName).sort(), ['English', 'Malay']);
      rec.expect('currentAfterStop.status', (await owner.get(api(ctx, '/transcriptions/current'))).status, 404);

      // Stopping or restarting transcription is owner-only.
      rec.expect('teamStopTranscription.status', (await team.post(api(ctx, `/transcriptions/sessions/${sessionId}/stop`))).status, 401);
      rec.expect('teamRestartChannel.status', (await team.post(api(ctx, '/transcriptions/channels/English/restart'))).status, 401);
      rec.expect('ownerRestartIdleChannel.status', (await owner.post(api(ctx, '/transcriptions/channels/English/restart'))).status, 404);
    }
  },

  {
    // SIGTERM mid-recording, then start again on the same DB and recording dir. How far the old
    // process finalised its tracks before exiting is a race (see the known issues), so the checks
    // here are the ones that hold either way.
    name: 'restart-recovery',
    async run(ctx, rec) {
      let { owner } = ctx;
      const start = await owner.post(api(ctx, '/recordings/start'), { event_name: 'Restart test', enable_transcription: true });
      rec.expect('start.status', start.status, 200);
      const recRow = query(ctx, 'SELECT * FROM recordings ORDER BY id DESC LIMIT 1')[0];
      const segmentsBefore = await waitUntil(() => {
        const s = summariseFiles(folderFiles(ctx, recRow.folder_name));
        return (s['English/Ana_<ts>_<seq>.ogg'] || 0) >= 1 && (s['Malay/Siti_<ts>_<seq>.ogg'] || 0) >= 1 ? s : null;
      }, { timeoutMs: 20000 });
      rec.expect('segmentsBeforeSigterm', Boolean(segmentsBefore), true);
      await sleep(6000);
      const tracksBefore = query(ctx, 'SELECT id, file_path FROM recording_tracks WHERE recording_id = ?', recRow.id);

      for (const socket of [ctx.ownerWs, ctx.teamWs]) socket?.close();
      const t0 = Date.now();
      await ctx.server.stop({ timeoutMs: 30000 });
      ctx.metrics.sigtermShutdownMs = Date.now() - t0;
      rec.expect('sigterm.exitCode', ctx.server.exits.at(-1)?.code ?? null, 0);
      rec.expect('sigterm.exitedWithin10s', ctx.metrics.sigtermShutdownMs < 10000, true);
      rec.knownIssue('sigterm.ffmpegOutlivesServer', ctx.server.ffmpegProcesses().length > 0, false,
        'ffmpeg recorders survive the server\'s SIGTERM and keep their RTP ports (TrackRecorder.stop() sends SIGINT, then skips its SIGKILL fallback because ChildProcess.killed is already true)');
      ctx.server.killFfmpeg();
      const segmentsAtSigterm = query(ctx, 'SELECT COUNT(*) AS n FROM transcript_segments_v2')[0].n;
      rec.expect('db.afterSigterm.recordingStatus', query(ctx, 'SELECT status FROM recordings WHERE id = ?', recRow.id)[0]?.status, 'recording');
      rec.expect('db.afterSigterm.sessionStatus', query(ctx, 'SELECT status FROM transcription_sessions_v2 WHERE recording_id = ?', recRow.id).map(r => r.status), ['active']);
      rec.expect('files.afterSigterm.locksKept', ['session.lock.json', 'transcription.lock.json'].filter(f => fs.existsSync(path.join(ctx.server.recordingDir, recRow.folder_name, f))), ['session.lock.json', 'transcription.lock.json']);
      rec.knownIssue('sigterm.tracksFinalised', query(ctx, 'SELECT status FROM recording_tracks WHERE recording_id = ?', recRow.id).every(r => r.status !== 'recording'), true,
        'graceful shutdown sometimes exits before the publishers\' close handlers stop their tracks (race in server.js gracefulShutdown)');

      await ctx.server.start();
      rec.expect('restart.log.recovered', /Recording session recovered/.test(ctx.server.log()), true);
      owner = ctx.owner = (await login(ctx, 'owner', 'ownerpass')).client;
      ctx.team = (await login(ctx, 'team', '123456')).client;
      const status = (await owner.get(api(ctx, '/recordings/status'))).body;
      rec.expect('status.afterRestart', { isRecording: status?.isRecording, recovered: status?.recovered, transcriptionActive: status?.transcriptionActive, eventName: status?.eventName },
        { isRecording: true, recovered: true, transcriptionActive: true, eventName: 'Restart test' });
      rec.expect('transcriptionSessionReused', status?.transcriptionSessionId === start.body?.transcriptionSessionId, true);
      ctx.ownerWs = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.studioWsPath), { cookie: owner.cookie });
      ctx.teamWs = await RecordedSocket.open(wsUrl(ctx, ctx.adapter.studioWsPath), { cookie: ctx.team.cookie });

      // Publishers and a listener come back; the recovered recording picks the new producers up.
      for (const actor of [ctx.pubA, ctx.pubB, ctx.listenEn, ctx.listenMs]) await actor?.close();
      const id = ctx.adapter.channelId;
      ctx.pubA = await ctx.lab.actor(ctx.server.base, ctx.team.cookie);
      await ctx.pubA.call('publish', id('English'), ctx.state.ana);
      ctx.pubB = await ctx.lab.actor(ctx.server.base, owner.cookie);
      await ctx.pubB.call('publish', id('Malay'), ctx.state.siti);
      ctx.listenEn = await ctx.lab.actor(ctx.server.base, '');
      await ctx.listenEn.call('listen', id('English'));
      const en = await waitForLiveAudio(ctx.listenEn);
      rec.expect('listenerAfterRestart.live', en.length === 1 && en[0].readyState === 'live' && en[0].bytesReceived > 0, true);

      const maxBefore = Math.max(0, ...tracksBefore.map(t => t.id));
      const newTracks = await waitUntil(() => {
        const rows = query(ctx, 'SELECT id, channel_name, file_path, status FROM recording_tracks WHERE recording_id = ? AND id > ?', recRow.id, maxBefore);
        return rows.length >= 2 ? rows : null;
      }, { timeoutMs: 15000 }) || [];
      rec.expect('tracksRejoined', newTracks.map(r => `${r.channel_name}/${r.status}`).sort(), ['English/recording', 'Malay/recording']);
      const text = await waitUntil(() => {
        const segments = query(ctx, 'SELECT COUNT(*) AS n FROM transcript_segments_v2')[0].n;
        return segments > segmentsAtSigterm ? segments : null;
      }, { timeoutMs: timeouts(ctx.asrMode).transcriptMs, intervalMs: 2000 });
      rec.expect('transcriptionAfterRestart', Boolean(text), true);

      const stop = await owner.post(api(ctx, '/recordings/stop'));
      rec.expect('stop.status', stop.status, 200);
      rec.expect('db.recordingStatus', query(ctx, 'SELECT status FROM recordings WHERE id = ?', recRow.id)[0]?.status, 'stopped');
      rec.expect('db.trackStatuses', [...new Set(query(ctx, 'SELECT status FROM recording_tracks WHERE recording_id = ?', recRow.id).map(r => r.status))], ['stopped']);
      rec.expect('db.sessionStatuses', query(ctx, 'SELECT status FROM transcription_sessions_v2 WHERE recording_id = ?', recRow.id).map(r => r.status), ['stopped']);
      rec.expect('files.locksRemoved', ['session.lock.json', 'transcription.lock.json'].filter(f => fs.existsSync(path.join(ctx.server.recordingDir, recRow.folder_name, f))), []);
      const mergedFile = track => {
        try { return fs.statSync(path.join(ctx.server.recordingDir, recRow.folder_name, track.file_path)).size > 1000; } catch { return false; }
      };
      const afterRestartMerged = await waitUntil(() => newTracks.every(mergedFile), { timeoutMs: 30000 });
      rec.expect('files.tracksAfterRestartMerged', Boolean(afterRestartMerged), true);
      // Audio from before the SIGTERM is either merged or still on disk as segments, never deleted.
      const kept = tracksBefore.map(track => mergedFile(track) || folderFiles(ctx, recRow.folder_name)
        .some(f => f.size > 0 && f.path.startsWith(track.file_path.replace(/\.ogg$/, '_'))));
      rec.expect('files.audioBeforeSigtermKept', kept, [true, true]);
      rec.knownIssue('files.tracksBeforeSigtermMerged', tracksBefore.every(mergedFile) && !Object.keys(summariseFiles(folderFiles(ctx, recRow.folder_name))).some(k => k.endsWith('_<seq>.ogg')), true,
        'audio recorded before the SIGTERM is not always merged: either the track was never stopped, or the segment ffmpeg was still writing when the merge ran');
    }
  },

  {
    name: 'sign-out-closes-sockets',
    async run(ctx, rec) {
      const { owner, teamWs } = ctx;
      const teamPublisher = ctx.pubA;
      rec.expect('changePin.status', (await owner.put(api(ctx, '/access'), { pin: '654321' })).status, 200);
      const closed = await teamWs.waitClosed(5000);
      rec.expect('pinChange.teamStudioSocketCloseCode', closed?.code ?? null, 1008);
      await sleep(500);
      const pubClosed = await teamPublisher.call('socketClosed');
      rec.expect('pinChange.teamPublisherSocketCloseCode', pubClosed?.code ?? null, 1008);
      rec.expect('pinChange.teamApi.status', (await ctx.team.get(api(ctx, '/languages'))).status, 401);
      rec.expect('oldPin.status', (await login(ctx, 'team', '123456')).res.status, 401);
      const relog = await login(ctx, 'team', '654321');
      rec.expect('newPin.status', relog.res.status, 200);
      ctx.team = relog.client;

      const ownerSocket = ctx.ownerWs;
      rec.expect('logout.status', (await owner.post('/api/auth/logout')).status, 200);
      const ownerClosed = await ownerSocket.waitClosed(5000);
      rec.expect('logout.ownerStudioSocketCloseCode', ownerClosed?.code ?? null, 1008);
      rec.expect('logout.ownerApi.status', (await owner.get(api(ctx, '/languages'))).status, 401);
      ctx.owner = (await login(ctx, 'owner', 'ownerpass')).client;
    }
  },

  {
    name: 'remove-language-with-idle-publisher',
    async run(ctx, rec) {
      const { owner } = ctx;
      // Broadcast on Malay and stop: the language is idle but still has its publisher.
      await ctx.pubB?.close();
      ctx.pubB = await ctx.lab.actor(ctx.server.base, owner.cookie);
      await ctx.pubB.call('publish', ctx.adapter.channelId('Malay'), ctx.state.siti);
      rec.expect('stopMalay.reply', await ctx.pubB.call('stopPublishing', ctx.adapter.channelId('Malay')).catch(errorText), 'broadcasting-stopped');
      await sleep(500);
      const res = await owner.put(api(ctx, '/languages'), { languages: ['English'] });
      rec.expect('removeMalay.status', res.status, 200);
      rec.expect('publishersAfter', ((await owner.get(api(ctx, '/publishers'))).body?.publishers || []).map(p => p.name).sort(), ['Ana']);
      rec.expect('languagesAfter', (await owner.get(api(ctx, '/languages'))).body, { languages: ['English'] });
    }
  },

  {
    // Last: on the old build a malformed frame can take the server down.
    name: 'malformed-ws-frame',
    async run(ctx, rec) {
      const alive = async () => {
        try { return (await fetch(`${ctx.server.base}/api/config`)).ok && ctx.server.alive(); } catch { return false; }
      };
      const frames = { notJson: 'not json{', nullData: { action: 'create-listener-transport', data: null }, noData: { action: 'stop-broadcasting' }, numberData: { action: 'consume-audio', data: 5 } };
      for (const [name, frame] of Object.entries(frames)) {
        if (!(await alive())) { rec.obs(`${name}.reply`, 'server down'); continue; }
        const raw = await RecordedSocket.open(wsUrl(ctx, '/ws'));
        raw.send(frame);
        await sleep(700);
        // Garbage is ignored; a well-formed frame with bad data gets an error reply.
        rec.expect(`${name}.reply`, messageTypes(raw.messages), name === 'notJson' ? [] : ['error']);
        raw.close();
      }
      await sleep(300);
      rec.expect('serverAlive', await alive(), true);
    }
  }
];

// ---------------------------------------------------------------------------------------------

/** One build's story: start the server, run scenarios in order, then clean up. */
export class Story {
  constructor({ build, adapter, profile, asrMode }) {
    this.rec = new Recorder(build);
    this.ctx = { build, adapter, asrMode, state: {}, metrics: {}, server: new SoundcastServer(profile) };
    this.profile = profile;
    this.errors = [];
    this.broken = null;
    this.timings = {};
  }

  start() { return this.ctx.server.start(); }

  /** Run one scenario. After a scenario throws, later ones are skipped (they share its state). */
  async run(scenario) {
    const { rec, ctx } = this;
    if (this.broken) return { skipped: `after ${this.broken}` };
    rec.scenario = scenario.name;
    const before = rec.failures.length;
    const knownBefore = rec.known.length;
    const t0 = Date.now();
    const inputErrorsBefore = ctx.server.ffmpegInputErrors();
    let error = null;
    try {
      await scenario.run(ctx, rec);
      const inputErrors = ctx.server.ffmpegInputErrors() - inputErrorsBefore;
      if (inputErrors > 0) {
        rec.failures.push({ key: `${scenario.name}.environment`, value: `${inputErrors} recorder ffmpeg(s) could not open RTP input`, expected: `free UDP ports in RECORDING_RTP_PORT range ${ctx.server.rtp.join('-')} (another process bound one; see ${ctx.server.logPath})` });
      }
    } catch (e) {
      error = { scenario: scenario.name, error: e.stack || String(e) };
      this.errors.push(error);
      rec.obs('error', String(e.message || e).split('\n')[0]);
      this.broken = scenario.name;
    } finally {
      this.timings[scenario.name] = Date.now() - t0;
    }
    return { failures: rec.failures.slice(before), known: rec.known.slice(knownBefore), error };
  }

  async finish() {
    const { ctx } = this;
    for (const socket of [ctx.ownerWs, ctx.teamWs]) socket?.close();
    await ctx.lab?.close();
    await ctx.server.stop({ timeoutMs: 20000 });
    ctx.server.killFfmpeg();
  }

  result() {
    const { rec, ctx } = this;
    return { build: ctx.build, asrMode: ctx.asrMode, observations: rec.observations, failures: rec.failures, known: rec.known, errors: this.errors, metrics: { ...ctx.metrics, timings: this.timings }, workDir: this.profile.workDir, serverLog: ctx.server.logPath };
  }
}

/** Run every scenario against one build. */
export async function runStory({ build, adapter, profile, asrMode, onScenario = async (_name, fn) => fn() }) {
  const story = new Story({ build, adapter, profile, asrMode });
  try {
    await story.start();
    for (const scenario of scenarios) await onScenario(scenario.name, () => story.run(scenario));
  } finally {
    await story.finish();
  }
  return story.result();
}

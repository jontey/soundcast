import { randomBytes, timingSafeEqual } from 'crypto';
import { verifyTeamPin } from './db/models/settings.js';

// Two roles: 'admin' (owner, signs in with ADMIN_PASSWORD) and 'team'
// (co-hosts and publishers, sign in with the team PIN).
const sessions = new Map();
const attempts = new Map();
const SESSION_MS = 12 * 60 * 60 * 1000;
const WINDOW_MS = 5 * 60 * 1000;

function equalSecret(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieValue(request) {
  const cookie = request.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)soundcast_session=([a-f0-9]{64})(?:;|$)/);
  return match?.[1];
}

// Ending a session also closes every WebSocket opened with it, so a signed-out
// team member stops receiving chat, loses their broadcast and transcript edits.
function endSession(key) {
  const session = sessions.get(key);
  if (!session) return;
  sessions.delete(key);
  session.ended = true;
  for (const socket of session.sockets) {
    try { socket.close(1008, 'Signed out'); } catch { }
  }
  session.sockets.clear();
}

export function currentSession(request) {
  const key = cookieValue(request);
  const session = key && sessions.get(key);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    endSession(key);
    return null;
  }
  return session;
}

/** False once the session was signed out, revoked or expired. */
export function isSessionActive(session) {
  if (!session || session.ended) return false;
  if (session.expiresAt < Date.now()) {
    endSession(session.key);
    return false;
  }
  return true;
}

/** Close this socket when its session ends. */
export function bindSocketToSession(session, socket) {
  if (!isSessionActive(session)) {
    try { socket.close(1008, 'Sign in required'); } catch { }
    return false;
  }
  session.sockets.add(socket);
  socket.on('close', () => session.sockets.delete(socket));
  return true;
}

function setSession(request, reply, identity) {
  const key = randomBytes(32).toString('hex');
  sessions.set(key, { ...identity, key, id: randomBytes(8).toString('hex'), expiresAt: Date.now() + SESSION_MS, sockets: new Set(), ended: false });
  const secure = request.protocol === 'https' ? '; Secure' : '';
  reply.header('Set-Cookie', `soundcast_session=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure}`);
}

function rateLimited(request) {
  const ip = request.ip || 'unknown';
  const now = Date.now();
  const state = attempts.get(ip);
  return Boolean(state && now - state.startedAt <= WINDOW_MS && state.count >= 8);
}

function recordFailure(request) {
  const ip = request.ip || 'unknown';
  const now = Date.now();
  const state = attempts.get(ip);
  if (!state || now - state.startedAt > WINDOW_MS) attempts.set(ip, { count: 1, startedAt: now });
  else state.count++;
}

/** Sign out every team session, e.g. after the PIN changes. */
export function revokeTeamSessions() {
  for (const [key, session] of sessions) {
    if (session.role === 'team') endSession(key);
  }
}

export function registerAuthRoutes(fastify) {
  fastify.post('/api/auth/login', async (request, reply) => {
    if (rateLimited(request)) return reply.code(429).send({ message: 'Too many attempts. Try again in five minutes.' });
    const { role, password, pin } = request.body || {};
    if (role === 'admin') {
      const configured = process.env.ADMIN_PASSWORD;
      if (!configured || !equalSecret(password || '', configured)) {
        recordFailure(request);
        return reply.code(401).send({ message: 'Incorrect password' });
      }
    } else if (role === 'team' && typeof pin === 'string') {
      if (!verifyTeamPin(pin)) {
        recordFailure(request);
        return reply.code(401).send({ message: 'Incorrect PIN' });
      }
    } else {
      return reply.code(400).send({ message: 'Choose owner or team sign in' });
    }
    attempts.delete(request.ip || 'unknown');
    setSession(request, reply, { role });
    return { role };
  });

  fastify.get('/api/auth/me', async (request, reply) => {
    const session = currentSession(request);
    if (!session) return reply.code(401).send({ message: 'Sign in required' });
    return { role: session.role };
  });

  fastify.post('/api/auth/logout', async (request, reply) => {
    const key = cookieValue(request);
    if (key) endSession(key);
    reply.header('Set-Cookie', 'soundcast_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return { ok: true };
  });
}

export async function requireAdmin(request, reply) {
  if (currentSession(request)?.role !== 'admin') return reply.code(401).send({ message: 'Owner sign in required' });
}

/** API guard: /api/config is public, everything else needs a session. */
export async function requireSession(request, reply) {
  if (request.url.split('?')[0] === '/api/config') return;
  if (!currentSession(request)) return reply.code(401).send({ message: 'Sign in required' });
}

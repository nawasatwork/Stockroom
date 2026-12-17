// "Where you're signed in": list your sessions, sign one out, sign out everything else.
import type { RevokeOtherSessionsResponse, Session, SessionsResponse } from '@stockroom/shared';
import { Router } from 'express';
import { notFoundError } from '../../lib/errors.ts';
import type { AccessTokens } from './access-token.ts';
import { authenticate, requireAuth } from './authenticate.ts';
import { demoReadOnlyError } from './demo-read-only.ts';
import { clearAuthCookies } from './cookies.ts';
import type { SessionDocument } from './session.model.ts';
import { listActiveSessions, revokeOtherSessions, revokeOwnSession } from './sessions.service.ts';

export function sessionsRouter(accessTokens: AccessTokens): Router {
  const router = Router();
  // Managing sessions is sensitive: a session that was just signed out elsewhere must
  // not be able to do it with its still-unexpired access token.
  const guard = authenticate(accessTokens, { requireActiveSession: true });

  router.get('/me/sessions', guard, async (req, res) => {
    const { userId, sessionId, demo = false } = requireAuth(req);
    // Every visitor shares the demo account: its sessions are the other visitors (ADR 0030).
    if (demo) {
      throw demoReadOnlyError('The demo has no Devices page: it would list the other visitors.');
    }
    const sessions = await listActiveSessions(userId);
    res.json({
      sessions: sessions.map((s) => toSessionDto(s, sessionId)),
    } satisfies SessionsResponse);
  });

  router.post('/me/sessions/revoke-others', guard, async (req, res) => {
    const { userId, sessionId } = requireAuth(req);
    const revoked = await revokeOtherSessions(userId, sessionId);
    res.json({ revoked } satisfies RevokeOtherSessionsResponse);
  });

  router.delete('/me/sessions/:id', guard, async (req, res) => {
    const { userId, sessionId } = requireAuth(req);
    // Express 5 types params as string | string[] (wildcards); :id is always one string.
    const target = typeof req.params.id === 'string' ? req.params.id : '';
    // Someone else's session, or one that doesn't exist: the same 404 either way.
    if (!(await revokeOwnSession(userId, target))) throw notFoundError('No such session.');
    // Signing out this very device: also remove its cookies.
    if (target === sessionId) clearAuthCookies(res);
    res.status(204).end();
  });

  return router;
}

function toSessionDto(session: SessionDocument, currentSessionId: string): Session {
  const id = session._id.toString();
  return {
    id,
    current: id === currentSessionId,
    createdAt: session.createdAt.toISOString(),
    lastUsedAt: session.lastUsedAt.toISOString(),
    userAgent: session.userAgent,
    ip: session.ip,
  };
}

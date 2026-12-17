// HTTP layer for live updates, under /orgs/:orgId/stream (ADR 0025). Mounted on the org
// router: an ordinary request, with the same cookies and the same membership check.
import { liveQuerySchema } from '@stockroom/shared';
import type { Router } from 'express';
import { Types } from 'mongoose';
import { requireAuth, unauthenticated } from '../auth/authenticate.ts';
import { isSessionActive } from '../auth/sessions.service.ts';
import { requireOrgAccess } from '../orgs/org-access.ts';
import { LiveStreamModel } from './live-stream.model.ts';
import { streamOrderEvents, type LiveUpdates } from './live-updates.ts';

/** `live` null: LIVE_UPDATES=off. The dashboard then asks every 30 seconds instead. */
export function liveRoutes(org: Router, live: LiveUpdates | null): void {
  org.get('/stream', async (req, res) => {
    const { orgId, userId } = requireOrgAccess(req);
    const { since } = liveQuerySchema.parse(req.query);
    // Off for demo visitors: a stream costs about 2 GB-hours an hour, and visitors could use
    // up the month for everyone (ADR 0030). They get the 30-second refresh.
    if (live === null || requireAuth(req).demo === true) {
      // 204 is how server-sent events say "don't connect again".
      res.status(204).end();
      return;
    }
    // Other reads trust the access token for its 10 minutes. This one stays open, so a
    // session that was signed out must not start it.
    if (!(await isSessionActive(requireAuth(req).sessionId))) {
      throw unauthenticated('This session has been signed out.');
    }
    await streamOrderEvents({ orgId, userId, since, res, log: req.log, live });
  });

  // The browser is leaving. The stream notices on its next read.
  org.delete('/stream/:streamId', async (req, res) => {
    const { userId } = requireOrgAccess(req);
    const { streamId } = req.params;
    if (typeof streamId === 'string' && Types.ObjectId.isValid(streamId)) {
      await LiveStreamModel.deleteOne({ _id: streamId, userId });
    }
    res.status(204).end();
  });
}

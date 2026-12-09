// Response bodies of GET /api/health and GET /api/ready. The API types its responses with
// these, and the web app validates what it receives against them.
import { z } from 'zod';

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
});

export const readyResponseSchema = z.object({
  status: z.literal('ready'),
  /** One entry per dependency check, e.g. { mongo: 'up', redis: 'up' }. */
  checks: z.record(z.string(), z.literal('up')),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type ReadyResponse = z.infer<typeof readyResponseSchema>;

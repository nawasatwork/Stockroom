// Response bodies of GET /api/health and GET /api/ready. The API types its responses with
// these, and the web app validates what it receives against them.
import { z } from 'zod';

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
});

/**
 * An optional feature: `on`, `off` (not configured) or `misconfigured` (settings present
 * but wrong). Optional features never make the API unready; they are reported so a broken
 * setting is visible from outside.
 */
export const featureStatusSchema = z.enum(['on', 'off', 'misconfigured']);
export type FeatureStatus = z.infer<typeof featureStatusSchema>;

export const readyResponseSchema = z.object({
  status: z.literal('ready'),
  /** One entry per dependency check, e.g. { mongo: 'up', redis: 'up' }. */
  checks: z.record(z.string(), z.literal('up')),
  /** Optional features, e.g. { images: 'on' }. */
  features: z.record(z.string(), featureStatusSchema).optional(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type ReadyResponse = z.infer<typeof readyResponseSchema>;

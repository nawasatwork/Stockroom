// API keys (M5, ADR 0027): how a shop's own programs sign in to the public API.
import { z } from 'zod';

/**
 * What a key may do. The writing scopes of ADR 0027 are added with the routes that need
 * them, so no key has a right before it means something.
 */
export const API_SCOPES = ['products:read', 'orders:read'] as const;
export const apiScopeSchema = z.enum(API_SCOPES);
export type ApiScope = z.infer<typeof apiScopeSchema>;

export const MAX_API_KEYS = 10;

/** Days until a new key stops working; null is never. */
export const API_KEY_EXPIRY_DAYS = [30, 90, 365, null] as const;
export const DEFAULT_API_KEY_EXPIRY_DAYS = 90;

/** Per shop, all its keys together (ADR 0028). */
export const API_REQUESTS_PER_MINUTE = 60;
export const API_REQUESTS_PER_DAY = 5000;

export const createApiKeyRequestSchema = z.object({
  /** What uses it: "Warehouse", "Accounting export". */
  name: z.string().trim().min(1, 'Enter a name').max(60),
  scopes: z
    .array(apiScopeSchema)
    .min(1, 'Choose at least one permission')
    .transform((scopes) => API_SCOPES.filter((scope) => scopes.includes(scope))),
  expiresInDays: z.literal(API_KEY_EXPIRY_DAYS).default(DEFAULT_API_KEY_EXPIRY_DAYS),
});
export type CreateApiKeyRequest = z.input<typeof createApiKeyRequestSchema>;

export const apiKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The key's first characters, to tell keys apart. */
  prefix: z.string(),
  scopes: z.array(apiScopeSchema),
  /** The member who made it; null if the account no longer exists. */
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
  /** To the hour; null if it was never used. */
  lastUsedAt: z.iso.datetime().nullable(),
});
export type ApiKey = z.infer<typeof apiKeySchema>;

/** Keys that aren't revoked, expired ones included. */
export const apiKeysResponseSchema = z.object({ keys: z.array(apiKeySchema) });
export type ApiKeysResponse = z.infer<typeof apiKeysResponseSchema>;

/** The only answer that ever carries the key itself. */
export const apiKeyWithSecretSchema = z.object({ apiKey: apiKeySchema, secret: z.string() });
export type ApiKeyWithSecret = z.infer<typeof apiKeyWithSecretSchema>;

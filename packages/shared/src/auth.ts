// Request and response shapes for sign-up, sign-in and the current user (M1).
// The API validates incoming bodies with these schemas; the dashboard validates responses.
import { z } from 'zod';
import { membershipSchema } from './orgs.ts';

/** Passwords: length is what makes them strong, so no composition rules (ADR 0011). */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * Emails are compared case-insensitively and stored lowercased, so "Ali@Shop.com" and
 * "ali@shop.com" are one account. 254 characters is the practical maximum (RFC 5321).
 */
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const newPasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${String(PASSWORD_MIN_LENGTH)} characters`)
  .max(PASSWORD_MAX_LENGTH, `Use at most ${String(PASSWORD_MAX_LENGTH)} characters`);

export const registerRequestSchema = z.object({
  email: emailSchema,
  password: newPasswordSchema,
  name: z.string().trim().min(1).max(100),
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

/**
 * The same response whether or not the email was already registered, so sign-up cannot be
 * used to find out who has an account (no user enumeration).
 */
export const registerResponseSchema = z.object({ status: z.literal('check-email') });
export type RegisterResponse = z.infer<typeof registerResponseSchema>;

/**
 * A token from an emailed link (ADR 0014). Only the length is checked here: a wrong token
 * is simply not found, and gets the same TOKEN_INVALID answer as an expired one.
 */
export const emailLinkTokenSchema = z.string().min(1).max(200);

export const verifyEmailRequestSchema = z.object({ token: emailLinkTokenSchema });
export type VerifyEmailRequest = z.infer<typeof verifyEmailRequestSchema>;

export const forgotPasswordRequestSchema = z.object({ email: emailSchema });
export type ForgotPasswordRequest = z.infer<typeof forgotPasswordRequestSchema>;

export const resetPasswordRequestSchema = z.object({
  token: emailLinkTokenSchema,
  password: newPasswordSchema,
});
export type ResetPasswordRequest = z.infer<typeof resetPasswordRequestSchema>;

/**
 * The answer to anything that may send an email: sign-up, forgot password, resend
 * verification. Always the same, so it reveals nothing about which accounts exist.
 */
export const checkEmailResponseSchema = z.object({ status: z.literal('check-email') });
export type CheckEmailResponse = z.infer<typeof checkEmailResponseSchema>;

/** Sign-in does not re-check the password policy: older passwords may predate it. */
export const loginRequestSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  emailVerified: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type User = z.infer<typeof userSchema>;

export const loginResponseSchema = z.object({ user: userSchema });
export type LoginResponse = z.infer<typeof loginResponseSchema>;

/** The signed-in user and every organisation they belong to. */
export const meResponseSchema = z.object({
  user: userSchema,
  memberships: z.array(membershipSchema),
  /** A visitor looking around the demo (ADR 0030): everything is read-only. */
  demo: z.boolean(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

/** One signed-in device, as shown in the session list. */
export const sessionSchema = z.object({
  id: z.string(),
  /** True for the session making this request ("this device"). */
  current: z.boolean(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime(),
  userAgent: z.string(),
  ip: z.string(),
});
export type Session = z.infer<typeof sessionSchema>;

export const sessionsResponseSchema = z.object({ sessions: z.array(sessionSchema) });
export type SessionsResponse = z.infer<typeof sessionsResponseSchema>;

export const revokeOtherSessionsResponseSchema = z.object({ revoked: z.int().min(0) });
export type RevokeOtherSessionsResponse = z.infer<typeof revokeOtherSessionsResponseSchema>;

// Email verification, password reset and the emails around them (ADR 0014), against a
// real MongoDB replica set, with a memory mailer in place of Mailpit/Resend.
import { problemDetailsSchema } from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { EMAILS_PER_RECIPIENT_PER_HOUR } from '../src/modules/mail/email-jobs.ts';
import { EmailTokenModel } from '../src/modules/auth/email-token.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { JobModel } from '../src/modules/jobs/job.model.ts';
import { MailError } from '../src/modules/mail/mailer.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { TEST_APP_ORIGIN, testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { cookieHeader, cookieValue, setCookies } from './helpers/cookies.ts';
import { inlineJobs } from './helpers/inline-jobs.ts';
import { createMemoryMailer, tokenFrom } from './helpers/memory-mailer.ts';
import { createMemoryRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

const mailer = createMemoryMailer();
const rateLimitStore = createMemoryRateLimitStore();
const log = captureLogger();
const app = createApp({
  ...testAppConfig,
  jobQueue: inlineJobs({ mailer, rateLimitStore, logger: log.logger }),
  rateLimitStore,
  logger: log.logger,
  readinessChecks: [],
});

const alice = { email: 'alice@shop.example', password: 'a long enough password', name: 'Alice' };
const newPassword = 'a brand new password';

const post = (path: string) => request(app).post(path).set('Sec-Fetch-Site', 'same-origin');

/** Sends a request, then waits for the work it started after the response. */
async function settled(req: request.Test): Promise<request.Response> {
  const res = await req;
  await settleBackgroundTasks();
  return res;
}

function cookiesFrom(res: request.Response): string {
  return cookieHeader({
    '__Host-access': cookieValue(res, '__Host-access'),
    '__Secure-refresh': cookieValue(res, '__Secure-refresh'),
  });
}

async function signUp(): Promise<void> {
  await settled(post('/api/auth/register').send(alice).expect(202));
}

async function signIn(password = alice.password): Promise<request.Response> {
  return post('/api/auth/login').send({ email: alice.email, password });
}

async function auditActions(): Promise<string[]> {
  const events = await AuditEventModel.find().sort({ at: 1 }).lean();
  return events.map((e) => e.action);
}

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_email_test'), captureLogger().logger);
  await Promise.all([
    UserModel.syncIndexes(),
    SessionModel.syncIndexes(),
    EmailTokenModel.syncIndexes(),
    JobModel.syncIndexes(),
  ]);
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([
    UserModel.deleteMany({}),
    SessionModel.deleteMany({}),
    EmailTokenModel.deleteMany({}),
    AuditEventModel.deleteMany({}),
    JobModel.deleteMany({}),
  ]);
  mailer.clear();
  rateLimitStore.clear();
  log.lines.length = 0;
});

describe('sign-up emails', () => {
  it('sends a verification link to the dashboard, with the token in the fragment', async () => {
    await signUp();
    const [mail] = mailer.to(alice.email);
    expect(mail?.subject).toBe('Verify your email for Stockroom');
    expect(mail?.text).toMatch(
      new RegExp(`${TEST_APP_ORIGIN}/verify-email#token=[A-Za-z0-9_-]{43}`),
    );
    expect(mail?.html).toContain('Hi Alice,');
    expect(await auditActions()).toEqual(['user.registered']);
  });

  it('stores only a hash of the token', async () => {
    await signUp();
    const token = tokenFrom(mailer.sent[0]);
    const stored = await EmailTokenModel.find().lean();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it('tells the owner of a taken email instead, and creates nothing', async () => {
    await signUp();
    mailer.clear();
    const again = await settled(post('/api/auth/register').send({ ...alice, name: 'Mallory' }));

    expect(again.status).toBe(202);
    expect(again.body).toEqual({ status: 'check-email' });
    const mails = mailer.to(alice.email);
    expect(mails.map((m) => m.subject)).toEqual(['Someone tried to sign up with your email']);
    // Addressed to the real owner by their own name; the attempt's details aren't used.
    expect(mails[0]?.text).toContain('Hi Alice,');
    expect(mails[0]?.text).not.toContain('Mallory');
    expect(await EmailTokenModel.countDocuments()).toBe(1);
  });

  it('answers the same when the email provider is down, and the email is tried again later', async () => {
    const failing = createApp({
      ...testAppConfig,
      jobQueue: inlineJobs({
        mailer: { send: () => Promise.reject(new MailError('Mail provider unreachable')) },
        logger: log.logger,
      }),
      logger: log.logger,
      readinessChecks: [],
    });
    const res = await request(failing)
      .post('/api/auth/register')
      .set('Sec-Fetch-Site', 'same-origin')
      .send(alice);
    await settleBackgroundTasks();

    expect(res.status).toBe(202);
    const job = await JobModel.findOne().lean();
    expect(job).toMatchObject({
      status: 'pending',
      attempt: 1,
      lastError: 'Mail provider unreachable',
    });
    expect(job?.runAt.getTime()).toBeGreaterThan(Date.now());
    const failure = log.lines.find((l) => l.msg === 'Job failed; it will be tried again');
    expect(failure).toMatchObject({ level: 40, job: { type: 'email.send' } });
  });
});

describe('POST /api/auth/verify-email', () => {
  it('verifies the email once', async () => {
    await signUp();
    const token = tokenFrom(mailer.sent[0]);

    await post('/api/auth/verify-email').send({ token }).expect(204);
    expect((await UserModel.findOne().lean())?.emailVerifiedAt).toBeInstanceOf(Date);
    expect((await signIn()).body).toMatchObject({ user: { emailVerified: true } });
    expect(await auditActions()).toContain('email.verified');

    const reused = await post('/api/auth/verify-email').send({ token });
    expect(reused.status).toBe(400);
    expect(problemDetailsSchema.parse(reused.body).code).toBe('TOKEN_INVALID');
  });

  it('lets an unverified user sign in (ADR 0014)', async () => {
    await signUp();
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ user: { emailVerified: false } });
  });

  it.each([
    ['an unknown token', () => 'x'.repeat(43)],
    ['an expired token', 'expired'],
    ['a reset token', 'reset'],
  ] as const)('rejects %s with TOKEN_INVALID', async (_case, kind) => {
    await signUp();
    let token = typeof kind === 'function' ? kind() : tokenFrom(mailer.sent[0]);
    if (kind === 'expired') {
      await EmailTokenModel.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    }
    if (kind === 'reset') {
      await settled(post('/api/auth/forgot-password').send({ email: alice.email }));
      token = tokenFrom(mailer.sent.at(-1));
    }
    const res = await post('/api/auth/verify-email').send({ token });
    expect(res.status).toBe(400);
    expect(problemDetailsSchema.parse(res.body)).toMatchObject({
      code: 'TOKEN_INVALID',
      title: 'Invalid or expired link',
    });
    expect((await UserModel.findOne().lean())?.emailVerifiedAt).toBeNull();
  });
});

describe('POST /api/auth/resend-verification', () => {
  it('sends a new link and retires the old one', async () => {
    await signUp();
    const oldToken = tokenFrom(mailer.sent[0]);
    const login = await signIn();

    const res = await settled(
      post('/api/auth/resend-verification').set('Cookie', cookiesFrom(login)),
    );
    expect(res.status).toBe(202);
    const newToken = tokenFrom(mailer.sent.at(-1));
    expect(newToken).not.toBe(oldToken);

    await post('/api/auth/verify-email').send({ token: oldToken }).expect(400);
    await post('/api/auth/verify-email').send({ token: newToken }).expect(204);
  });

  it('sends nothing once the email is verified', async () => {
    await signUp();
    await post('/api/auth/verify-email').send({ token: tokenFrom(mailer.sent[0]) });
    const login = await signIn();
    mailer.clear();
    await settled(post('/api/auth/resend-verification').set('Cookie', cookiesFrom(login)));
    expect(mailer.sent).toEqual([]);
  });

  it('requires a signed-in user', async () => {
    const res = await post('/api/auth/resend-verification');
    expect(res.status).toBe(401);
  });
});

describe('POST /api/auth/forgot-password', () => {
  it('gives the same answer for known and unknown emails, emailing only the real one', async () => {
    await signUp();
    mailer.clear();
    const known = await settled(post('/api/auth/forgot-password').send({ email: alice.email }));
    const unknown = await settled(
      post('/api/auth/forgot-password').send({ email: 'nobody@shop.example' }),
    );

    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(mailer.sent.map((m) => [m.to, m.subject])).toEqual([
      [alice.email, 'Reset your Stockroom password'],
    ]);
    expect(mailer.sent[0]?.text).toMatch(`${TEST_APP_ORIGIN}/reset-password#token=`);
    expect(await auditActions()).toContain('password.reset_requested');
  });

  it('caps account emails per recipient silently, and limits each IP with 429', async () => {
    await signUp(); // the verification email is the first of the hour
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await settled(post('/api/auth/forgot-password').send({ email: alice.email }));
      statuses.push(res.status);
    }
    // Per IP: 5 an hour, then 429. Per recipient: 5 emails an hour, then silence.
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
    expect(mailer.to(alice.email)).toHaveLength(EMAILS_PER_RECIPIENT_PER_HOUR);
    expect(log.lines.some((l) => l.msg === 'Email not sent: recipient limit reached')).toBe(true);
  });
});

describe('POST /api/auth/reset-password', () => {
  async function resetToken(): Promise<string> {
    await settled(post('/api/auth/forgot-password').send({ email: alice.email }));
    return tokenFrom(mailer.to(alice.email).at(-1));
  }

  it('sets the new password, signs out every device and sends a notice', async () => {
    await signUp();
    const deviceA = await signIn();
    await signIn(); // device B
    const token = await resetToken();

    const res = await settled(
      post('/api/auth/reset-password')
        .set('Cookie', cookiesFrom(deviceA))
        .send({ token, password: newPassword }),
    );
    expect(res.status).toBe(204);
    expect(setCookies(res)['__Host-access']).toMatch(/Expires=Thu, 01 Jan 1970/);

    // Old password out, new one in.
    expect((await signIn()).status).toBe(401);
    expect((await signIn(newPassword)).status).toBe(200);

    // Both earlier sessions are revoked: their refresh tokens no longer work.
    const revoked = await SessionModel.find({ revokedReason: 'password-reset' }).lean();
    expect(revoked).toHaveLength(2);
    const refresh = await post('/api/auth/refresh').set('Cookie', cookiesFrom(deviceA));
    expect(refresh.status).toBe(401);

    expect(mailer.to(alice.email).at(-1)?.subject).toBe('Your Stockroom password was changed');
    const audit = await AuditEventModel.findOne({ action: 'password.reset' }).lean();
    expect(audit?.meta).toEqual({ sessionsRevoked: 2 });
    // Reading the reset email proved control of the address.
    expect((await UserModel.findOne().lean())?.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it('works once', async () => {
    await signUp();
    const token = await resetToken();
    await post('/api/auth/reset-password').send({ token, password: newPassword }).expect(204);
    const again = await post('/api/auth/reset-password').send({
      token,
      password: 'yet another password',
    });
    expect(problemDetailsSchema.parse(again.body).code).toBe('TOKEN_INVALID');
    expect((await signIn(newPassword)).status).toBe(200);
  });

  it('keeps the token when the new password is rejected, so the user can try again', async () => {
    await signUp();
    const token = await resetToken();
    const weak = await post('/api/auth/reset-password').send({ token, password: 'short' });
    expect(problemDetailsSchema.parse(weak.body).code).toBe('VALIDATION_FAILED');
    await post('/api/auth/reset-password').send({ token, password: newPassword }).expect(204);
  });

  it('only accepts the latest link', async () => {
    await signUp();
    const first = await resetToken();
    const second = await resetToken();
    await post('/api/auth/reset-password')
      .send({ token: first, password: newPassword })
      .expect(400);
    await post('/api/auth/reset-password')
      .send({ token: second, password: newPassword })
      .expect(204);
  });

  it('rejects an expired link', async () => {
    await signUp();
    const token = await resetToken();
    await EmailTokenModel.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await post('/api/auth/reset-password').send({ token, password: newPassword });
    expect(problemDetailsSchema.parse(res.body).code).toBe('TOKEN_INVALID');
  });
});

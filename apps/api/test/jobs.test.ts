// The job runner (ADR 0022) against a real MongoDB replica set: each job runs once at a
// time, survives lost messages and dead workers, and stops after its last attempt.
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { unscoped } from '../src/lib/tenant-context.ts';
import { EmailTokenModel } from '../src/modules/auth/email-token.model.ts';
import { createJobHandlers } from '../src/modules/jobs/handlers.ts';
import { JOB_TYPES, JobModel } from '../src/modules/jobs/job.model.ts';
import { createJobs, OVERDUE_AFTER_MS, ringOverdueJobs } from '../src/modules/jobs/jobs.service.ts';
import { createPollingWorker, type JobQueue } from '../src/modules/jobs/queue.ts';
import {
  createJobRunner,
  LEASE_MS,
  PermanentJobError,
  withJitter,
  type JobHandler,
  type JobHandlers,
} from '../src/modules/jobs/runner.ts';
import { MailError, type Mailer } from '../src/modules/mail/mailer.ts';
import { createWebhookSender } from '../src/modules/webhooks/sender.ts';
import { InviteModel } from '../src/modules/orgs/invite.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { createMemoryMailer, tokenFrom } from './helpers/memory-mailer.ts';
import { unlimitedRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

let replSet: MongoMemoryReplSet;
let clock = new Date();
const now = () => clock;
const later = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};

/** Remembers the rings instead of waking anyone. */
const rings: { jobId: string; runAt: Date }[] = [];
const queue: JobQueue = {
  ring(jobId, runAt) {
    rings.push({ jobId, runAt });
    return Promise.resolve();
  },
};
const log = captureLogger();

/** A handler for every type, so each test only names the one it is about. */
const handler: JobHandler = {
  run: () => Promise.reject(new Error('Not used in this test')),
  retryDelaysMs: [],
};
const unused = Object.fromEntries(JOB_TYPES.map((type) => [type, handler])) as JobHandlers;

function runnerWith(run: JobHandler['run'], retryDelaysMs: number[] = [1000, 5000]) {
  const handlers = { ...unused, 'email.send': { run, retryDelaysMs } };
  return createJobRunner({ handlers, queue, logger: log.logger, now });
}

const payload = { kind: 'verify-email', userId: new Types.ObjectId().toString() } as const;

async function newJob(fields: object = {}): Promise<string> {
  const job = await JobModel.create({ type: 'email.send', payload, runAt: clock, ...fields });
  return job._id.toString();
}
const read = async (id: string) => {
  const job = await JobModel.findById(id).lean();
  if (job === null) throw new Error('No such job');
  return job;
};

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_jobs_test'), captureLogger().logger);
  for (const m of [JobModel, UserModel, EmailTokenModel, OrganisationModel, InviteModel]) {
    await m.syncIndexes();
  }
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([
    JobModel.deleteMany({}),
    UserModel.deleteMany({}),
    EmailTokenModel.deleteMany({}),
    OrganisationModel.deleteMany({}),
    unscoped('test clean-up', () => InviteModel.deleteMany({})),
  ]);
  clock = new Date();
  rings.length = 0;
  log.lines.length = 0;
});

describe('running a job', () => {
  it('runs it once, however often it is rung', async () => {
    const run = vi.fn(() => Promise.resolve());
    const runner = runnerWith(run);
    const id = await newJob();

    expect(await runner.run(id)).toBe('done');
    expect(await runner.run(id)).toBe('skipped');
    expect(run).toHaveBeenCalledExactlyOnceWith(payload, { id, attempt: 1, secret: null });

    const job = await read(id);
    expect(job).toMatchObject({ status: 'done', attempt: 1, leaseUntil: null });
    expect(job.expiresAt?.getTime()).toBeGreaterThan(clock.getTime());
  });

  it('lets one of several workers claim it', async () => {
    const working = Promise.withResolvers<undefined>();
    const run = vi.fn(() => working.promise);
    const runner = runnerWith(run);
    const id = await newJob();

    const all = Array.from({ length: 8 }, () => runner.run(id));
    await vi.waitFor(() => {
      expect(run).toHaveBeenCalled();
    });
    working.resolve(undefined);
    const outcomes = await Promise.all(all);
    expect(outcomes.filter((o) => o === 'done')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'skipped')).toHaveLength(7);
    expect(run).toHaveBeenCalledOnce();
  });

  it('tries again after each wait, then gives up and keeps the error', async () => {
    const runner = runnerWith(() => Promise.reject(new Error('provider down')));
    const id = await newJob();

    expect(await runner.run(id)).toBe('retry');
    const first = await read(id);
    expect(first).toMatchObject({ status: 'pending', attempt: 1, lastError: 'provider down' });
    expect(first.runAt.getTime() - clock.getTime()).toBeGreaterThanOrEqual(1000);
    expect(rings).toEqual([{ jobId: id, runAt: first.runAt }]);

    expect(await runner.run(id)).toBe('skipped'); // not due yet
    later(1200);
    expect(await runner.run(id)).toBe('retry');
    later(6000);
    expect(await runner.run(id)).toBe('dead');
    expect(await read(id)).toMatchObject({
      status: 'dead',
      attempt: 3,
      lastError: 'provider down',
    });
  });

  it('gives up at once when trying again cannot help', async () => {
    const runner = runnerWith(() => Promise.reject(new PermanentJobError('refused')));
    const id = await newJob();
    expect(await runner.run(id)).toBe('dead');
    expect(await read(id)).toMatchObject({ status: 'dead', attempt: 1, lastError: 'refused' });
    expect(rings).toEqual([]);
  });

  it.each([
    [true, 40],
    [false, 50],
  ])(
    'logs a dead job (notOurs: %s) at level %i: errors are reported to us',
    async (notOurs, level) => {
      const error = new PermanentJobError('refused', { notOurs });
      await runnerWith(() => Promise.reject(error)).run(await newJob());
      expect(log.lines.findLast((line) => line.msg === 'Job failed for good')?.level).toBe(level);
    },
  );

  it('keeps the job when the bell for the next attempt cannot be rung', async () => {
    const handlers = {
      ...unused,
      'email.send': { run: () => Promise.reject(new Error('x')), retryDelaysMs: [1000] },
    };
    const broken: JobQueue = { ring: () => Promise.reject(new Error('queue down')) };
    const runner = createJobRunner({ handlers, queue: broken, logger: log.logger, now });
    const id = await newJob();
    expect(await runner.run(id)).toBe('retry');
    expect(await read(id)).toMatchObject({ status: 'pending' });
  });

  it('rings again when a message came a little early', async () => {
    const run = vi.fn(() => Promise.resolve());
    const runAt = new Date(clock.getTime() + 2000);
    const id = await newJob({ runAt });
    expect(await runnerWith(run).run(id)).toBe('skipped');
    expect(run).not.toHaveBeenCalled();
    expect(rings).toEqual([{ jobId: id, runAt }]);
  });

  it('leaves a type it does not know for a newer deployment', async () => {
    const id = await newJob({ type: 'from.the.future' });
    const runner = runnerWith(() => Promise.resolve());
    expect(await runner.run(id)).toBe('skipped');
    await runner.runDue(); // and does not spin on it
    expect(await read(id)).toMatchObject({ status: 'pending', attempt: 0 });
  });

  it.each(['', 'not-an-id', new Types.ObjectId().toString()])('ignores the id "%s"', async (id) => {
    expect(await runnerWith(() => Promise.resolve()).run(id)).toBe('skipped');
  });
});

describe('workers that die', () => {
  it('lets another worker take over once the lease has run out, and drops the late result', async () => {
    const stuck = Promise.withResolvers<undefined>();
    const slow = runnerWith(() => stuck.promise);
    const id = await newJob();
    const slowRun = slow.run(id);
    await vi.waitFor(async () => {
      expect((await read(id)).status).toBe('running');
    });

    const failing = runnerWith(() => Promise.reject(new Error('second worker failed')));
    expect(await failing.run(id)).toBe('skipped'); // the first still holds it
    later(LEASE_MS);
    expect(await failing.run(id)).toBe('retry');

    stuck.resolve(undefined); // the first wakes up and finishes, too late
    expect(await slowRun).toBe('skipped');
    expect(await read(id)).toMatchObject({
      status: 'pending',
      attempt: 2,
      lastError: 'second worker failed',
    });
  });

  it('is dead when the last attempt never reported back', async () => {
    const run = vi.fn(() => Promise.resolve());
    const id = await newJob({ status: 'running', attempt: 3, leaseUntil: new Date(0) });
    expect(await runnerWith(run).run(id)).toBe('dead');
    expect(run).not.toHaveBeenCalled();
    expect((await read(id)).lastError).toContain('stopped before finishing');
  });

  it('tells the handler when a job dies, and leaves it alive if that fails', async () => {
    const told: unknown[] = [];
    let broken = true;
    const refused = new PermanentJobError('refused');
    const runner = createJobRunner({
      queue,
      logger: log.logger,
      now,
      handlers: {
        ...unused,
        'email.send': {
          retryDelaysMs: [],
          run: () => Promise.reject(refused),
          onDead: (_payload, { error }) => {
            if (broken) return Promise.reject(new Error('database down'));
            told.push(error);
            return Promise.resolve();
          },
        },
      },
    });
    const id = await newJob();
    await expect(runner.run(id)).rejects.toThrow('database down');
    expect((await read(id)).status).toBe('running');
    broken = false;
    later(LEASE_MS);
    expect(await runner.run(id)).toBe('dead'); // its attempts are used up
    expect(told).toEqual([null]);

    const next = await newJob();
    expect(await runner.run(next)).toBe('dead');
    expect(told).toEqual([null, refused]);
  });
});

describe('creating jobs', () => {
  it('keeps a job and its change together', async () => {
    const jobs = createJobs(queue);
    const spec = { type: 'email.send', payload } as const;
    await expect(
      mongoose.connection.transaction(async (session) => {
        await jobs.create(spec, session);
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');
    expect(await JobModel.countDocuments()).toBe(0);

    await jobs.add(spec);
    await settleBackgroundTasks();
    const job = await JobModel.findOne().lean();
    expect(rings).toEqual([{ jobId: job?._id.toString(), runAt: job?.runAt }]);
  });

  it('refuses a second job with the same key', async () => {
    await newJob({ key: 'once' });
    await expect(newJob({ key: 'once' })).rejects.toThrow(/duplicate key/);
    await newJob();
    await newJob(); // no key: no limit
  });

  it('rings for the job that is there when its key is taken', async () => {
    const jobs = createJobs(queue);
    const spec = { type: 'email.send', payload, key: 'once' } as const;
    await jobs.add(spec);
    await jobs.add(spec);
    await settleBackgroundTasks();
    const all = await JobModel.find().lean();
    expect(all).toHaveLength(1);
    const id = all[0]?._id.toString();
    expect(rings.map((r) => r.jobId)).toEqual([id, id]);
  });

  it('hands a secret to its handler, keeps it for a retry, and erases it at the end', async () => {
    const seen: (string | null)[] = [];
    let failures = 1;
    const runner = runnerWith((_payload, job) => {
      seen.push(job.secret);
      return failures-- > 0 ? Promise.reject(new Error('not yet')) : Promise.resolve();
    });
    const id = await newJob({ secret: 'v1.sealed' });
    expect(await runner.run(id)).toBe('retry');
    later(2000);
    expect(await runner.run(id)).toBe('done');
    expect(seen).toEqual(['v1.sealed', 'v1.sealed']);
    expect((await read(id)).secret).toBeNull();

    const hopeless = await newJob({ secret: 'v1.sealed' });
    await runnerWith(() => Promise.reject(new PermanentJobError('no'))).run(hopeless);
    expect(await read(hopeless)).toMatchObject({ status: 'dead', secret: null });
  });
});

describe('lost messages', () => {
  it('rings again for overdue jobs and dead workers, and leaves the rest alone', async () => {
    const lateBy = new Date(clock.getTime() - OVERDUE_AFTER_MS - 1);
    const lost = await newJob({ runAt: lateBy });
    const orphan = await newJob({ status: 'running', leaseUntil: lateBy });
    await newJob(); // just created
    await newJob({ runAt: new Date(clock.getTime() + 60_000) });
    await newJob({ status: 'running', leaseUntil: new Date(clock.getTime() + 60_000) });
    await newJob({ status: 'done', runAt: lateBy });
    await newJob({ status: 'dead', runAt: lateBy });

    expect(await ringOverdueJobs(queue, clock)).toBe(2);
    expect(rings.map((r) => r.jobId).sort()).toEqual([lost, orphan].sort());
  });
});

describe('the polling worker', () => {
  it('runs a job when rung, finds one nobody rang for, and stops', async () => {
    const done: string[] = [];
    const worker = createPollingWorker({ logger: log.logger, intervalMs: 20 });
    const runner = createJobRunner({
      handlers: {
        ...unused,
        'email.send': {
          retryDelaysMs: [],
          run: (_payload, job) => {
            done.push(job.id);
            return Promise.resolve();
          },
        },
      },
      queue: worker.queue,
      logger: log.logger,
    });
    worker.start(runner);
    const first = await newJob();
    await worker.queue.ring(first, clock);
    const second = await newJob(); // not rung
    await vi.waitFor(() => {
      expect(done.sort()).toEqual([first, second].sort());
    });
    await worker.stop();
    await newJob();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(done).toHaveLength(2);
  });
});

describe('email jobs', () => {
  function emails(mailer: Mailer) {
    const handlers = createJobHandlers({
      queue,
      secretBox: null,
      webhookSender: createWebhookSender(),
      storage: null,
      mailer,
      appOrigin: 'https://app.example',
      rateLimitStore: unlimitedRateLimitStore,
    });
    return createJobRunner({ handlers, queue, logger: log.logger, now });
  }
  const user = (fields: object = {}) =>
    UserModel.create({ email: 'ann@shop.example', name: 'Ann', passwordHash: 'x', ...fields });

  it.each([
    [403, 'dead'],
    [422, 'dead'],
    [401, 'retry'],
    [429, 'retry'],
    [500, 'retry'],
    [undefined, 'retry'],
  ] as const)('a provider answering %s makes the job %s', async (status, outcome) => {
    const ann = await user();
    const runner = emails({ send: () => Promise.reject(new MailError('no', status)) });
    const id = await newJob({ payload: { kind: 'reset-password', userId: ann._id.toString() } });
    expect(await runner.run(id)).toBe(outcome);
  });

  it('makes a new link for each attempt, and stores no link or address in the job', async () => {
    const ann = await user();
    const mailer = createMemoryMailer();
    let failures = 1;
    const links: string[] = [];
    const runner = emails({
      send(message) {
        links.push(tokenFrom(message));
        return failures-- > 0 ? Promise.reject(new MailError('timeout')) : mailer.send(message);
      },
    });
    const id = await newJob({ payload: { kind: 'verify-email', userId: ann._id.toString() } });
    await runner.run(id);
    later(60_000);
    expect(await runner.run(id)).toBe('done');
    expect(mailer.sent).toHaveLength(1);
    expect(new Set(links).size).toBe(2);
    expect(await EmailTokenModel.countDocuments()).toBe(1); // only the newest works

    const stored = JSON.stringify(await read(id));
    for (const secret of [...links, ann.email]) expect(stored).not.toContain(secret);
  });

  it('sends nothing when the reason is gone', async () => {
    const mailer = createMemoryMailer();
    const runner = emails(mailer);
    const verified = await user({ emailVerifiedAt: new Date() });
    const orgId = new Types.ObjectId();
    for (const gone of [
      { kind: 'verify-email', userId: verified._id.toString() },
      { kind: 'reset-password', userId: new Types.ObjectId().toString() },
      { kind: 'invite', orgId: orgId.toString(), inviteId: new Types.ObjectId().toString() },
    ]) {
      expect(await runner.run(await newJob({ payload: gone, orgId }))).toBe('done');
    }
    expect(mailer.sent).toEqual([]);
  });

  it('gives up on an email it does not know', async () => {
    const runner = emails(createMemoryMailer());
    expect(await runner.run(await newJob({ payload: { kind: 'newsletter' } }))).toBe('dead');
  });
});

describe('withJitter', () => {
  it('adds up to a fifth', () => {
    expect(withJitter(1000, () => 0)).toBe(1000);
    expect(withJitter(1000, () => 1)).toBe(1200);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createVercelQueue } from './vercel-queue.ts';

const { send } = vi.hoisted(() => ({ send: vi.fn(() => Promise.resolve({ messageId: 'm' })) }));
vi.mock('@vercel/queue', () => ({
  QueueClient: class {
    send = send;
    handleNodeCallback = (handler: unknown) => handler;
  },
}));

beforeEach(() => {
  send.mockClear();
  vi.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z') });
  return () => vi.useRealTimers();
});

describe('the Vercel queue', () => {
  it('sends only the id, at once when the time has passed', async () => {
    await createVercelQueue().queue.ring('job-1', new Date('2026-12-15T11:59:00Z'));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'jobs',
      { jobId: 'job-1' },
      { delaySeconds: 0, retentionSeconds: 3600 },
    );
  });

  it('rounds a delay up, so the message never comes before the job is due', async () => {
    await createVercelQueue().queue.ring('job-1', new Date('2026-12-15T12:00:30.200Z'));
    expect(send).toHaveBeenCalledWith(
      'jobs',
      { jobId: 'job-1' },
      { delaySeconds: 31, retentionSeconds: 3631 },
    );
  });

  it('hands the id to the runner, and an unreadable message as no id', async () => {
    const run = vi.fn(() => Promise.resolve());
    const consumer = createVercelQueue().consumer(run) as unknown as (m: unknown) => Promise<void>;
    await consumer({ jobId: 'job-1' });
    await consumer(null);
    expect(run.mock.calls).toEqual([['job-1'], ['']]);
  });
});

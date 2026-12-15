// Follows one shop's live stream (ADR 0025): connects, reads the messages, connects again
// when the API ends the stream, and asks every 30 seconds instead while there is none.
// One tab per browser runs this (live-tabs.ts).
import { liveMessageSchema, type LiveMessage } from '@stockroom/shared';

export type LiveStatus =
  | 'connecting'
  | 'live'
  /** No stream: the page asks for its data every 30 seconds. */
  | 'polling'
  /** Nobody has touched the page for a while. */
  | 'paused';

export interface LiveListener {
  onStatus: (status: LiveStatus) => void;
  /** This order is new or has changed. */
  onOrder: (orderId: string) => void;
  /** Something may have been missed: load the data again. */
  onRefresh: () => void;
}

export interface LiveTransport {
  open: (since: number | undefined, signal: AbortSignal) => Promise<Response>;
  /** Tells the API that nobody listens any more. Behind Vercel's rewrite it can't see that. */
  leave: (streamId: string) => void;
}

export const POLL_MS = 30_000;
/** After a first failure: most often a short hiccup. */
export const FIRST_RETRY_MS = 1_000;
/** The API said live updates are off. It may be switched on again some day. */
export const OFF_RETRY_MS = 5 * 60_000;
/** The API gives a sign of life every 20 seconds. Silence this long: the line is dead. */
export const SILENCE_MS = 45_000;
/** A stream that lasted this long was a good one, so the next failure is a first one. */
const STEADY_MS = 30_000;

type Outcome =
  | { kind: 'stopped' }
  | { kind: 'renew'; since: number }
  | { kind: 'replaced' }
  | { kind: 'off' }
  | { kind: 'failed'; steady: boolean };

/** Runs until `signal` is aborted. Never throws. */
export async function followLiveOrders(
  transport: LiveTransport,
  listener: LiveListener,
  signal: AbortSignal,
): Promise<void> {
  let since: number | undefined;
  let failures = 0;
  const stopped = () => signal.aborted;
  listener.onStatus('connecting');

  /** No stream for now: refresh every 30 seconds until it is time to try again. */
  async function poll(retryAfterMs: number): Promise<void> {
    listener.onStatus('polling');
    const retryAt = Date.now() + retryAfterMs;
    while (!stopped() && Date.now() < retryAt) {
      await wait(POLL_MS, signal);
      if (!stopped()) listener.onRefresh();
    }
  }

  while (!stopped()) {
    const outcome = await followOnce(transport, listener, since, signal);
    since = undefined;
    switch (outcome.kind) {
      case 'stopped':
        return;
      case 'renew':
        since = outcome.since;
        failures = 0;
        break;
      case 'off':
        await poll(OFF_RETRY_MS);
        break;
      case 'replaced':
        // This person has newer ones open elsewhere. Connecting again would end one of
        // those, which would do the same to us. Coming back to this tab starts afresh.
        await poll(Infinity);
        break;
      case 'failed':
        failures = outcome.steady ? 1 : failures + 1;
        if (failures === 1) await wait(FIRST_RETRY_MS, signal);
        else await poll(POLL_MS);
        break;
    }
  }
}

async function followOnce(
  transport: LiveTransport,
  listener: LiveListener,
  since: number | undefined,
  signal: AbortSignal,
): Promise<Outcome> {
  const silence = new AbortController();
  let silenceTimer = setTimeout(() => {
    silence.abort();
  }, SILENCE_MS);
  const heard = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      silence.abort();
    }, SILENCE_MS);
  };

  let streamId: string | undefined;
  let openedAt = Infinity;
  try {
    const response = await transport.open(since, AbortSignal.any([signal, silence.signal]));
    if (response.status === 204) return { kind: 'off' };
    if (response.body === null) return { kind: 'failed', steady: false };
    for await (const message of readMessages(response.body, heard)) {
      if (message.type === 'open') {
        ({ streamId } = message);
        openedAt = Date.now();
        listener.onStatus('live');
        // With `since` the API sends what happened in between. Without it, it can't.
        if (since === undefined) listener.onRefresh();
      } else if (message.type === 'end') {
        streamId = undefined;
        return message.reason === 'renew'
          ? { kind: 'renew', since: message.since }
          : { kind: 'replaced' };
      } else {
        listener.onOrder(message.orderId);
      }
    }
  } catch {
    // Refused, interrupted, silent or not understood: all the same to the page.
  } finally {
    clearTimeout(silenceTimer);
    // Also after a failure: the line may be dead in one direction only.
    if (streamId !== undefined) transport.leave(streamId);
  }
  if (signal.aborted) return { kind: 'stopped' };
  return { kind: 'failed', steady: Date.now() - openedAt >= STEADY_MS };
}

/**
 * The messages in a server-sent event stream. Not the browser's EventSource: that one
 * doesn't show the status code, so an expired sign-in would look like a broken line.
 */
export async function* readMessages(
  body: ReadableStream<Uint8Array>,
  onData: () => void = () => undefined,
): AsyncGenerator<LiveMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onData();
      // A chunk can hold several messages, or end in the middle of one.
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        if (!block.startsWith('data: ')) continue; // a comment: the sign of life
        yield liveMessageSchema.parse(JSON.parse(block.slice('data: '.length)));
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Resolves after `ms`, or at once when `signal` is aborted. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish);
  });
}

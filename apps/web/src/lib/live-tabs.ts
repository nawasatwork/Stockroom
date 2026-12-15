// One stream for all tabs of a browser (ADR 0025). Every tab that wants live updates asks
// for the same Web Lock. The one that gets it runs the stream and passes everything on over
// a BroadcastChannel; when it goes, the browser hands the lock to the next tab.
import type { LiveListener, LiveStatus } from './live-stream.ts';

type TabMessage =
  /** A tab has joined and wants to know how things stand. */
  | { kind: 'hello' }
  | { kind: 'status'; status: LiveStatus }
  | { kind: 'order'; orderId: string }
  | { kind: 'refresh' };

/** The part of BroadcastChannel used here. */
export interface TabChannel {
  postMessage: (message: TabMessage) => void;
  onmessage: ((event: MessageEvent<TabMessage>) => void) | null;
  close: () => void;
}

export interface TabDependencies {
  locks: Pick<LockManager, 'request'>;
  openChannel: (name: string) => TabChannel;
}

/**
 * Takes part until the returned function is called.
 * `name` must differ per person and shop: tabs with the same name share their messages.
 */
export function joinLiveOrders({
  name,
  follow,
  listener,
  tabs,
}: {
  name: string;
  follow: (listener: LiveListener, signal: AbortSignal) => Promise<void>;
  listener: LiveListener;
  /** Undefined in a browser without Web Locks or BroadcastChannel: each tab for itself. */
  tabs: TabDependencies | undefined;
}): () => void {
  const left = new AbortController();
  if (tabs === undefined) {
    void follow(listener, left.signal);
    return () => {
      left.abort();
    };
  }

  const channel = tabs.openChannel(name);
  /** Set while this tab runs the stream. */
  let leading: { status: LiveStatus } | undefined;
  let heardStatus = false;

  channel.onmessage = ({ data }) => {
    if (leading !== undefined) {
      if (data.kind === 'hello') channel.postMessage({ kind: 'status', status: leading.status });
      return;
    }
    switch (data.kind) {
      case 'hello':
        break;
      case 'status':
        listener.onStatus(data.status);
        // We joined a stream that was already running: load what it said before that.
        if (!heardStatus) listener.onRefresh();
        heardStatus = true;
        break;
      case 'order':
        listener.onOrder(data.orderId);
        break;
      case 'refresh':
        listener.onRefresh();
        break;
    }
  };

  const toEveryTab: LiveListener = {
    onStatus: (status) => {
      leading = { status };
      channel.postMessage({ kind: 'status', status });
      listener.onStatus(status);
    },
    onOrder: (orderId) => {
      channel.postMessage({ kind: 'order', orderId });
      listener.onOrder(orderId);
    },
    onRefresh: () => {
      channel.postMessage({ kind: 'refresh' });
      listener.onRefresh();
    },
  };

  listener.onStatus('connecting');
  channel.postMessage({ kind: 'hello' });
  void tabs.locks
    .request(name, { signal: left.signal }, () => follow(toEveryTab, left.signal))
    .catch(() => undefined) // left while still waiting for the lock
    .finally(() => {
      channel.close();
    });
  return () => {
    left.abort();
  };
}

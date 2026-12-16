// Keeps the orders on screen up to date (ADR 0025): joins the browser's one live stream
// while someone is looking, and reloads what a message says has changed.
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, openStream } from './api.ts';
import { followLiveOrders, type LiveStatus } from './live-stream.ts';
import { joinLiveOrders, type TabDependencies } from './live-tabs.ts';
import { watchPresence } from './presence.ts';
import { ordersQueryKey, productsQueryKey } from './query-keys.ts';

/** Messages that come together (a run of expired holds) cause one reload. */
const GATHER_MS = 200;

const browserTabs: TabDependencies | undefined =
  typeof navigator !== 'undefined' && 'locks' in navigator && typeof BroadcastChannel === 'function'
    ? { locks: navigator.locks, openChannel: (name) => new BroadcastChannel(name) }
    : undefined;

export function useLiveOrders({
  orgId,
  userId,
  enabled,
}: {
  orgId: string;
  userId: string;
  /** True on the pages that show orders. */
  enabled: boolean;
}): LiveStatus {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('connecting');

  useEffect(() => {
    if (!enabled) return;
    const path = `/api/orgs/${encodeURIComponent(orgId)}/stream`;
    const reload = gatherReloads(queryClient, orgId);
    let leave: (() => void) | undefined;

    const unwatch = watchPresence(document, (presence) => {
      leave?.();
      leave = undefined;
      if (presence !== 'here') {
        setStatus('paused');
        return;
      }
      let joined = true;
      const stop = joinLiveOrders({
        name: `stockroom-live:${userId}:${orgId}`,
        tabs: browserTabs,
        listener: {
          onStatus: (next) => {
            if (joined) setStatus(next);
          },
          onOrder: (orderId) => {
            if (joined) reload.order(orderId);
          },
          onRefresh: () => {
            if (joined) reload.all();
          },
        },
        follow: (listener, signal) =>
          followLiveOrders(
            {
              open: (since, openSignal) =>
                openStream(
                  since === undefined ? path : `${path}?since=${String(since)}`,
                  openSignal,
                ),
              leave: (streamId) => {
                // keepalive: also delivered when the tab is closing.
                api('DELETE', `${path}/${streamId}`, { keepalive: true }).catch(() => undefined);
              },
            },
            listener,
            signal,
          ),
      });
      leave = () => {
        joined = false;
        stop();
      };
    });

    return () => {
      unwatch();
      leave?.();
      reload.cancel();
    };
  }, [queryClient, orgId, userId, enabled]);

  return status;
}

function gatherReloads(queryClient: QueryClient, orgId: string) {
  let changed = new Set<string>();
  let everything = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush(): void {
    const prefix = ordersQueryKey(orgId);
    const [ids, all] = [changed, everything];
    changed = new Set();
    everything = false;
    timer = undefined;
    void queryClient.invalidateQueries({
      queryKey: prefix,
      // Under the prefix: the lists (their filters come next) and single orders (an id).
      predicate: ({ queryKey }) => {
        const part = queryKey[prefix.length];
        return all || typeof part !== 'string' || ids.has(part);
      },
    });
    // Orders move stock. Only marked as out of date, for the next visit: a product form
    // that someone is filling in must not be reloaded under their hands.
    void queryClient.invalidateQueries({
      queryKey: productsQueryKey(orgId),
      refetchType: 'none',
    });
  }
  const later = () => {
    timer ??= setTimeout(flush, GATHER_MS);
  };
  return {
    order: (orderId: string) => {
      changed.add(orderId);
      later();
    },
    all: () => {
      everything = true;
      later();
    },
    cancel: () => {
      clearTimeout(timer);
    },
  };
}

/**
 * Who this instance refuses, and until when. Answering from here costs nothing, so a caller
 * that keeps trying can't make us work. Each instance has its own and finds out with one
 * request.
 */
export interface BlockList<T> {
  /** What was noted with the block, while it lasts. */
  get(key: string): { resetInMs: number; note: T } | undefined;
  add(key: string, resetInMs: number, note: T): void;
}

export function createBlockList<T>({
  now = Date.now,
  max = 10_000,
}: { now?: () => number; max?: number } = {}): BlockList<T> {
  const blocks = new Map<string, { until: number; note: T }>();
  return {
    get(key) {
      const block = blocks.get(key);
      if (block === undefined) return undefined;
      const resetInMs = block.until - now();
      if (resetInMs > 0) return { resetInMs, note: block.note };
      blocks.delete(key);
      return undefined;
    },
    add(key, resetInMs, note) {
      // Full: drop the oldest. Losing one is harmless, it costs that caller's next lookup.
      const oldest = blocks.keys().next();
      if (blocks.size >= max && oldest.done !== true) blocks.delete(oldest.value);
      blocks.set(key, { until: now() + resetInMs, note });
    },
  };
}

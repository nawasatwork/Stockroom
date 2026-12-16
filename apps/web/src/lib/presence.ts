// Is anyone looking at this tab? Live updates cost compute for as long as they are open
// (ADR 0025), so they run only while the tab is visible and was used in the last 10 minutes.
export type Presence = 'here' | 'idle' | 'hidden';

export const IDLE_MS = 10 * 60_000;
/** Moving the mouse fires hundreds of events; the clock is set back once a second. */
const THROTTLE_MS = 1_000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

/** Calls `onChange` now and on every change. Returns a function that stops it. */
export function watchPresence(
  page: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  onChange: (presence: Presence) => void,
): () => void {
  let current: Presence | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let lastInputAt = 0;

  const set = (presence: Presence) => {
    if (presence === current) return;
    current = presence;
    onChange(presence);
  };
  const restartIdleClock = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      set('idle');
    }, IDLE_MS);
  };
  const onVisibility = () => {
    if (page.visibilityState === 'visible') {
      restartIdleClock();
      set('here');
    } else {
      clearTimeout(idleTimer);
      set('hidden');
    }
  };
  const onInput = () => {
    if (current === 'hidden') return;
    const now = Date.now();
    if (current === 'here' && now - lastInputAt < THROTTLE_MS) return;
    lastInputAt = now;
    restartIdleClock();
    set('here');
  };

  page.addEventListener('visibilitychange', onVisibility);
  for (const type of INPUT_EVENTS) page.addEventListener(type, onInput, { passive: true });
  onVisibility();
  return () => {
    clearTimeout(idleTimer);
    page.removeEventListener('visibilitychange', onVisibility);
    for (const type of INPUT_EVENTS) page.removeEventListener(type, onInput);
  };
}

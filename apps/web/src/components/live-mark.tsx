// Says whether the orders on screen keep themselves up to date.
import type { LiveStatus } from '../lib/live-stream.ts';

const LOOKS: Record<LiveStatus, { label: string; dot: string; title: string }> = {
  connecting: { label: 'Connecting…', dot: 'bg-slate-300', title: 'Connecting to live updates' },
  live: {
    label: 'Live',
    dot: 'bg-emerald-500',
    title: 'New orders and changes appear here by themselves',
  },
  polling: {
    label: 'Updates every 30 seconds',
    dot: 'bg-amber-500',
    title: 'Live updates are not available right now, so this page checks every 30 seconds',
  },
  paused: {
    label: 'Live updates paused',
    dot: 'bg-slate-400',
    title: 'Paused because the page was not used for a while. Move the mouse or press a key.',
  },
};

export function LiveMark({ status }: { status: LiveStatus }) {
  const { label, dot, title } = LOOKS[status];
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-slate-600" title={title}>
      <span aria-hidden="true" className={`size-2 rounded-full ${dot}`} />
      {label}
    </span>
  );
}

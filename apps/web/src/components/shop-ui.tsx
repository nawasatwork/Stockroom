// The public shop's parts, in the "Market" look (M5, PR 6): pill buttons and inputs, round
// pictures, a green banner. The dashboard keeps its own (ui.tsx); both use the same tokens
// (index.css), so the green and the focus ring are the same everywhere.
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';

/** Everything in the shop lines up on one width. */
export const SHOP_WIDTH = 'mx-auto w-full max-w-6xl px-4 sm:px-7';

/** Inputs and selects: a pill, at least 44px tall, easy to hit with a thumb. No width: each
 * use sets its own (two widths in one class list would leave the winner to the CSS order). */
export const SHOP_INPUT =
  'block min-h-11 rounded-full border border-slate-300 bg-white px-4 py-2 text-[0.9375rem] focus:border-brand-600 focus:ring-2 focus:ring-brand-200 focus:outline-none aria-invalid:border-rose-400';

const PILL =
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-full px-5 py-2 text-[0.9375rem] font-semibold transition-colors disabled:cursor-not-allowed';

const PILL_TONES = {
  primary: 'bg-brand-700 text-white hover:bg-brand-800 disabled:bg-brand-300',
  secondary:
    'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:text-slate-500',
  // Sold out: still a button's shape, so the row doesn't jump, but plainly not one to press.
  quiet: 'border border-slate-300 bg-slate-100 text-slate-600',
  danger: 'border border-rose-300 bg-white text-rose-700 hover:bg-rose-50 disabled:text-rose-300',
} as const;

export function ShopButton({
  tone = 'primary',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: keyof typeof PILL_TONES }) {
  return <button type="button" className={`${PILL} ${PILL_TONES[tone]} ${className}`} {...props} />;
}

/** A labelled pill input with its hint or error underneath. */
export function ShopField({
  label,
  error,
  hint,
  ...input
}: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  name: string;
  error?: string | undefined;
  hint?: string;
}) {
  const id = `field-${input.name}`;
  const note = `${id}-note`;
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-slate-700">
        {label}
      </label>
      <input
        id={id}
        aria-invalid={error !== undefined}
        aria-describedby={error !== undefined || hint !== undefined ? note : undefined}
        className={`mt-1 w-full ${SHOP_INPUT}`}
        {...input}
      />
      {error !== undefined ? (
        <p id={note} className="mt-1 px-4 text-xs text-rose-700">
          {error}
        </p>
      ) : (
        hint !== undefined && (
          <p id={note} className="mt-1 px-4 text-xs text-slate-600">
            {hint}
          </p>
        )
      )}
    </div>
  );
}

const TINTS = ['bg-tint-1', 'bg-tint-2', 'bg-tint-3', 'bg-tint-4', 'bg-tint-5', 'bg-tint-6'];

/**
 * A product's picture, or for a product without one a tint with its first letter. The tint
 * comes from the product's id, so a product keeps its colour from visit to visit.
 */
export function ProductPicture({
  id,
  name,
  url,
}: {
  id: string;
  name: string;
  url: string | undefined;
}) {
  const shape = 'aspect-[5/4] w-full rounded-picture';
  if (url !== undefined) {
    return <img src={url} alt="" className={`${shape} object-cover`} loading="lazy" />;
  }
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return (
    <div
      aria-hidden="true"
      className={`${shape} flex items-center justify-center ${TINTS[hash % TINTS.length] ?? ''}`}
    >
      <span className="text-5xl font-semibold text-slate-900/15">
        {Array.from(name.trim())[0]?.toUpperCase()}
      </span>
    </div>
  );
}

/** A soft panel for the shop's lists and forms: rounder and flatter than the dashboard's. */
export function ShopPanel({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`rounded-picture border border-slate-200 bg-white ${className}`}>
      {children}
    </div>
  );
}

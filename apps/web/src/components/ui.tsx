// Small building blocks shared by every page. Plain elements styled with Tailwind; no
// component library.
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';
import { errorMessage } from '../lib/api-error.ts';

export function PageTitle({ children, subtitle }: { children: ReactNode; subtitle?: ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="text-2xl font-semibold tracking-tight">{children}</h1>
      {subtitle !== undefined && <p className="mt-1 text-sm text-slate-600">{subtitle}</p>}
    </div>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`${PANEL} p-6 ${className}`}>{children}</div>;
}

/** A narrow centred card, for the sign-in style pages. */
export function NarrowCard({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-md">{children}</div>;
}

/** A white panel on the grey page: cards, tables and lists sit in one. */
export const PANEL = 'rounded-panel border border-slate-200 bg-white shadow-panel';

/** Text inputs and selects. At least 40px tall, so they are easy to hit. */
export const INPUT =
  'block w-full rounded-control border border-slate-300 bg-white px-3 py-2 text-sm focus:border-brand-600 focus:ring-2 focus:ring-brand-200 focus:outline-none aria-invalid:border-rose-400 disabled:bg-slate-50 disabled:text-slate-600';

/** A link that stands alone (a table cell, a list): its place already says it is a link. */
export const LINK = 'font-medium text-brand-700 hover:text-brand-900 hover:underline';

/** A link inside a sentence: underlined, because colour alone doesn't set it apart. */
export const TEXT_LINK =
  'font-medium text-brand-700 underline decoration-brand-300 underline-offset-2 hover:text-brand-900 hover:decoration-brand-700';

const BUTTON_BASE =
  'inline-flex min-h-10 items-center justify-center gap-2 rounded-control px-4 py-2 text-sm font-medium transition-colors';

const BUTTON_TONES = {
  primary: 'bg-brand-700 text-white hover:bg-brand-800 disabled:bg-brand-300',
  secondary:
    'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50 disabled:text-slate-400',
  danger: 'border border-rose-300 bg-white text-rose-700 hover:bg-rose-50 disabled:text-rose-300',
} as const;

export function Button({
  tone = 'primary',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: keyof typeof BUTTON_TONES }) {
  return (
    <button
      type="button"
      className={`${BUTTON_BASE} disabled:cursor-not-allowed ${BUTTON_TONES[tone]} ${className}`}
      {...props}
    />
  );
}

/** A link that looks like a button. (A <button> inside an <a> is invalid HTML.) */
export function LinkButton({
  tone = 'primary',
  className = '',
  ...props
}: LinkProps & { tone?: keyof typeof BUTTON_TONES }) {
  return (
    <Link className={`${BUTTON_BASE} text-center ${BUTTON_TONES[tone]} ${className}`} {...props} />
  );
}

/** A labelled input with its error message underneath. */
export function Field({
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
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-slate-700">
        {label}
      </label>
      <input
        id={id}
        aria-invalid={error !== undefined}
        aria-describedby={error !== undefined ? `${id}-error` : undefined}
        className={`mt-1 ${INPUT}`}
        {...input}
      />
      {hint !== undefined && error === undefined && (
        <p className="mt-1 text-xs text-slate-600">{hint}</p>
      )}
      {error !== undefined && (
        <p id={`${id}-error`} className="mt-1 text-xs text-rose-700">
          {error}
        </p>
      )}
    </div>
  );
}

const NOTICE_TONES = {
  info: 'border-sky-200 bg-sky-50 text-sky-900',
  success: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  error: 'border-rose-200 bg-rose-50 text-rose-900',
} as const;

export function Notice({
  tone = 'info',
  children,
}: {
  tone?: keyof typeof NOTICE_TONES;
  children: ReactNode;
}) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={`rounded-control border px-4 py-3 text-sm ${NOTICE_TONES[tone]}`}
    >
      {children}
    </div>
  );
}

/** The error from a failed request, if there is one. */
export function ErrorNotice({ error }: { error: unknown }) {
  if (error === null || error === undefined) return null;
  return <Notice tone="error">{errorMessage(error)}</Notice>;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="flex items-center gap-3 text-sm text-slate-600">
      <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-slate-400" aria-hidden="true" />
      {label}
    </p>
  );
}

/** Production sends mail through Resend without a domain: only the owner receives it. */
export function DemoEmailNotice() {
  if (!import.meta.env.PROD) {
    return (
      <Notice>
        Local development: emails arrive in Mailpit at{' '}
        <a className="underline" href="http://localhost:8025" target="_blank" rel="noreferrer">
          localhost:8025
        </a>
        .
      </Notice>
    );
  }
  return (
    <Notice>
      This is a portfolio demo without its own email domain, so emails are only delivered to the
      project owner&apos;s inbox.
    </Notice>
  );
}

// ---------------------------------------------------------------------------------------
// Tables

/** A table in a panel. Wide tables scroll inside the panel, never the whole page. */
export function DataTable({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className={`overflow-x-auto ${PANEL}`}>
      <table aria-label={label} className="w-full text-sm">
        {children}
      </table>
    </div>
  );
}

/** The header row's look: small capitals in grey, left-aligned. */
export const TABLE_HEAD =
  'border-b border-slate-200 text-left text-xs font-semibold tracking-wide text-slate-600 uppercase';

/** Nothing to show: a quiet panel that says why, and what to do. */
export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-panel border border-dashed border-slate-300 bg-white px-6 py-10 text-center text-sm text-slate-600">
      {children}
    </div>
  );
}

/**
 * A row of buttons that choose one value, like a <select> that shows every option. A group
 * with a name, and each button says whether it is pressed, so a screen reader hears both.
 */
export function FilterChips<V extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: V;
  options: readonly { value: V; label: string }[];
  onChange: (value: V) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((option) => {
        const pressed = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={pressed}
            onClick={() => {
              onChange(option.value);
            }}
            className={`min-h-9 rounded-full border px-3 py-1.5 text-sm transition-colors ${
              pressed
                ? 'border-brand-900 bg-brand-900 font-medium text-white'
                : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400'
            }`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

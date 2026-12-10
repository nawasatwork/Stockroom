// Small building blocks shared by every page. Plain elements styled with Tailwind; no
// component library.
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';
import { errorMessage } from '../lib/api-error.ts';

export function PageTitle({ children, subtitle }: { children: ReactNode; subtitle?: ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="text-2xl font-semibold tracking-tight">{children}</h1>
      {subtitle !== undefined && <p className="mt-1 text-slate-600">{subtitle}</p>}
    </div>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-lg border border-slate-200 bg-white p-6 ${className}`}>{children}</div>
  );
}

/** A narrow centred card, for the sign-in style pages. */
export function NarrowCard({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-md">{children}</div>;
}

const BUTTON_TONES = {
  primary: 'bg-indigo-600 text-white hover:bg-indigo-500 disabled:bg-indigo-300',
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
      className={`rounded-md px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed ${BUTTON_TONES[tone]} ${className}`}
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
    <Link
      className={`inline-block rounded-md px-4 py-2 text-center text-sm font-medium transition-colors ${BUTTON_TONES[tone]} ${className}`}
      {...props}
    />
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
        className="mt-1 block w-full rounded-md border border-slate-300 px-3 py-2 text-sm shadow-xs focus:border-indigo-500 focus:ring-2 focus:ring-indigo-200 focus:outline-none aria-invalid:border-rose-400"
        {...input}
      />
      {hint !== undefined && error === undefined && (
        <p className="mt-1 text-xs text-slate-500">{hint}</p>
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
      className={`rounded-md border px-4 py-3 text-sm ${NOTICE_TONES[tone]}`}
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
    <p className="flex items-center gap-3 text-sm text-slate-500">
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

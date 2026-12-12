// Small pieces shared by the catalogue and order pages.
import type { OrderStatus, ProductStatus } from '@stockroom/shared';
import type { ReactNode, SelectHTMLAttributes } from 'react';
import type { StockLevel } from '../lib/catalogue.ts';
import { ORDER_STATUS_LABELS } from '../lib/orders.ts';

const STATUS_STYLES: Record<ProductStatus, string> = {
  active: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  draft: 'bg-slate-100 text-slate-700 ring-slate-200',
  archived: 'bg-amber-50 text-amber-800 ring-amber-200',
};

export const STATUS_LABELS: Record<ProductStatus, string> = {
  active: 'Active',
  draft: 'Draft',
  archived: 'Archived',
};

export function StatusBadge({ status }: { status: ProductStatus }) {
  return <Badge className={STATUS_STYLES[status]}>{STATUS_LABELS[status]}</Badge>;
}

const ORDER_STATUS_STYLES: Record<OrderStatus, string> = {
  pending: 'bg-amber-50 text-amber-800 ring-amber-200',
  paid: 'bg-sky-50 text-sky-800 ring-sky-200',
  fulfilled: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  cancelled: 'bg-slate-100 text-slate-600 ring-slate-200',
  refunded: 'bg-rose-50 text-rose-800 ring-rose-200',
};

/** An order's status in words and colour (colour alone wouldn't do). */
export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  return <Badge className={ORDER_STATUS_STYLES[status]}>{ORDER_STATUS_LABELS[status]}</Badge>;
}

const STOCK_STYLES: Record<StockLevel, string> = {
  in: 'text-slate-700',
  low: 'text-amber-700',
  out: 'text-rose-700',
};

/** "12 available", with low and out of stock in colour and words (not colour alone). */
export function StockText({ available, level }: { available: number; level: StockLevel }) {
  return (
    <span className={STOCK_STYLES[level]}>
      {level === 'out' ? 'Out of stock' : `${String(available)} available`}
      {level === 'low' && ' (low)'}
    </span>
  );
}

function Badge({ children, className }: { children: ReactNode; className: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${className}`}
    >
      {children}
    </span>
  );
}

/** A labelled <select>, matching Field. */
export function SelectField({
  label,
  name,
  children,
  ...select
}: SelectHTMLAttributes<HTMLSelectElement> & { label: string; name: string }) {
  const id = `field-${name}`;
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-slate-700">
        {label}
      </label>
      <select
        id={id}
        name={name}
        className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm"
        {...select}
      >
        {children}
      </select>
    </div>
  );
}

/** A labelled <textarea>, matching Field. */
export function TextArea({
  label,
  name,
  error,
  hint,
  defaultValue,
}: {
  label: string;
  name: string;
  error?: string | undefined;
  hint?: string;
  defaultValue?: string;
}) {
  const id = `field-${name}`;
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-slate-700">
        {label}
      </label>
      <textarea
        id={id}
        name={name}
        rows={3}
        maxLength={5000}
        defaultValue={defaultValue}
        aria-invalid={error !== undefined}
        className="mt-1 block w-full rounded-md border border-slate-300 px-3 py-2 text-sm aria-invalid:border-rose-400"
      />
      {hint !== undefined && error === undefined && (
        <p className="mt-1 text-xs text-slate-500">{hint}</p>
      )}
      {error !== undefined && <p className="mt-1 text-xs text-rose-700">{error}</p>}
    </div>
  );
}

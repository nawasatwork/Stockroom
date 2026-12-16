// Helpers for the order pages: list filters in the URL, labels, and the lines of a new
// order. Kept apart from the components so they can be tested.
import {
  MAX_LINE_QUANTITY,
  MAX_ORDER_LINES,
  orderStatusSchema,
  type OrderLineRequest,
  type OrderSource,
  type OrderStatus,
  type Product,
  type Variant,
} from '@stockroom/shared';

export interface OrderFilters {
  q: string;
  status: OrderStatus | '';
}

/** The list filters from the page's URL; anything unrecognised is ignored. */
export function orderFiltersFromSearch(search: URLSearchParams): OrderFilters {
  const status = orderStatusSchema.safeParse(search.get('status'));
  return {
    q: (search.get('q') ?? '').trim().slice(0, 100),
    status: status.success ? status.data : '',
  };
}

/** The API query string for one page of the list. Empty filters are left out. */
export function ordersApiQuery(filters: OrderFilters, before?: number, limit = 25): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (filters.q !== '') params.set('q', filters.q);
  if (filters.status !== '') params.set('status', filters.status);
  if (before !== undefined) params.set('before', String(before));
  return params.toString();
}

export const ORDER_SOURCE_LABELS: Record<OrderSource, string> = {
  staff: 'Entered by staff',
  checkout: 'Placed online',
  api: 'Placed through the API',
};

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  pending: 'Awaiting payment',
  paid: 'Paid',
  fulfilled: 'Fulfilled',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

/** What the button for moving an order to each status says. */
export const TRANSITION_ACTIONS: Record<OrderStatus, string> = {
  pending: 'Reopen',
  paid: 'Mark paid',
  fulfilled: 'Mark fulfilled',
  cancelled: 'Cancel order',
  refunded: 'Refund order',
};

/** Cancelling and refunding can't be undone, so they ask first. */
export function isFinal(status: OrderStatus): boolean {
  return status === 'cancelled' || status === 'refunded';
}

/** "Stock is held until 19 Dec, 10:00" for a pending order; null otherwise. */
export function holdText(holdUntil: string | null, locale?: string): string | null {
  if (holdUntil === null) return null;
  const when = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(holdUntil));
  return `Stock is held until ${when}. Unpaid by then, the order is cancelled and its stock released.`;
}

// ---------------------------------------------------------------------------------------
// A new order's lines, before it is sent

/** One line of the order being entered, with what's needed to show it. */
export interface DraftLine {
  variantId: string;
  sku: string;
  label: string;
  unitPriceMinor: number;
  available: number;
  quantity: number;
}

/** "Mug" or "T-shirt (Red / L)". */
export function variantLabel(product: Pick<Product, 'name'>, variant: Pick<Variant, 'title'>) {
  return variant.title === '' ? product.name : `${product.name} (${variant.title})`;
}

/**
 * Adds one of a variant: a new line, or one more on its existing line (a variant appears
 * once per order). Unchanged at the line limit or the per-line maximum.
 */
export function addToDraft(lines: DraftLine[], product: Product, variant: Variant): DraftLine[] {
  const existing = lines.find((line) => line.variantId === variant.id);
  if (existing !== undefined) {
    return setDraftQuantity(lines, variant.id, existing.quantity + 1);
  }
  if (lines.length >= MAX_ORDER_LINES) return lines;
  return [
    ...lines,
    {
      variantId: variant.id,
      sku: variant.sku,
      label: variantLabel(product, variant),
      unitPriceMinor: variant.priceMinor,
      available: variant.available,
      quantity: 1,
    },
  ];
}

/** Sets a line's quantity, kept between 1 and the per-line maximum. */
export function setDraftQuantity(
  lines: DraftLine[],
  variantId: string,
  quantity: number,
): DraftLine[] {
  const clamped = Number.isFinite(quantity)
    ? Math.min(MAX_LINE_QUANTITY, Math.max(1, Math.trunc(quantity)))
    : 1;
  return lines.map((line) =>
    line.variantId === variantId ? { ...line, quantity: clamped } : line,
  );
}

export function removeFromDraft(lines: DraftLine[], variantId: string): DraftLine[] {
  return lines.filter((line) => line.variantId !== variantId);
}

/** The total the API will charge, from the prices shown. */
export function draftTotal(lines: DraftLine[]): number {
  return lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0);
}

export function draftRequestLines(lines: DraftLine[]): OrderLineRequest[] {
  return lines.map(({ variantId, quantity }) => ({ variantId, quantity }));
}

/**
 * Field errors from the API ("lines.1.quantity": "Only 2 available") by variant id, so
 * each message can be shown on its line.
 */
export function lineErrors(
  lines: readonly { variantId: string }[],
  errors: Record<string, string>,
): Record<string, string> {
  const byVariant: Record<string, string> = {};
  for (const [path, message] of Object.entries(errors)) {
    const index = /^lines\.(\d+)\./.exec(path)?.[1];
    const line = index === undefined ? undefined : lines[Number(index)];
    if (line !== undefined) byVariant[line.variantId] ??= message;
  }
  return byVariant;
}

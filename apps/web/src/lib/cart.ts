// A visitor's cart on the public shop. It lives in localStorage, one per shop, so it
// survives a reload and needs no account (M2 design note). It holds what was shown when an
// item was added; the API decides the real prices and stock at checkout.
import {
  CHECKOUT_MAX_LINE_QUANTITY,
  MAX_ORDER_LINES,
  type ShopProduct,
  type ShopVariant,
} from '@stockroom/shared';
import { useCallback, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { variantLabel } from './orders.ts';

const cartLineSchema = z.object({
  variantId: z.string().regex(/^[0-9a-f]{24}$/),
  label: z.string().max(400),
  unitPriceMinor: z.int().min(0),
  quantity: z.int().min(1).max(CHECKOUT_MAX_LINE_QUANTITY),
});
export type CartLine = z.infer<typeof cartLineSchema>;

/**
 * The stored cart, or empty. Anything that doesn't parse (an old format, a hand-edited
 * value) is dropped rather than breaking the page.
 */
export function parseCart(raw: string | null): CartLine[] {
  if (raw === null) return [];
  try {
    const parsed = z.array(z.unknown()).safeParse(JSON.parse(raw));
    if (!parsed.success) return [];
    return parsed.data
      .flatMap((line) => {
        const ok = cartLineSchema.safeParse(line);
        return ok.success ? [ok.data] : [];
      })
      .slice(0, MAX_ORDER_LINES);
  } catch {
    return [];
  }
}

/**
 * Adds `quantity` of a variant: a new line, or more on its existing line. Each line stops
 * at the checkout's maximum, and a new line isn't added past the line limit.
 */
export function addToCart(
  lines: CartLine[],
  product: Pick<ShopProduct, 'name'>,
  variant: Pick<ShopVariant, 'id' | 'title' | 'priceMinor'>,
  quantity = 1,
): CartLine[] {
  const existing = lines.find((line) => line.variantId === variant.id);
  if (existing !== undefined) {
    return setCartQuantity(lines, variant.id, existing.quantity + quantity);
  }
  if (lines.length >= MAX_ORDER_LINES) return lines;
  return [
    ...lines,
    {
      variantId: variant.id,
      label: variantLabel(product, variant),
      unitPriceMinor: variant.priceMinor,
      quantity: clampQuantity(quantity),
    },
  ];
}

export function setCartQuantity(
  lines: CartLine[],
  variantId: string,
  quantity: number,
): CartLine[] {
  return lines.map((line) =>
    line.variantId === variantId ? { ...line, quantity: clampQuantity(quantity) } : line,
  );
}

export function removeFromCart(lines: CartLine[], variantId: string): CartLine[] {
  return lines.filter((line) => line.variantId !== variantId);
}

export function cartCount(lines: CartLine[]): number {
  return lines.reduce((sum, line) => sum + line.quantity, 0);
}

/** The total from the prices shown when the items were added. */
export function cartTotal(lines: CartLine[]): number {
  return lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0);
}

function clampQuantity(quantity: number): number {
  return Number.isFinite(quantity)
    ? Math.min(CHECKOUT_MAX_LINE_QUANTITY, Math.max(1, Math.trunc(quantity)))
    : 1;
}

// ---------------------------------------------------------------------------------------
// The stored cart, shared by every component (and tab) showing it

export function cartKey(slug: string): string {
  return `stockroom:cart:${slug}`;
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab changed the cart.
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

// useSyncExternalStore needs the same array back while nothing changed.
const snapshots = new Map<string, { raw: string | null; lines: CartLine[] }>();

function readCart(slug: string): CartLine[] {
  const raw = localStorage.getItem(cartKey(slug));
  const cached = snapshots.get(slug);
  if (cached?.raw === raw) return cached.lines;
  const lines = parseCart(raw);
  snapshots.set(slug, { raw, lines });
  return lines;
}

/** The shop's cart and a way to change it; every user of the hook sees each change. */
export function useCart(slug: string) {
  const lines = useSyncExternalStore(subscribe, () => readCart(slug));
  const update = useCallback(
    (change: (current: CartLine[]) => CartLine[]) => {
      const next = change(readCart(slug));
      if (next.length === 0) localStorage.removeItem(cartKey(slug));
      else localStorage.setItem(cartKey(slug), JSON.stringify(next));
      for (const listener of listeners) listener();
    },
    [slug],
  );
  return { lines, update };
}

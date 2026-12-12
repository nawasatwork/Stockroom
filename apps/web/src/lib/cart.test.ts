import { CHECKOUT_MAX_LINE_QUANTITY, MAX_ORDER_LINES } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import {
  addToCart,
  cartCount,
  cartTotal,
  parseCart,
  removeFromCart,
  setCartQuantity,
  type CartLine,
} from './cart.ts';

const id = (n: number) => n.toString(16).padStart(24, '0');
const mug = { id: id(1), title: '', priceMinor: 1250 };
const tee = { id: id(2), title: 'Red / L', priceMinor: 2000 };

describe('the shop cart', () => {
  it('adds lines, and adds to an existing line instead of repeating it', () => {
    let lines = addToCart([], { name: 'Mug' }, mug);
    lines = addToCart(lines, { name: 'Tee' }, tee, 2);
    lines = addToCart(lines, { name: 'Mug' }, mug);
    expect(lines).toEqual([
      { variantId: mug.id, label: 'Mug', unitPriceMinor: 1250, quantity: 2 },
      { variantId: tee.id, label: 'Tee (Red / L)', unitPriceMinor: 2000, quantity: 2 },
    ]);
    expect(cartCount(lines)).toBe(4);
    expect(cartTotal(lines)).toBe(6500);
    expect(removeFromCart(lines, mug.id).map((l) => l.label)).toEqual(['Tee (Red / L)']);
  });

  it("keeps quantities within the checkout's limits", () => {
    const lines = addToCart([], { name: 'Mug' }, mug, 50);
    expect(lines[0]?.quantity).toBe(CHECKOUT_MAX_LINE_QUANTITY);
    expect(setCartQuantity(lines, mug.id, 0)[0]?.quantity).toBe(1);
    expect(setCartQuantity(lines, mug.id, Number.NaN)[0]?.quantity).toBe(1);
    expect(setCartQuantity(lines, mug.id, 3.7)[0]?.quantity).toBe(3);

    const full: CartLine[] = Array.from({ length: MAX_ORDER_LINES }, (_, n) => ({
      variantId: id(n + 10),
      label: 'x',
      unitPriceMinor: 1,
      quantity: 1,
    }));
    expect(addToCart(full, { name: 'Mug' }, mug)).toBe(full);
  });

  it('reads back what it stored, and drops anything it does not recognise', () => {
    const lines = addToCart([], { name: 'Mug' }, mug, 2);
    expect(parseCart(JSON.stringify(lines))).toEqual(lines);
    expect(parseCart(null)).toEqual([]);
    expect(parseCart('not json')).toEqual([]);
    expect(parseCart('{"a":1}')).toEqual([]);
    expect(parseCart(JSON.stringify([...lines, { variantId: 'bad', quantity: 99 }]))).toEqual(
      lines,
    );
  });
});

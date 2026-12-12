import { describe, expect, it } from 'vitest';
import { LOW_STOCK } from './catalogue.ts';
import {
  CHECKOUT_MAX_LINE_QUANTITY,
  availabilityOf,
  checkoutRequestSchema,
  maskEmail,
} from './shop.ts';

const variantId = 'a'.repeat(24);

describe('the public shop', () => {
  it('shows exact stock only when it is low', () => {
    expect(availabilityOf(0)).toEqual({ state: 'sold_out' });
    expect(availabilityOf(-1)).toEqual({ state: 'sold_out' });
    expect(availabilityOf(1)).toEqual({ state: 'low', left: 1 });
    expect(availabilityOf(LOW_STOCK)).toEqual({ state: 'low', left: LOW_STOCK });
    expect(availabilityOf(LOW_STOCK + 1)).toEqual({ state: 'in_stock' });
  });

  it('requires an email and caps each line at checkout', () => {
    const customer = { name: 'Ada', email: ' Ada@Example.com ' };
    const ok = checkoutRequestSchema.parse({
      customer,
      lines: [{ variantId, quantity: CHECKOUT_MAX_LINE_QUANTITY }],
    });
    expect(ok.customer.email).toBe('ada@example.com');

    expect(
      checkoutRequestSchema.safeParse({
        customer,
        lines: [{ variantId, quantity: CHECKOUT_MAX_LINE_QUANTITY + 1 }],
      }).success,
    ).toBe(false);
    expect(
      checkoutRequestSchema.safeParse({
        customer: { name: 'Ada' },
        lines: [{ variantId, quantity: 1 }],
      }).success,
    ).toBe(false);
  });

  it('masks an email down to its first letter and domain', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j•••@example.com');
    expect(maskEmail('a@b.co')).toBe('a•••@b.co');
    expect(maskEmail('broken')).toBe('•••');
  });
});

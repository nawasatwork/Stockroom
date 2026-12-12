import { describe, expect, it } from 'vitest';
import {
  allowedTransitions,
  createOrderRequestSchema,
  findTransition,
  orderStatusSchema,
} from './orders.ts';

describe('the order state machine (ADR 0017)', () => {
  it('allows exactly the five transitions in the table', () => {
    const allowed = orderStatusSchema.options.flatMap((from) =>
      orderStatusSchema.options.flatMap((to) =>
        findTransition(from, to) === undefined ? [] : [`${from}→${to}`],
      ),
    );
    expect(allowed).toEqual([
      'pending→paid',
      'pending→cancelled',
      'paid→fulfilled',
      'paid→refunded',
      'fulfilled→refunded',
    ]);
  });

  it('gives staff the daily work and owners and admins the money decisions', () => {
    expect(allowedTransitions('pending', 'staff')).toEqual(['paid']);
    expect(allowedTransitions('pending', 'admin')).toEqual(['paid', 'cancelled']);
    expect(allowedTransitions('paid', 'staff')).toEqual(['fulfilled']);
    expect(allowedTransitions('paid', 'owner')).toEqual(['fulfilled', 'refunded']);
    expect(allowedTransitions('fulfilled', 'staff')).toEqual([]);
    expect(allowedTransitions('cancelled', 'owner')).toEqual([]);
    expect(allowedTransitions('refunded', 'owner')).toEqual([]);
  });
});

describe('createOrderRequestSchema', () => {
  const variantId = 'a'.repeat(24);

  it('takes a staff order without an email, and normalises one that is given', () => {
    expect(
      createOrderRequestSchema.parse({
        customer: { name: ' Ann ' },
        lines: [{ variantId, quantity: 2 }],
      }),
    ).toEqual({ customer: { name: 'Ann' }, lines: [{ variantId, quantity: 2 }] });
    expect(
      createOrderRequestSchema.parse({
        customer: { name: 'Ann', email: ' Ann@Example.COM ' },
        lines: [{ variantId, quantity: 1 }],
      }).customer.email,
    ).toBe('ann@example.com');
  });

  it('refuses empty orders, zero quantities and the same variant twice', () => {
    const customer = { name: 'Ann' };
    expect(createOrderRequestSchema.safeParse({ customer, lines: [] }).success).toBe(false);
    expect(
      createOrderRequestSchema.safeParse({ customer, lines: [{ variantId, quantity: 0 }] }).success,
    ).toBe(false);
    expect(
      createOrderRequestSchema.safeParse({
        customer,
        lines: [
          { variantId, quantity: 1 },
          { variantId, quantity: 2 },
        ],
      }).success,
    ).toBe(false);
  });
});

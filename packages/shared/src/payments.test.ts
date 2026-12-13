import { describe, expect, it } from 'vitest';
import { HOLD_MINUTES } from './orders.ts';
import { PAYMENT_WINDOW_MINUTES, belowMinimumCharge } from './payments.ts';

describe('online payments', () => {
  it("checks Stripe's minimum charge where it is known, and leaves the rest to the provider", () => {
    expect(belowMinimumCharge('USD', 49)).toBe(true);
    expect(belowMinimumCharge('USD', 50)).toBe(false);
    expect(belowMinimumCharge('GBP', 30)).toBe(false);
    expect(belowMinimumCharge('AED', 199)).toBe(true);
    // Zero-decimal: 50 yen is 50 minor units.
    expect(belowMinimumCharge('JPY', 49)).toBe(true);
    // Not in Stripe's table: no local check.
    expect(belowMinimumCharge('PKR', 1)).toBe(false);
    expect(belowMinimumCharge('KWD', 1)).toBe(false);
  });

  it('closes the payment window before the hold ends (ADR 0021)', () => {
    expect(HOLD_MINUTES.checkout - PAYMENT_WINDOW_MINUTES).toBeGreaterThanOrEqual(10);
  });
});

import { describe, expect, it } from 'vitest';
import {
  CURRENCIES,
  currencySchema,
  formatMoney,
  MAX_MONEY_MINOR,
  moneyMinorSchema,
  parseMoney,
  toDecimalString,
  type Currency,
} from './money.ts';

const minor = (text: string, currency: Currency) => {
  const result = parseMoney(text, currency);
  if (!result.ok) throw new Error(result.error);
  return result.minor;
};

describe('parseMoney', () => {
  it('reads amounts exactly, without floating point', () => {
    expect(minor('19.99', 'USD')).toBe(1999);
    // 19.99 * 100 is 1998.9999999999998 in floating point.
    expect(minor('1.005', 'KWD')).toBe(1005);
    expect(minor('0.1', 'USD')).toBe(10);
    expect(minor('12', 'USD')).toBe(1200);
    expect(minor('12.', 'USD')).toBe(1200);
    expect(minor('  7.5 ', 'EUR')).toBe(750);
    expect(minor('1500', 'JPY')).toBe(1500);
    expect(minor('0', 'USD')).toBe(0);
    expect(minor('007.10', 'USD')).toBe(710);
  });

  it('refuses rather than rounds', () => {
    for (const text of [
      '19.999',
      '-1',
      '+1',
      '1e3',
      '1,000',
      '1 000',
      '',
      '.5',
      'abc',
      '1.2.3',
      '１２',
    ]) {
      expect(parseMoney(text, 'USD').ok, text).toBe(false);
    }
    expect(parseMoney('1.5', 'JPY')).toEqual({ ok: false, error: 'JPY has no decimal places' });
    expect(parseMoney('1.2345', 'KWD')).toEqual({
      ok: false,
      error: 'KWD has 3 decimal places at most',
    });
  });

  it('refuses amounts over the cap, however many digits', () => {
    expect(minor('10000000000.00', 'USD')).toBe(MAX_MONEY_MINOR);
    expect(parseMoney('10000000000.01', 'USD').ok).toBe(false);
    expect(parseMoney('9'.repeat(40), 'USD').ok).toBe(false);
  });
});

describe('toDecimalString and formatMoney', () => {
  it('writes minor units back as decimals', () => {
    expect(toDecimalString(1999, 'USD')).toBe('19.99');
    expect(toDecimalString(5, 'USD')).toBe('0.05');
    expect(toDecimalString(0, 'USD')).toBe('0.00');
    expect(toDecimalString(1005, 'KWD')).toBe('1.005');
    expect(toDecimalString(1500, 'JPY')).toBe('1500');
    expect(() => toDecimalString(1.5, 'USD')).toThrow(RangeError);
    expect(() => toDecimalString(-1, 'USD')).toThrow(RangeError);
  });

  it('round-trips every amount through text', () => {
    const samples = [0, 1, 9, 10, 99, 100, 101, 1999, 123_456_789, MAX_MONEY_MINOR];
    for (const currency of CURRENCIES) {
      for (const amount of samples) {
        expect(minor(toDecimalString(amount, currency), currency)).toBe(amount);
      }
    }
  });

  it('formats for display, exactly', () => {
    expect(formatMoney(1999, 'USD', 'en-US')).toBe('$19.99');
    expect(formatMoney(123_456_750, 'INR', 'en-IN')).toBe('₹12,34,567.50');
    expect(formatMoney(1500, 'JPY', 'en-US')).toBe('¥1,500');
    // Intl puts a non-breaking space between the code and the amount.
    expect(formatMoney(MAX_MONEY_MINOR, 'KWD', 'en-US')).toBe('KWD\u00a01,000,000,000.000');
  });
});

describe('schemas', () => {
  it('accepts only supported currencies and whole, bounded amounts', () => {
    expect(currencySchema.safeParse('USD').success).toBe(true);
    expect(currencySchema.safeParse('usd').success).toBe(false);
    expect(currencySchema.safeParse('XYZ').success).toBe(false);
    expect(moneyMinorSchema.safeParse(1999).success).toBe(true);
    expect(moneyMinorSchema.safeParse(19.99).success).toBe(false);
    expect(moneyMinorSchema.safeParse(-1).success).toBe(false);
    expect(moneyMinorSchema.safeParse(MAX_MONEY_MINOR + 1).success).toBe(false);
  });
});

// Money as integers in the currency's minor unit, one currency per shop (ADR 0015).
//
// No floating point anywhere: parsing works on the typed digits, and formatting hands
// Intl a decimal *string*, which it formats exactly.
import { z } from 'zod';

/**
 * Supported currencies and their ISO 4217 exponent (digits after the decimal point).
 * Explicit rather than asked of Intl, whose CLDR display rules differ from ISO 4217 for
 * some currencies and can vary with the ICU version (ADR 0015). Add one line and a test.
 */
export const CURRENCY_EXPONENTS = {
  USD: 2,
  EUR: 2,
  GBP: 2,
  INR: 2,
  PKR: 2,
  AED: 2,
  SGD: 2,
  AUD: 2,
  CAD: 2,
  JPY: 0,
  KWD: 3,
} as const;

export type Currency = keyof typeof CURRENCY_EXPONENTS;

export const CURRENCIES = Object.keys(CURRENCY_EXPONENTS) as [Currency, ...Currency[]];

export const currencySchema = z.enum(CURRENCIES);

/** The largest amount accepted anywhere: 10^12 minor units (ten billion dollars). */
export const MAX_MONEY_MINOR = 1_000_000_000_000;

/** An amount in minor units: a whole number from 0 to MAX_MONEY_MINOR. */
export const moneyMinorSchema = z.int().min(0).max(MAX_MONEY_MINOR);

export function currencyExponent(currency: Currency): number {
  return CURRENCY_EXPONENTS[currency];
}

export type ParseMoneyResult = { ok: true; minor: number } | { ok: false; error: string };

/**
 * Converts what someone typed ("19.99") into minor units (1999). Strict on purpose:
 * only digits and at most one decimal point. A sign, an exponent, a thousands separator
 * or more decimals than the currency has is an error to show, never something to round.
 */
export function parseMoney(text: string, currency: Currency): ParseMoneyResult {
  const exponent = currencyExponent(currency);
  const match = /^(\d+)(?:\.(\d*))?$/.exec(text.trim());
  if (match === null) {
    return {
      ok: false,
      error: exponent === 0 ? 'Enter a whole number' : 'Enter an amount like 19.99',
    };
  }
  const whole = match[1] ?? '';
  const fraction = match[2] ?? '';
  if (fraction.length > exponent) {
    return {
      ok: false,
      error:
        exponent === 0
          ? `${currency} has no decimal places`
          : `${currency} has ${String(exponent)} decimal places at most`,
    };
  }
  // Long strings would lose precision in Number; anything this long is over the cap anyway.
  const digits = (whole + fraction.padEnd(exponent, '0')).replace(/^0+(?=\d)/, '');
  if (digits.length > String(MAX_MONEY_MINOR).length) return { ok: false, error: 'Too large' };
  const minor = Number(digits);
  if (minor > MAX_MONEY_MINOR) return { ok: false, error: 'Too large' };
  return { ok: true, minor };
}

/** Minor units as a plain decimal string ("19.99"): for form fields and for formatting. */
export function toDecimalString(minor: number, currency: Currency): `${number}` {
  if (!Number.isSafeInteger(minor) || minor < 0) {
    throw new RangeError(`Not an amount in minor units: ${String(minor)}`);
  }
  const exponent = currencyExponent(currency);
  if (exponent === 0) return `${minor}`;
  const digits = String(minor).padStart(exponent + 1, '0');
  return `${Number(digits.slice(0, -exponent))}.${digits.slice(-exponent)}` as `${number}`;
}

/** For display only: "$19.99", "₹12,34,567.50", "￥1,500". */
export function formatMoney(minor: number, currency: Currency, locale?: string): string {
  const exponent = currencyExponent(currency);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  }).format(toDecimalString(minor, currency));
}

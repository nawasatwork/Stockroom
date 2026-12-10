# ADR 0015: Money as integer minor units, one currency per shop

- **Status:** Accepted (2026-12-11)
- **Date:** 2026-12-10

## Context

Prices, order lines and totals must be exact. JavaScript numbers are binary floating point: `0.1 + 0.2` is `0.30000000000000004`, and a price typed as `19.99` and multiplied by 100 gives `1998.9999999999998`. A shop that sums a thousand orders in floats will eventually be a cent out, and payment providers (Stripe in M3) want integer amounts anyway.

Currencies don't all have two decimals: the yen has none, the Kuwaiti dinar has three.

## Decision

1. **Amounts are integers in the currency's minor unit** (cents, paise, fils): `priceMinor: 1999` means 19.99 in a two-decimal currency. Fields that hold money end in `Minor`. Every stored or received amount is checked with `Number.isSafeInteger` and a range (0 to 10^12 minor units), so it is exact in a JavaScript number and in MongoDB's double.
2. **One currency per shop**, an ISO 4217 code on the organisation. Every product, order and total in a shop is in that currency, so amounts never mix. The currency is chosen when the shop is created and can change only while the shop has no products (`CURRENCY_LOCKED` after that); existing shops are set to `USD`.
3. **Supported currencies are an explicit list in `packages/shared`**, each with its ISO 4217 exponent (for example `USD: 2`, `JPY: 0`, `KWD: 3`, `INR: 2`, `PKR: 2`). An explicit table, rather than asking `Intl` for the number of decimals: `Intl` follows CLDR display rules, which differ from ISO 4217 for some currencies, and the browser and Node could ship different ICU versions. The list starts small and is checked against Stripe's supported currencies in M3.
4. **Conversion happens only at the edges, in shared helpers:**
   - `parseMoney("19.99", "USD") → 1999`: string handling, never `parseFloat` and multiply. Too many decimals, signs, exponents or separators are a validation error, not rounded.
   - `formatMoney(1999, "USD", locale)` → `"$19.99"` with `Intl.NumberFormat` (display only).
   - Arithmetic is integer addition and multiplication (`unitPriceMinor * quantity`); M2 has no division (no tax, no discounts), so there is no rounding to decide yet. When division arrives (M3 refunds, later taxes), its rounding rule gets its own decision.
5. **Order lines snapshot the price** at the moment of the order. Changing a product's price never changes existing orders.

## Alternatives considered

- **`Decimal128` in MongoDB, a decimal library in JavaScript.** Exact, but needs a dependency, conversions on every read and write, and care in the dashboard. Integers are exact for every amount a small shop will see.
- **Floats with rounding at the end.** The classic bug source; ruled out.
- **Strings ("19.99").** Exact to store, but every calculation needs parsing; integers are simpler.
- **A money library (Dinero.js and similar).** Useful for allocation and rounding rules M2 doesn't need. Can be added if taxes and discounts arrive.

## Consequences

- Every money field in the API and shared schemas is an integer with a `Minor` suffix; the dashboard never does arithmetic on displayed strings.
- Adding a currency means adding one line to the table and a test.
- A shop that wants a second currency is out of scope until a later milestone.

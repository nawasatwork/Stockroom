# M2 notes: catalogue, inventory and orders

Raw notes for a blog post, collected while building. The structure for each problem: symptom, cause, fix, lesson.

## Money without floating point

`19.99 * 100` is `1998.9999999999998` in JavaScript, so the obvious way to turn a typed price into cents is wrong. `parseMoney` never multiplies: it splits the text at the decimal point, pads the fraction to the currency's number of decimals, and reads the digits as one integer ("19" + "99" → 1999). Anything it can't read exactly (a sign, an exponent, a thousands separator, a third decimal in dollars) is an error to show, never something to round.

Formatting has the same trap in reverse: `minor / 100` brings floats back. `Intl.NumberFormat.format` also accepts a decimal _string_ and formats it exactly, so `formatMoney` builds "19.99" from the integer and hands Intl the string. A test round-trips amounts up to the cap through text for every supported currency.

The number of decimals per currency is a table in the shared package, not asked of `Intl`: Intl follows CLDR's display rules, which differ from ISO 4217's minor units for a few currencies, and the browser and Node can ship different ICU versions.

A small surprise in the tests: Intl writes "KWD 1,000…" with a non-breaking space after the code, so the expected string needs `\u00a0`.

// The shop's currency (ADR 0015): one of the supported codes, named in the user's language.
import { CURRENCIES, type Currency } from '@stockroom/shared';

const names = new Intl.DisplayNames(undefined, { type: 'currency' });

export function CurrencySelect({
  defaultValue = 'USD',
  disabled,
  hint,
}: {
  defaultValue?: Currency;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <div>
      <label htmlFor="field-currency" className="block text-sm font-medium text-slate-700">
        Currency
      </label>
      <select
        id="field-currency"
        name="currency"
        defaultValue={defaultValue}
        disabled={disabled}
        className="mt-1 block w-full rounded-control border border-slate-300 bg-white px-3 py-2 text-sm"
      >
        {CURRENCIES.map((code) => (
          <option key={code} value={code}>
            {code} ({names.of(code) ?? code})
          </option>
        ))}
      </select>
      {hint !== undefined && <p className="mt-1 text-xs text-slate-600">{hint}</p>}
    </div>
  );
}

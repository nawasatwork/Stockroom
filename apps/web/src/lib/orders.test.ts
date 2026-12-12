import { MAX_LINE_QUANTITY, type AuditEvent, type Product, type Variant } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import { describe as describeEvent } from '../pages/org/audit-page.tsx';
import {
  addToDraft,
  draftRequestLines,
  draftTotal,
  lineErrors,
  orderFiltersFromSearch,
  ordersApiQuery,
  removeFromDraft,
  setDraftQuantity,
  variantLabel,
} from './orders.ts';

function variant(id: string, changes: Partial<Variant> = {}): Variant {
  return {
    id,
    productId: 'p',
    sku: id.toUpperCase(),
    title: '',
    priceMinor: 1000,
    onHand: 5,
    reserved: 0,
    available: 5,
    position: 0,
    archived: false,
    ...changes,
  };
}

const at = '2026-12-12T10:00:00.000Z';
const mug: Product = {
  id: 'p',
  name: 'Mug',
  description: '',
  status: 'active',
  variants: [],
  images: [],
  createdAt: at,
  updatedAt: at,
};

describe('order list filters', () => {
  it('reads status and search from the URL and ignores what it does not know', () => {
    expect(orderFiltersFromSearch(new URLSearchParams('status=paid&q=%231042'))).toEqual({
      status: 'paid',
      q: '#1042',
    });
    expect(orderFiltersFromSearch(new URLSearchParams('status=lost'))).toEqual({
      status: '',
      q: '',
    });
  });

  it('builds the API query with only what is set', () => {
    expect(ordersApiQuery({ q: '', status: '' })).toBe('limit=25');
    expect(ordersApiQuery({ q: 'ann@', status: 'pending' }, 1042)).toBe(
      'limit=25&q=ann%40&status=pending&before=1042',
    );
  });
});

describe('a new order being entered', () => {
  it('adds a variant once and counts up when added again', () => {
    let lines = addToDraft([], mug, variant('a', { title: 'Red' }));
    lines = addToDraft(lines, mug, variant('a', { title: 'Red' }));
    lines = addToDraft(lines, mug, variant('b', { priceMinor: 250 }));
    expect(lines.map((l) => [l.label, l.quantity])).toEqual([
      ['Mug (Red)', 2],
      ['Mug', 1],
    ]);
    expect(draftTotal(lines)).toBe(2 * 1000 + 250);
    expect(draftRequestLines(lines)).toEqual([
      { variantId: 'a', quantity: 2 },
      { variantId: 'b', quantity: 1 },
    ]);
  });

  it('keeps quantities between 1 and the per-line maximum, and removes lines', () => {
    const lines = addToDraft([], mug, variant('a'));
    expect(setDraftQuantity(lines, 'a', 0)[0]?.quantity).toBe(1);
    expect(setDraftQuantity(lines, 'a', Number.NaN)[0]?.quantity).toBe(1);
    expect(setDraftQuantity(lines, 'a', 2.7)[0]?.quantity).toBe(2);
    expect(setDraftQuantity(lines, 'a', 5000)[0]?.quantity).toBe(MAX_LINE_QUANTITY);
    expect(removeFromDraft(lines, 'a')).toEqual([]);
  });

  it('stops at 20 lines', () => {
    let lines = addToDraft([], mug, variant('v0'));
    for (let i = 1; i < 25; i += 1) lines = addToDraft(lines, mug, variant(`v${String(i)}`));
    expect(lines).toHaveLength(20);
  });

  it("puts the API's per-line errors on the right lines", () => {
    const lines = addToDraft(addToDraft([], mug, variant('a')), mug, variant('b'));
    expect(
      lineErrors(lines, {
        'lines.1.quantity': 'Only 2 available',
        'customer.name': 'Required',
        'lines.7.quantity': 'No such line',
      }),
    ).toEqual({ b: 'Only 2 available' });
  });

  it('labels variants with their title when they have one', () => {
    expect(variantLabel(mug, { title: '' })).toBe('Mug');
    expect(variantLabel(mug, { title: 'Blue / L' })).toBe('Mug (Blue / L)');
  });
});

describe('order events in the audit log', () => {
  const event = (action: string, meta: Record<string, unknown>): AuditEvent => ({
    id: '1',
    action,
    actor: null,
    targetType: 'order',
    targetId: 'o',
    meta,
    ip: '',
    at,
  });

  it('reads as sentences', () => {
    expect(describeEvent(event('order.placed', { number: 1001 }))).toBe('placed order #1001');
    expect(
      describeEvent(
        event('order.status_changed', {
          number: 1001,
          from: 'pending',
          to: 'paid',
          reason: 'Cash',
        }),
      ),
    ).toBe('changed order #1001 from awaiting payment to paid (Cash)');
  });
});

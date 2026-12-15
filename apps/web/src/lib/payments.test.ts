import type { Order } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import {
  appPath,
  orderActions,
  refundAction,
  rememberCheckout,
  rememberedCheckout,
  timeLeft,
} from './payments.ts';

/** A Storage in memory, like localStorage. */
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => {
      data.clear();
    },
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function order(
  status: Order['status'],
  payment: NonNullable<Order['payment']>['status'] | null = null,
): Pick<Order, 'status' | 'payment'> {
  return {
    status,
    payment:
      payment === null
        ? null
        : {
            provider: 'simulated',
            status: payment,
            sessionId: 's',
            paymentId: 'p',
            refundId: null,
          },
  };
}

describe('what staff may do with an order', () => {
  it('offers the table as it is for orders not paid online', () => {
    expect(orderActions(order('pending'), 'owner')).toEqual(['paid', 'cancelled']);
  });

  it("never offers 'Mark paid' for an order paid online", () => {
    expect(orderActions(order('pending', 'open'), 'owner')).toEqual(['cancelled']);
  });

  it('offers no refund while one is on its way, and a retry after one failed', () => {
    expect(orderActions(order('paid', 'refund_pending'), 'owner')).toEqual(['fulfilled']);
    expect(orderActions(order('paid', 'refund_failed'), 'owner')).toContain('refunded');
    expect(refundAction(order('paid', 'refund_failed'))).toBe('Retry refund');
    expect(refundAction(order('paid', 'paid'))).toBe('Refund payment');
    expect(refundAction(order('paid'))).toBe('Refund order');
  });

  it('keeps refunds for owners and admins', () => {
    expect(orderActions(order('fulfilled', 'paid'), 'staff')).toEqual([]);
  });
});

describe('the checkout token across the payment page', () => {
  it('comes back in the same shop for a day, then is forgotten', () => {
    const storage = memoryStorage();
    rememberCheckout('acme', 'tok-1', storage, 0);
    expect(rememberedCheckout('acme', storage, 1000)).toBe('tok-1');
    expect(rememberedCheckout('other', storage, 1000)).toBeNull();
    expect(rememberedCheckout('acme', storage, 25 * 60 * 60 * 1000)).toBeNull();
    expect(storage.length).toBe(0);
  });

  it('ignores anything that is not what it saved', () => {
    const storage = memoryStorage();
    storage.setItem('stockroom:checkout:acme', 'not json');
    expect(rememberedCheckout('acme', storage)).toBeNull();
    storage.setItem('stockroom:checkout:acme', JSON.stringify({ token: 5, at: 0 }));
    expect(rememberedCheckout('acme', storage)).toBeNull();
  });
});

describe('following the payment page back', () => {
  it('stays inside the app', () => {
    const origin = 'https://stockroom.example';
    expect(appPath('https://stockroom.example/shop/acme/order/return', origin)).toBe(
      '/shop/acme/order/return',
    );
    expect(appPath('https://evil.example/shop/acme', origin)).toBeNull();
    expect(appPath('javascript:alert(1)', origin)).toBeNull();
  });

  it('counts down the payment window', () => {
    expect(timeLeft('1970-01-01T00:30:00.000Z', 0)).toBe('30:00');
    expect(timeLeft('1970-01-01T00:00:05.000Z', 0)).toBe('0:05');
    expect(timeLeft('1970-01-01T00:00:00.000Z', 60_000)).toBe('0:00');
  });
});

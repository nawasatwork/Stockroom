import { describe, expect, it } from 'vitest';
import { maskCustomer } from './demo.ts';

describe('maskCustomer (ADR 0030)', () => {
  it('keeps initials and drops the email', () => {
    expect(maskCustomer({ name: 'Priya Shah', email: 'priya@shop.example' })).toEqual({
      name: 'P. S.',
      email: null,
    });
  });

  it('says no more for a long name', () => {
    expect(maskCustomer({ name: 'ann  bea carla dora emma', email: null }).name).toBe('A. B. C.');
  });

  it('keeps whole characters, not halves of them', () => {
    expect(maskCustomer({ name: 'ölaf 🦊fox', email: null }).name).toBe('Ö. 🦊.');
  });

  it('never returns an empty name', () => {
    expect(maskCustomer({ name: '   ', email: null }).name).toBe('Customer');
  });
});

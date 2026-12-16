import { describe, expect, it } from 'vitest';
import { createBlockList } from './block-list.ts';

describe('createBlockList', () => {
  it('blocks until the time is over, then forgets', () => {
    let now = 1000;
    const list = createBlockList<string>({ now: () => now });
    expect(list.get('a')).toBeUndefined();
    list.add('a', 500, 'why');
    now = 1499;
    expect(list.get('a')).toEqual({ resetInMs: 1, note: 'why' });
    expect(list.get('b')).toBeUndefined();
    now = 1500;
    expect(list.get('a')).toBeUndefined();
  });

  it('holds only so many, and drops the oldest', () => {
    const list = createBlockList<null>({ max: 2 });
    for (const key of ['a', 'b', 'c']) list.add(key, 1000, null);
    expect(list.get('a')).toBeUndefined();
    expect(list.get('b')).toBeDefined();
    expect(list.get('c')).toBeDefined();
  });
});

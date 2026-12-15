import { describe, expect, it, vi } from 'vitest';
import {
  AddressNotAllowedError,
  isPublicAddress,
  publicOnlyLookup,
  resolvePublic,
  type Resolver,
} from './public-address.ts';

describe('isPublicAddress', () => {
  it.each([
    '8.8.8.8',
    '93.184.215.14',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '2606:4700:4700::1111',
    '2a00:1450:4001:80b::200e',
  ])('accepts %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    '0.0.0.0',
    '10.0.0.5',
    '100.64.0.1',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254', // cloud metadata
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.19.0.1',
    '203.0.113.7',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1', // IPv4 written as IPv6
    '::ffff:a00:5',
    '::127.0.0.1',
    '64:ff9b::a00:5', // NAT64 of 10.0.0.5
    '2001::1',
    '2001:db8::1',
    '2002:7f00:1::', // 6to4 of 127.0.0.1
    'example.com',
    '',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

const names: Record<string, string[]> = {
  'good.example': ['93.184.215.14', '2606:4700:4700::1111'],
  'inside.example': ['10.0.0.5'],
  'mixed.example': ['93.184.215.14', '127.0.0.1'],
};
const resolve: Resolver = (name) =>
  Promise.resolve(
    (names[name] ?? []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
  );

describe('resolvePublic', () => {
  it('gives every address of a public name', async () => {
    expect(await resolvePublic('good.example', resolve)).toHaveLength(2);
  });

  it.each(['inside.example', 'mixed.example', 'unknown.example', '127.0.0.1', '[::1]'])(
    'refuses %s',
    async (name) => {
      await expect(resolvePublic(name, resolve)).rejects.toThrow(AddressNotAllowedError);
    },
  );

  it('takes an address written as numbers without asking anyone', async () => {
    const never = vi.fn(resolve);
    expect(await resolvePublic('8.8.8.8', never)).toEqual([{ address: '8.8.8.8', family: 4 }]);
    expect(never).not.toHaveBeenCalled();
  });
});

describe('publicOnlyLookup', () => {
  const look = (name: string, options: object) =>
    new Promise((done) => {
      publicOnlyLookup(resolve)(name, options, (...answer) => {
        done(answer);
      });
    });

  it('answers in each form a socket asks for', async () => {
    const [v4, v6] = [
      { address: '93.184.215.14', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ];
    expect(await look('good.example', { all: true })).toEqual([null, [v4, v6]]);
    expect(await look('good.example', {})).toEqual([null, v4.address, 4]);
    expect(await look('good.example', { family: 6 })).toEqual([null, v6.address, 6]);
  });

  it('gives an error, and no address, for a private one', async () => {
    const [error, address] = (await look('inside.example', { all: true })) as [Error, unknown];
    expect(error).toBeInstanceOf(AddressNotAllowedError);
    expect(address).toBe('');
  });
});

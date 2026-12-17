// The public demo (ADR 0030): who is in Demo Shop, and what a visitor may not see.
//
// Kept apart from seed-demo.ts, which creates all this, so the API can use the names
// without loading the seed (and its password hashing) into every request.
import type { Role } from '@stockroom/shared';

export const DEMO_ORG_NAME = 'Demo Shop';

/** `.example` is reserved (RFC 2606): these addresses can never belong to anyone. */
export const DEMO_PEOPLE = [
  { name: 'Olivia Owner', email: 'owner@stockroom-demo.example', role: 'owner' },
  { name: 'Adam Admin', email: 'admin@stockroom-demo.example', role: 'admin' },
  { name: 'Sam Staff', email: 'staff@stockroom-demo.example', role: 'staff' },
] as const satisfies readonly { name: string; email: string; role: Role }[];

/**
 * The account every visitor shares through "Look around the demo". Its password is random
 * and thrown away, so nobody can sign in to it with one: only POST /api/auth/demo opens it,
 * and every session it gets is a read-only demo session.
 */
export const DEMO_VISITOR = {
  name: 'Demo Visitor',
  email: 'visitor@stockroom-demo.example',
  role: 'admin',
} as const satisfies { name: string; email: string; role: Role };

export const DEMO_PENDING_INVITE = 'new.hire@stockroom-demo.example';

/**
 * A customer as a demo visitor sees them. Anyone can type a real person's details, or
 * something nasty, into the demo shop's checkout, and every later visitor would read it
 * (ADR 0030). So the name becomes initials and the email disappears.
 *
 * "Priya Shah" → "P. S."; at most three initials, so a long name says no more.
 */
export function maskCustomer(customer: { name: string; email: string | null }): {
  name: string;
  email: null;
} {
  const initials = customer.name
    .trim()
    .split(/\s+/u)
    .slice(0, 3)
    // The first character, not the first UTF-16 unit: "Ölaf" → "Ö.", an emoji stays whole.
    .map((word) => `${Array.from(word)[0]?.toUpperCase() ?? ''}.`)
    .filter((initial) => initial !== '.');
  return { name: initials.length === 0 ? 'Customer' : initials.join(' '), email: null };
}

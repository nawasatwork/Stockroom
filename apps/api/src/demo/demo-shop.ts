// Demo Shop's contents (ADR 0030): sample products, sample orders over the last week, and
// the nightly reset that puts them back.
//
// The shop stays open to orders, so visitors' checkouts pile up there during the day. Every
// night the scheduled maintenance deletes everything that belongs to Demo Shop except its
// people, and fills it again. Everything goes through the tenant guard (ADR 0012) and the
// same services the API uses, so the stock ledger, order history and audit log read exactly
// as they would after real use.
import type { OrderStatus } from '@stockroom/shared';
import { Types } from 'mongoose';
import { withTenant } from '../lib/tenant-context.ts';
import { ApiKeyModel } from '../modules/api-keys/api-key.model.ts';
import { AuditEventModel } from '../modules/audit/audit.model.ts';
import { addVariant, createProduct } from '../modules/catalogue/catalogue.service.ts';
import { ProductModel } from '../modules/catalogue/product.model.ts';
import { StockMovementModel } from '../modules/catalogue/stock-movement.model.ts';
import { StoredObjectModel } from '../modules/catalogue/stored-object.model.ts';
import { VariantModel } from '../modules/catalogue/variant.model.ts';
import { EventModel } from '../modules/events/event.model.ts';
import { ImportModel, ImportRowModel } from '../modules/imports/import.model.ts';
import { JobModel } from '../modules/jobs/job.model.ts';
import { CounterModel } from '../modules/orders/counter.model.ts';
import { OrderModel } from '../modules/orders/order.model.ts';
import {
  placeOrder,
  releaseExpiredHolds,
  transitionOrder,
} from '../modules/orders/orders.service.ts';
import { OrganisationModel } from '../modules/orgs/organisation.model.ts';
import { PaymentEventModel } from '../modules/payments/payment-event.model.ts';
import { SimulatedPaymentModel } from '../modules/payments/simulated/simulated-payment.model.ts';
import { ApiUsageModel } from '../modules/public-api/api-usage.model.ts';
import { IdempotencyModel } from '../modules/public-api/idempotency.model.ts';
import { UserModel } from '../modules/users/user.model.ts';
import { WebhookDeliveryModel, WebhookEndpointModel } from '../modules/webhooks/webhook.model.ts';
import { DEMO_PEOPLE } from './demo.ts';

// ---------------------------------------------------------------------------------------
// What is in the shop

interface SampleVariant {
  sku: string;
  title?: string;
  priceMinor: number;
  onHand: number;
}

interface SampleProduct {
  name: string;
  description: string;
  status?: 'active' | 'draft';
  variants: [SampleVariant, ...SampleVariant[]];
}

/** In US dollars, the shop's currency. Some low, one sold out, one not listed yet. */
export const SAMPLE_PRODUCTS: readonly SampleProduct[] = [
  {
    name: 'Stoneware mug',
    description: 'Thrown by hand and glazed in two colours. Holds 350 ml; fine in the dishwasher.',
    variants: [
      { sku: 'MUG-SAND', title: 'Sand', priceMinor: 1800, onHand: 40 },
      { sku: 'MUG-SLATE', title: 'Slate', priceMinor: 1800, onHand: 24 },
    ],
  },
  {
    name: 'Linen apron',
    description: 'Washed linen with a deep front pocket and long ties.',
    variants: [{ sku: 'APRON-LINEN', priceMinor: 4200, onHand: 12 }],
  },
  {
    name: 'Ceramic pour-over',
    description: 'Brews one or two cups. Takes a standard size 02 paper filter.',
    variants: [{ sku: 'POUR-OVER', priceMinor: 3400, onHand: 4 }],
  },
  {
    name: 'Enamel camp plate',
    description: 'Light, hard to break, and happy outdoors. 25 cm across.',
    variants: [
      // Four, and a customer buys all four this week: sold out.
      { sku: 'PLATE-WHITE', title: 'White', priceMinor: 1400, onHand: 4 },
      { sku: 'PLATE-BLUE', title: 'Blue', priceMinor: 1400, onHand: 9 },
    ],
  },
  {
    name: 'Cotton tea towels, set of 3',
    description: 'Thick woven cotton that dries a lot of dishes.',
    variants: [{ sku: 'TOWELS-3', priceMinor: 2200, onHand: 30 }],
  },
  {
    name: 'Glass storage jar',
    description: 'Clip-top jar with a rubber seal, for flour, beans or biscuits.',
    variants: [
      { sku: 'JAR-1L', title: '1 litre', priceMinor: 1600, onHand: 20 },
      { sku: 'JAR-2L', title: '2 litres', priceMinor: 2100, onHand: 11 },
    ],
  },
  {
    name: 'Beeswax food wraps',
    description: 'Three sizes in a pack. Warm them in your hands and they hold their shape.',
    variants: [{ sku: 'WRAPS-3', priceMinor: 1500, onHand: 35 }],
  },
  {
    name: 'Olive wood spoon',
    description: 'Each one cut from a single piece, so no two are alike.',
    variants: [{ sku: 'SPOON-OLIVE', priceMinor: 1200, onHand: 18 }],
  },
  {
    name: 'Cast iron skillet',
    description: 'Seasoned and ready to use. 26 cm, for every kind of stove.',
    variants: [{ sku: 'SKILLET-26', priceMinor: 5800, onHand: 7 }],
  },
  {
    name: 'Breakfast tea, loose leaf',
    description: 'A strong Assam blend in a 250 g tin.',
    variants: [{ sku: 'TEA-BREAKFAST', priceMinor: 1100, onHand: 50 }],
  },
  {
    name: 'Market tote bag',
    description: 'Heavy canvas with long handles that go over the shoulder.',
    variants: [{ sku: 'TOTE-CANVAS', priceMinor: 2600, onHand: 15 }],
  },
  {
    name: 'Hand-thrown serving bowl',
    description: 'Coming soon: the first batch is in the kiln.',
    status: 'draft',
    variants: [{ sku: 'BOWL-SERVING', priceMinor: 4800, onHand: 6 }],
  },
];

interface SampleOrder {
  /** How long before the fill it was placed: [days, hours]. */
  ago: [number, number];
  customer: string;
  lines: [string, number][];
  /** Checkout orders come from the shop; the rest were entered by staff. */
  source: 'checkout' | 'staff';
  /** What happened to it afterwards, in order. */
  then: OrderStatus[];
}

/**
 * About a week of a small shop. Invented names; no emails, so no email is ever sent. A
 * checkout that was never paid is released when its hold runs out, like a real one.
 */
export const SAMPLE_ORDERS: readonly SampleOrder[] = [
  {
    ago: [6, 5],
    customer: 'Hannah Okafor',
    lines: [['SKILLET-26', 1]],
    source: 'checkout',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [6, 2],
    customer: 'Tomás Rivera',
    lines: [
      ['MUG-SAND', 2],
      ['TEA-BREAKFAST', 1],
    ],
    source: 'staff',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [5, 7],
    customer: 'Mei Lin',
    lines: [['TOWELS-3', 1]],
    source: 'checkout',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [5, 3],
    customer: 'Grace Mensah',
    lines: [['PLATE-WHITE', 4]],
    source: 'checkout',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [4, 8],
    customer: 'Oliver Brandt',
    lines: [['APRON-LINEN', 1]],
    source: 'checkout',
    then: ['paid', 'refunded'],
  },
  {
    ago: [4, 4],
    customer: 'Aisha Rahman',
    lines: [
      ['JAR-1L', 3],
      ['JAR-2L', 1],
    ],
    source: 'staff',
    then: ['paid', 'fulfilled'],
  },
  { ago: [4, 1], customer: 'Lucas Moreau', lines: [['WRAPS-3', 2]], source: 'checkout', then: [] },
  {
    ago: [3, 9],
    customer: 'Sofia Rossi',
    lines: [
      ['POUR-OVER', 1],
      ['MUG-SLATE', 2],
    ],
    source: 'checkout',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [3, 6],
    customer: 'Daniel Kim',
    lines: [['TOTE-CANVAS', 1]],
    source: 'staff',
    then: ['cancelled'],
  },
  {
    ago: [3, 2],
    customer: 'Fatima Zahra',
    lines: [['SPOON-OLIVE', 3]],
    source: 'checkout',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [2, 7],
    customer: 'Noah Williams',
    lines: [['MUG-SAND', 4]],
    source: 'checkout',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [2, 5],
    customer: 'Isabel Costa',
    lines: [
      ['TEA-BREAKFAST', 2],
      ['WRAPS-3', 1],
    ],
    source: 'checkout',
    then: ['paid', 'fulfilled', 'refunded'],
  },
  {
    ago: [2, 2],
    customer: 'Ravi Patel',
    lines: [
      ['SKILLET-26', 1],
      ['SPOON-OLIVE', 1],
    ],
    source: 'staff',
    then: ['paid'],
  },
  {
    ago: [1, 9],
    customer: 'Emma Johansson',
    lines: [['JAR-2L', 2]],
    source: 'checkout',
    then: ['paid', 'fulfilled'],
  },
  {
    ago: [1, 6],
    customer: 'Kwame Asante',
    lines: [['TOWELS-3', 2]],
    source: 'checkout',
    then: ['paid'],
  },
  {
    ago: [1, 4],
    customer: 'Chloé Martin',
    lines: [['MUG-SLATE', 1]],
    source: 'checkout',
    then: [],
  },
  {
    ago: [1, 1],
    customer: 'Yusuf Demir',
    lines: [
      ['PLATE-BLUE', 2],
      ['TOWELS-3', 1],
    ],
    source: 'staff',
    then: [],
  },
  {
    ago: [0, 2],
    customer: 'Ana Silva',
    lines: [
      ['APRON-LINEN', 1],
      ['MUG-SAND', 1],
    ],
    source: 'checkout',
    then: ['paid'],
  },
  {
    ago: [0, 1],
    customer: 'Jonah Fischer',
    lines: [['TOTE-CANVAS', 2]],
    source: 'staff',
    then: [],
  },
];

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface DemoCrew {
  owner: string;
  admin: string;
  staff: string;
}

/** The private demo accounts' user ids. Missing ones are stood in for by the owner. */
export async function findDemoCrew(): Promise<DemoCrew | null> {
  const users = await UserModel.find({ email: { $in: DEMO_PEOPLE.map((p) => p.email) } });
  const idOf = (email: string) => users.find((u) => u.email === email)?._id.toString();
  const owner = idOf(DEMO_PEOPLE[0].email);
  if (owner === undefined) return null;
  return {
    owner,
    admin: idOf(DEMO_PEOPLE[1].email) ?? owner,
    staff: idOf(DEMO_PEOPLE[2].email) ?? owner,
  };
}

/**
 * Fills an empty shop with the sample products and orders. Orders are placed and moved at
 * the times they claim (`now` minus their age), so the stock ledger and history agree.
 */
export async function fillDemoShop(
  orgId: Types.ObjectId,
  crew: DemoCrew,
  now = new Date(),
): Promise<{ products: number; orders: number }> {
  return withTenant(orgId, async () => {
    const asAdmin = { orgId, userId: crew.admin };
    const variantIds = new Map<string, string>();
    for (const sample of SAMPLE_PRODUCTS) {
      const [first, ...more] = sample.variants;
      const product = await createProduct(asAdmin, {
        name: sample.name,
        description: sample.description,
        status: sample.status ?? 'active',
        variant: first,
      });
      variantIds.set(first.sku, product.variants[0]?.id ?? '');
      for (const variant of more) {
        variantIds.set(variant.sku, (await addVariant(asAdmin, product.id, variant)).id);
      }
    }

    const staffOrder = { userId: crew.staff };
    for (const sample of SAMPLE_ORDERS) {
      const placedAt = new Date(now.getTime() - sample.ago[0] * DAY_MS - sample.ago[1] * HOUR_MS);
      const order = await placeOrder(
        orgId,
        {
          source: sample.source,
          customer: { name: sample.customer },
          lines: sample.lines.map(([sku, quantity]) => ({
            variantId: variantIds.get(sku) ?? '',
            quantity,
          })),
        },
        sample.source === 'staff' ? staffOrder : null,
        placedAt,
      );
      // Each step a little later: paid within the hold, packed later that day, and so on.
      let at = placedAt;
      for (const [index, to] of sample.then.entries()) {
        at = new Date(at.getTime() + (index === 0 ? 10 * 60_000 : 3 * HOUR_MS));
        const who = to === 'fulfilled' ? crew.staff : to === 'paid' ? crew.admin : crew.owner;
        const role = who === crew.staff ? 'staff' : who === crew.admin ? 'admin' : 'owner';
        await transitionOrder({ orgId, role, userId: who }, order.id, { to }, at);
      }
      // Its timestamps, which Mongoose sets to the real time, say when it happened.
      await OrderModel.updateOne(
        { orgId, _id: new Types.ObjectId(order.id) },
        { $set: { createdAt: placedAt, updatedAt: at } },
        { timestamps: false, overwriteImmutable: true },
      );
    }
    // Checkouts nobody paid for: released now, as the next visit would.
    await releaseExpiredHolds(orgId, now);
    return { products: SAMPLE_PRODUCTS.length, orders: SAMPLE_ORDERS.length };
  });
}

// ---------------------------------------------------------------------------------------
// Emptying it

/**
 * Every collection with a shop's data, and whether the reset empties it. A new model with
 * an orgId makes demo-shop.test.ts fail until it is added here, so nothing a visitor's
 * checkout creates can survive the night by being forgotten.
 */
export const SHOP_DATA = {
  // Emptied: what the shop sells and what happened to it.
  Product: ProductModel,
  Variant: VariantModel,
  StockMovement: StockMovementModel,
  Order: OrderModel,
  Counter: CounterModel,
  Event: EventModel,
  PaymentEvent: PaymentEventModel,
  SimulatedPayment: SimulatedPaymentModel,
  Import: ImportModel,
  ImportRow: ImportRowModel,
  WebhookEndpoint: WebhookEndpointModel,
  WebhookDelivery: WebhookDeliveryModel,
  ApiKey: ApiKeyModel,
  ApiUsage: ApiUsageModel,
  IdempotencyRecord: IdempotencyModel,
} as const;

/**
 * Kept, and why. Images and uploads are files in the bucket: their records stay, and the
 * product images become `removed` records, so the storage sweep deletes the files.
 */
export const SHOP_DATA_KEPT = {
  Invite: 'the shop’s people stay, with the invite that waits',
  StoredObject: 'the storage sweep deletes the files, then the records',
  Membership: 'the shop’s people stay',
  AuditEvent: 'the history of the shop’s people stays; the rest is deleted below',
  Job: 'deleted below, outside the tenant guard: jobs are shared by every shop',
} as const;

/** Audit entries about people stay; those about products, orders and the rest go. */
const PEOPLE_ACTIONS = /^(org|member|invite)\./u;

/** Deletes everything in the shop but its people. Images go to the storage sweep. */
export async function clearShopData(orgId: Types.ObjectId, now = new Date()): Promise<void> {
  await withTenant(orgId, async () => {
    const withImages = await ProductModel.find({ orgId, 'images.0': { $exists: true } });
    const images = withImages.flatMap((product) =>
      product.images.map((image) => ({
        productId: product._id,
        kind: 'removed' as const,
        key: image.key,
        contentType: image.contentType,
        size: image.size,
        expiresAt: now,
        deleteAfter: now,
      })),
    );
    if (images.length > 0) await StoredObjectModel.insertMany(images);
    for (const model of Object.values(SHOP_DATA)) {
      await (model as typeof ProductModel).deleteMany({ orgId });
    }
  });
  await AuditEventModel.deleteMany({ orgId, action: { $not: PEOPLE_ACTIONS } });
  // Jobs of deleted orders (a dispatch, an email) would only fail later.
  await JobModel.deleteMany({ orgId });
}

// ---------------------------------------------------------------------------------------
// The nightly reset

/** The reset is due once a day, from this hour (UTC): night in Europe, morning in Asia. */
export const DEMO_RESET_HOUR_UTC = 3;

/** The last time a reset was due at or before `now`. */
export function lastResetDue(now: Date): Date {
  const due = new Date(now);
  due.setUTCHours(DEMO_RESET_HOUR_UTC, 0, 0, 0);
  if (due > now) due.setUTCDate(due.getUTCDate() - 1);
  return due;
}

export type DemoResetResult = 'reset' | 'not-due' | 'no-demo';

/**
 * Puts Demo Shop back, once a day (ADR 0030). Scheduled maintenance calls this every 15
 * minutes; the shop's `demoResetAt` decides whether it is due, and claiming it is one
 * conditional update, so two runs at once can't both reset.
 */
export async function resetDemoShopIfDue(now = new Date()): Promise<DemoResetResult> {
  const due = lastResetDue(now);
  const org = await OrganisationModel.findOne({ demo: true });
  if (org === null) return 'no-demo';
  const claimed = await OrganisationModel.findOneAndUpdate(
    { _id: org._id, demo: true, demoResetAt: { $not: { $gte: due } } },
    { $set: { demoResetAt: now } },
  );
  if (claimed === null) return 'not-due';
  try {
    const crew = await findDemoCrew();
    if (crew === null) throw new Error('The demo accounts are missing; run the demo seed');
    await clearShopData(org._id, now);
    await fillDemoShop(org._id, crew, now);
  } catch (error) {
    // Give the claim back, so the next run tries again.
    await OrganisationModel.updateOne(
      { _id: org._id },
      { $set: { demoResetAt: claimed.demoResetAt ?? null } },
    );
    throw error;
  }
  return 'reset';
}

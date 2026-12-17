// Demo Shop's sample data and its nightly reset (src/demo/demo-shop.ts, ADR 0030), against
// a real MongoDB replica set. The seed builds the demo, as in production.
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import {
  SAMPLE_ORDERS,
  SAMPLE_PRODUCTS,
  SHOP_DATA,
  SHOP_DATA_KEPT,
  clearShopData,
  lastResetDue,
  resetDemoShopIfDue,
} from '../src/demo/demo-shop.ts';
import { seedDemo } from '../src/demo/seed-demo.ts';
import { withTenant } from '../src/lib/tenant-context.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { createProduct } from '../src/modules/catalogue/catalogue.service.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StoredObjectModel } from '../src/modules/catalogue/stored-object.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { InviteModel } from '../src/modules/orgs/invite.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { createOrganisation } from '../src/modules/orgs/orgs.service.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { placeOrder } from '../src/modules/orders/orders.service.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

/** A fixed time, so "the last week" and "due tonight" mean the same on every run. */
const SEEDED_AT = new Date('2026-12-10T12:00:00Z');
const NEXT_NIGHT = new Date('2026-12-11T03:05:00Z');

let replSet: MongoMemoryReplSet;
let orgId: Types.ObjectId;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_demo_shop_test'), captureLogger().logger);
  await Promise.all([UserModel.syncIndexes(), OrganisationModel.syncIndexes()]);
  orgId = new Types.ObjectId((await seedDemo('demo-password-for-tests', SEEDED_AT)).orgId);
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

const inDemo = <T>(fn: () => Promise<T>) => withTenant(orgId, fn);

describe('the sample data', () => {
  it('lists products as a shop would: one not yet for sale', async () => {
    const products = await inDemo(() => ProductModel.find({ orgId }));
    expect(products.map((p) => p.name).sort()).toEqual(SAMPLE_PRODUCTS.map((p) => p.name).sort());
    expect(products.filter((p) => p.status === 'draft').map((p) => p.name)).toEqual([
      'Hand-thrown serving bowl',
    ]);
  });

  it('has sold out of white plates, through an order, not by being stocked at zero', async () => {
    const plate = await inDemo(() => VariantModel.findOne({ orgId, sku: 'PLATE-WHITE' }));
    expect([plate?.onHand, plate?.reserved]).toEqual([0, 0]);
  });

  it('spreads the orders over the last week, in every status', async () => {
    const orders = await inDemo(() => OrderModel.find({ orgId }).sort({ number: 1 }));
    expect(orders).toHaveLength(SAMPLE_ORDERS.length);
    const days = new Set(orders.map((o) => o.createdAt.toISOString().slice(0, 10)));
    expect(days.size).toBe(7);
    expect(orders.every((o) => o.createdAt <= SEEDED_AT)).toBe(true);
    // Numbers go up with time, as they would have.
    const times = orders.map((o) => o.createdAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(orders.map((o) => o.status))).toEqual(
      new Set(['pending', 'paid', 'fulfilled', 'cancelled', 'refunded']),
    );
    // The unpaid checkouts ran out of time and were released, like real ones.
    const unpaid = SAMPLE_ORDERS.filter((o) => o.source === 'checkout' && o.then.length === 0);
    const released = orders.filter((o) => unpaid.some((u) => u.customer === o.customer.name));
    expect(released.map((o) => o.status)).toEqual(unpaid.map(() => 'cancelled'));
    expect(released.length).toBeGreaterThan(0);
  });

  it('has no customer emails, so nothing is ever sent', async () => {
    const withEmail = await inDemo(() =>
      OrderModel.countDocuments({ orgId, 'customer.email': { $ne: null } }),
    );
    expect(withEmail).toBe(0);
  });
});

describe('emptying a shop', () => {
  it('knows every collection with a shop’s data', () => {
    const withOrgId = mongoose
      .modelNames()
      .filter((name) => Object.hasOwn(mongoose.model(name).schema.paths, 'orgId'));
    const known = [...Object.keys(SHOP_DATA), ...Object.keys(SHOP_DATA_KEPT)];
    expect(known.sort()).toEqual(withOrgId.sort());
  });
});

describe('the nightly reset', () => {
  it('is due once a day, from 03:00 UTC', () => {
    expect(lastResetDue(new Date('2026-12-11T03:00:00Z')).toISOString()).toBe(
      '2026-12-11T03:00:00.000Z',
    );
    expect(lastResetDue(new Date('2026-12-11T02:59:59Z')).toISOString()).toBe(
      '2026-12-10T03:00:00.000Z',
    );
    expect(lastResetDue(new Date('2026-12-11T23:00:00Z')).toISOString()).toBe(
      '2026-12-11T03:00:00.000Z',
    );
  });

  it('isn’t due the day the demo was made', async () => {
    expect(await resetDemoShopIfDue(new Date('2026-12-10T23:59:00Z'))).toBe('not-due');
  });

  it('puts the shop back the next night, and touches nothing else', async () => {
    // During the day: a visitor's checkout, a product someone added by hand with an image...
    await inDemo(async () => {
      const mug = await VariantModel.findOne({ orgId, sku: 'MUG-SAND' });
      await placeOrder(
        orgId,
        {
          source: 'checkout',
          customer: { name: 'Someone', email: 'someone@shop.example' },
          lines: [{ variantId: mug?._id.toString() ?? '', quantity: 3 }],
        },
        null,
      );
      const owner = await UserModel.findOne({ email: 'owner@stockroom-demo.example' });
      const extra = await createProduct(
        { orgId, userId: owner?._id.toString() ?? '' },
        { name: 'Added by hand', variant: { sku: 'EXTRA', priceMinor: 100 } },
      );
      await ProductModel.updateOne(
        { orgId, _id: extra.id },
        { $push: { images: { key: 'orgs/x/products/y/z', contentType: 'image/png', size: 10 } } },
      );
    });
    // ...while a real shop has its own products and orders.
    const stranger = await UserModel.create({
      email: 'someone@real.example',
      name: 'Someone Real',
      passwordHash: await hashPassword('their-own-password'),
      emailVerifiedAt: new Date(),
    });
    const theirs = new Types.ObjectId(
      (await createOrganisation(stranger._id.toString(), 'Their Shop')).org.id,
    );
    await withTenant(theirs, () =>
      createProduct(
        { orgId: theirs, userId: stranger._id.toString() },
        { name: 'Theirs', variant: { sku: 'THEIRS', priceMinor: 500 } },
      ),
    );
    const people = await MembershipModel.countDocuments({ orgId });
    const invites = await inDemo(() => InviteModel.countDocuments({ orgId }));

    // Two scheduled runs at once: one resets, the other sees it is done.
    const results = await Promise.all([
      resetDemoShopIfDue(NEXT_NIGHT),
      resetDemoShopIfDue(NEXT_NIGHT),
    ]);
    expect(results.sort()).toEqual(['not-due', 'reset']);

    await inDemo(async () => {
      expect(await OrderModel.countDocuments({ orgId })).toBe(SAMPLE_ORDERS.length);
      expect(await OrderModel.countDocuments({ orgId, 'customer.name': 'Someone' })).toBe(0);
      expect(await ProductModel.countDocuments({ orgId })).toBe(SAMPLE_PRODUCTS.length);
      const sand = await VariantModel.findOne({ orgId, sku: 'MUG-SAND' });
      expect(sand?.reserved).toBe(0);
      // The image's file is left to the storage sweep.
      const removed = await StoredObjectModel.find({ orgId, kind: 'removed' });
      expect(removed.map((r) => r.key)).toEqual(['orgs/x/products/y/z']);
      // Order numbers start again.
      const first = await OrderModel.findOne({ orgId }).sort({ number: 1 });
      expect(first?.number).toBe(1001);
    });
    // The shop's people and their history stay; the rest of the log is tonight's.
    expect(await MembershipModel.countDocuments({ orgId })).toBe(people);
    expect(await inDemo(() => InviteModel.countDocuments({ orgId }))).toBe(invites);
    expect(await AuditEventModel.countDocuments({ orgId, action: 'org.created' })).toBe(1);
    expect(await AuditEventModel.countDocuments({ orgId, action: 'product.created' })).toBe(
      SAMPLE_PRODUCTS.length,
    );

    await withTenant(theirs, async () => {
      expect(await ProductModel.countDocuments({ orgId: theirs })).toBe(1);
    });
    expect(await resetDemoShopIfDue(new Date('2026-12-11T09:00:00Z'))).toBe('not-due');
  });

  it('gives its claim back when it fails, so the next run tries again', async () => {
    const crew = await UserModel.find({ email: /@stockroom-demo\.example$/u });
    // Without the demo accounts it can't refill the shop.
    const gone = await UserModel.find({ _id: { $in: crew.map((u) => u._id) } });
    for (const [index, user] of gone.entries()) {
      user.email = `gone-${String(index)}@nowhere.example`;
      await user.save();
    }
    const before = (await OrganisationModel.findById(orgId))?.demoResetAt;
    await expect(resetDemoShopIfDue(new Date('2026-12-12T03:05:00Z'))).rejects.toThrow(
      /demo accounts are missing/,
    );
    expect((await OrganisationModel.findById(orgId))?.demoResetAt).toEqual(before);
    for (const [index, user] of gone.entries()) {
      user.email = crew[index]?.email ?? '';
      await user.save();
    }
    expect(await resetDemoShopIfDue(new Date('2026-12-12T03:20:00Z'))).toBe('reset');
  });

  it('empties nothing else when asked to empty one shop', async () => {
    const other = await OrganisationModel.findOne({ name: 'Their Shop' });
    const otherId = other?._id ?? new Types.ObjectId();
    await clearShopData(orgId);
    await withTenant(otherId, async () => {
      expect(await ProductModel.countDocuments({ orgId: otherId })).toBe(1);
    });
  });
});

// Placing orders and changing their status (ADR 0016 reservations, ADR 0017 state machine).
//
// The one rule everything here keeps: a variant's stock only changes through a conditional
// atomic update, in the same transaction as the order change and its ledger entries. So
// two requests racing for the last unit, or a payment racing an expiry, can't both win.
//
// Callers run inside the tenant context of the shop (ADR 0012). Staff orders
// (orders.routes.ts) and the public checkout (shop.service.ts) both call placeOrder.
import {
  ErrorCode,
  HOLD_MINUTES,
  MAX_MONEY_MINOR,
  createOrderRequestSchema,
  findTransition,
  orderNumberQuery,
  orderTransitionRequestSchema,
  roleMayTransition,
  type CreateOrderRequest,
  type FieldError,
  type Order,
  type OrderSource,
  type OrderStatus,
  type OrdersQuery,
  type OrdersResponse,
  type OrderTransitionRequest,
  type Role,
  type StockMovementReason,
} from '@stockroom/shared';
import { Types, type ClientSession, type QueryFilter } from 'mongoose';
import { AppError, notFoundError } from '../../lib/errors.ts';
import { getRequestContext, ringJob } from '../../lib/request-context.ts';
import { withTenant } from '../../lib/tenant-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { actorIds, actorNames, type Who } from '../audit/actor.ts';
import { audit } from '../audit/audit.service.ts';
import { escapeRegex, objectId } from '../catalogue/catalogue.service.ts';
import { ProductModel } from '../catalogue/product.model.ts';
import { StockMovementModel } from '../catalogue/stock-movement.model.ts';
import { VariantModel } from '../catalogue/variant.model.ts';
import { recordOrderEvent } from '../events/events.service.ts';
import { forbidden, inTransaction, type OwnWrites } from '../orgs/orgs.service.ts';
import { OrganisationModel } from '../orgs/organisation.model.ts';
import type { PaymentProvider } from '../payments/provider.ts';
// A cycle (refunds.service uses applyTransition), safe because both only call each other
// from inside functions, never while the modules load.
import { requestRefund } from '../payments/refunds.service.ts';
import { nextOrderNumber } from './counter.model.ts';
import { OrderModel, type OrderDocument } from './order.model.ts';

/** A member or an API key, with the role that decides which transitions they may make. */
export type OrderActor = { orgId: Types.ObjectId; role: Role } & Who;

export interface PlaceOrderInput extends CreateOrderRequest {
  source: OrderSource;
  /** Checkout only: the hash of the customer's private order link (shop.service.ts). */
  publicTokenHash?: string;
  /** The token itself, encrypted for the email with the link; null without encryption. */
  sealedToken?: string | null;
}

/** How many expired orders one release pass handles; the rest wait for the next. */
const RELEASE_BATCH = 100;

// ---------------------------------------------------------------------------------------
// Placing an order

/**
 * Places a pending order and reserves its stock, all or nothing (ADR 0016).
 *
 * `placedBy` is who enters a staff or API order, or null for a public checkout. A
 * checkout can only buy active products; staff may also sell drafts (a product not yet
 * listed online). Archived products and variants are never sold.
 */
export async function placeOrder(
  orgId: Types.ObjectId,
  input: PlaceOrderInput,
  placedBy: Who | null,
  now = new Date(),
  own?: OwnWrites<OrderDocument>,
): Promise<Order> {
  const { customer, lines } = createOrderRequestSchema.parse(input);
  const variantIds = lines.map((line) => new Types.ObjectId(line.variantId));

  // Stock held by orders that should already have been released comes back first, so a
  // customer isn't told "sold out" because of an abandoned checkout (ADR 0016).
  await releaseExpiredHolds(orgId, now, variantIds);

  const actor = actorIds(placedBy);
  const { order, dispatch } = await inTransaction(async (session) => {
    await own?.before(session);
    const org = await OrganisationModel.findById(orgId).session(session);
    if (org === null) throw notFoundError('No such organisation.');

    // Read inside the transaction: a retry after a write conflict sees fresh prices and
    // stock, and the snapshot is consistent with the reservation below.
    const variants = await VariantModel.find({ orgId, _id: { $in: variantIds } }).session(session);
    const products = await ProductModel.find({
      orgId,
      _id: { $in: variants.map((v) => v.productId) },
    }).session(session);
    const variantById = new Map(variants.map((v) => [v._id.toString(), v]));
    const productById = new Map(products.map((p) => [p._id.toString(), p]));

    const problems: FieldError[] = [];
    const snapshot = lines.flatMap((line, index) => {
      const variant = variantById.get(line.variantId);
      const product = variant && productById.get(variant.productId.toString());
      const path = `lines.${String(index)}.variantId`;
      if (variant === undefined || product === undefined) {
        problems.push({ path, message: 'No such product' });
        return [];
      }
      const forSale =
        variant.archivedAt === null &&
        (input.source === 'checkout' ? product.status === 'active' : product.status !== 'archived');
      if (!forSale) {
        problems.push({ path, message: `${variant.sku} is not for sale` });
        return [];
      }
      return [
        {
          index,
          variant,
          line: {
            variantId: variant._id,
            productId: product._id,
            sku: variant.sku,
            name: product.name,
            title: variant.title,
            unitPriceMinor: variant.priceMinor,
            quantity: line.quantity,
            lineTotalMinor: variant.priceMinor * line.quantity,
          },
        },
      ];
    });
    if (problems.length > 0) {
      throw new AppError(400, ErrorCode.VALIDATION_FAILED, 'Invalid request', {
        detail: 'Some items in the order are not for sale.',
        errors: problems,
      });
    }
    const totalMinor = snapshot.reduce((sum, { line }) => sum + line.lineTotalMinor, 0);
    if (totalMinor > MAX_MONEY_MINOR) {
      throw new AppError(400, ErrorCode.VALIDATION_FAILED, 'Invalid request', {
        detail: 'The order total is larger than the most an order can be.',
        errors: [{ path: 'lines', message: 'Order total is too large' }],
      });
    }

    // Reserve in variant-id order, so two orders with the same items take them in the same
    // order. Every line is tried, so the error can list every short SKU, not just the
    // first; the transaction is aborted either way.
    const short: { index: number; sku: string; available: number }[] = [];
    const byVariantId = [...snapshot].sort((a, b) =>
      a.line.variantId.toString().localeCompare(b.line.variantId.toString()),
    );
    for (const { index, variant, line } of byVariantId) {
      const reserved = await VariantModel.updateOne(
        {
          orgId,
          _id: line.variantId,
          archivedAt: null,
          $expr: { $gte: [{ $subtract: ['$onHand', '$reserved'] }, line.quantity] },
        },
        { $inc: { reserved: line.quantity } },
        { session },
      );
      if (reserved.modifiedCount === 0) {
        short.push({
          index,
          sku: line.sku,
          available: Math.max(0, variant.onHand - variant.reserved),
        });
      }
    }
    if (short.length > 0) {
      short.sort((a, b) => a.index - b.index);
      throw new AppError(409, ErrorCode.OUT_OF_STOCK, 'Out of stock', {
        detail: `Not enough stock for ${short.map((s) => s.sku).join(', ')}. Nothing was reserved.`,
        errors: short.map(({ index, sku, available }) => ({
          path: `lines.${String(index)}.quantity`,
          message: available === 0 ? `${sku} is sold out` : `Only ${String(available)} available`,
        })),
      });
    }

    const number = await nextOrderNumber(orgId, session);
    const [created] = await OrderModel.create(
      [
        {
          number,
          source: input.source,
          status: 'pending',
          customer: { name: customer.name, email: customer.email ?? null },
          currency: org.currency,
          lines: snapshot.map(({ line }) => line),
          totalMinor,
          holdUntil: new Date(now.getTime() + HOLD_MINUTES[input.source] * 60_000),
          history: [{ from: null, to: 'pending', at: now, ...actor, reason: '' }],
          createdBy: actor.actorUserId,
          ...(input.publicTokenHash === undefined
            ? {}
            : { publicTokenHash: input.publicTokenHash }),
        },
      ],
      { session },
    );
    if (created === undefined) throw new Error('Order was not created');
    await StockMovementModel.insertMany(
      snapshot.map(({ line }) => ({
        orgId,
        variantId: line.variantId,
        productId: line.productId,
        reservedDelta: line.quantity,
        reason: 'order_placed',
        orderId: created._id,
        ...actor,
        note: `Order #${String(number)}`,
        at: now,
      })),
      { session },
    );
    // With the order, or not at all (ADR 0023).
    const event = { session, at: now, sealedToken: input.sealedToken ?? null };
    const dispatch = await recordOrderEvent(created, null, event);
    await own?.after(session, created);
    return { order: created, dispatch };
  });
  ringJob(dispatch);

  // After the commit, like every audit write (M1): a retried transaction must not log twice.
  await audit({
    action: AuditAction.ORDER_PLACED,
    orgId,
    ...actor,
    targetType: 'order',
    targetId: order._id.toString(),
    // No customer details: the audit log is not the place for personal data.
    meta: {
      number: order.number,
      source: order.source,
      totalMinor: order.totalMinor,
      lines: order.lines.length,
    },
  });
  return toOrderDto(order);
}

// ---------------------------------------------------------------------------------------
// Changing an order's status

/**
 * Moves an order to `to` if the table allows it from its current status and the actor's
 * role may (ADR 0017). The change, its stock movements, ledger entries and event (ADR 0023)
 * are one transaction, conditional on the status not having changed meanwhile.
 */
export async function transitionOrder(
  actor: OrderActor,
  orderId: string,
  request: OrderTransitionRequest,
  now = new Date(),
  /** The payment provider, to close an order's payment page before cancelling it. */
  provider: PaymentProvider | null = null,
): Promise<Order> {
  const { to, reason } = orderTransitionRequestSchema.parse(request);
  const order = await findOrder(actor.orgId, orderId);
  const transition = findTransition(order.status, to);
  if (transition === undefined) throw invalidTransition(order, to);
  if (!roleMayTransition(actor.role, transition.who)) {
    throw forbidden(`Only owners and admins can mark an order ${to}.`);
  }

  // An order paid online moves with its payment (ADR 0017 amendment in ADR 0021): the
  // provider marks it paid, and its money goes back through the provider.
  const payment = order.payment;
  if (payment != null && to === 'paid') {
    throw invalidTransition(
      order,
      to,
      'It is paid online: it becomes paid when the payment arrives.',
    );
  }
  if (payment != null && to === 'refunded') {
    // Money goes back only when a person decides it (ADR 0029).
    if (!('userId' in actor)) throw forbidden('A refund needs a person.');
    // Its money goes back through the provider; the order becomes refunded when the
    // provider confirms (ADR 0021 §6).
    return requestRefund({
      orgId: actor.orgId,
      userId: actor.userId,
      order,
      reason,
      provider,
      now,
    });
  }
  let paymentSet: Record<string, unknown> | undefined;
  if (payment?.status === 'open' && to === 'cancelled') {
    paymentSet = await closePaymentBeforeCancel(order, provider);
  }

  // A hold that has run out is released, not paid: the stock may already be promised to
  // someone else by the time anyone looks (ADR 0016). Cancelling it is the release.
  if (isExpired(order, now) && to !== 'cancelled') {
    const released = await releaseOne(actor.orgId, order._id, now);
    throw invalidTransition(
      released ?? order,
      to,
      'Its hold ran out, so it was cancelled and its stock released.',
    );
  }

  const changed = await applyTransition(actor.orgId, order._id, order.status, to, {
    ...actorIds(actor),
    reason,
    expired: false,
    now,
    ...(paymentSet === undefined ? {} : { paymentSet }),
  });
  return toOrderDto(changed);
}

/**
 * Before staff cancel an order whose payment page is open: close the page at the provider,
 * so nobody pays for a cancelled order (ADR 0021 §5). If the provider says it was paid
 * meanwhile, the cancel is refused; the payment event will mark the order paid.
 */
async function closePaymentBeforeCancel(
  order: OrderDocument,
  provider: PaymentProvider | null,
): Promise<Record<string, unknown> | undefined> {
  const payment = order.payment;
  if (payment == null) return undefined;
  if (provider?.name !== payment.provider) {
    // Payments were switched off (or to another provider) after this order was placed.
    // Nothing can close the page; the session expires on its own within 30 minutes, and a
    // payment after the cancel is refunded when the provider is back (ADR 0021 §4).
    getRequestContext()?.log.warn(
      { orderId: order._id.toString(), provider: payment.provider },
      'Cancelling an order whose payment page could not be closed',
    );
    return undefined;
  }
  let session;
  try {
    session = await provider.expireCheckout({
      orgId: order.orgId.toString(),
      sessionId: payment.sessionId,
    });
  } catch (error) {
    throw new AppError(502, ErrorCode.PAYMENT_PROVIDER_ERROR, 'Payment provider error', {
      detail:
        "The order's payment page couldn't be closed, so it wasn't cancelled. Try again shortly.",
      cause: error,
    });
  }
  if (session.status === 'complete') {
    throw new AppError(409, ErrorCode.PAYMENT_IN_PROGRESS, 'Payment in progress', {
      detail: `Order #${String(order.number)} has just been paid. It will show as paid in a moment.`,
    });
  }
  return { 'payment.status': 'expired', 'payment.url': null };
}

export interface TransitionOptions {
  actorUserId: Types.ObjectId | null;
  /** Instead of a user: the API key that did it. */
  actorKeyId?: Types.ObjectId | null;
  reason: string;
  /** A pending order released because its hold ran out: ledger reason `order_expired`. */
  expired: boolean;
  now: Date;
  /** Extra fields to set with the status (the payment's state, ADR 0021). */
  paymentSet?: Record<string, unknown>;
  /** Only if the order's payment is in this session (a payment event's own order). */
  sessionId?: string;
  /** Only if the order's payment also matches these (a refund being confirmed). */
  paymentMatch?: Record<string, unknown>;
  /**
   * A confirmed payment: pay even if the hold's time has passed, as long as the order is
   * still pending (its stock is still reserved). Staff can't do that (ADR 0016).
   */
  ignoreHold?: boolean;
  /** Runs first inside the transaction: a payment event records itself (ADR 0020). */
  beforeUpdate?: (session: ClientSession) => Promise<void>;
}

/**
 * The single place where an order's status changes. The update matches only if the order
 * is still in `from` (and, for a pending order being paid, its hold hasn't run out), so of
 * two racing changes exactly one applies; the other gets INVALID_TRANSITION.
 */
export async function applyTransition(
  orgId: Types.ObjectId,
  orderId: Types.ObjectId,
  from: OrderStatus,
  to: OrderStatus,
  options: TransitionOptions,
): Promise<OrderDocument> {
  const {
    actorUserId,
    actorKeyId = null,
    reason,
    expired,
    now,
    paymentSet,
    sessionId,
    paymentMatch,
    ignoreHold,
    beforeUpdate,
  } = options;
  const checkHold = from === 'pending' && to !== 'cancelled' && ignoreHold !== true;
  const { changed, dispatch } = await inTransaction(async (session) => {
    if (beforeUpdate !== undefined) await beforeUpdate(session);
    const updated = await OrderModel.findOneAndUpdate(
      {
        orgId,
        _id: orderId,
        status: from,
        ...(checkHold ? { holdUntil: { $gt: now } } : {}),
        ...(sessionId === undefined ? {} : { 'payment.sessionId': sessionId }),
        ...paymentMatch,
      },
      {
        $set: { status: to, holdUntil: null, ...paymentSet },
        $push: { history: { from, to, at: now, actorUserId, actorKeyId, reason } },
      },
      { returnDocument: 'after', session },
    );
    if (updated === null) {
      const current = await OrderModel.findOne({ orgId, _id: orderId }).session(session);
      if (current === null) throw notFoundError('No such order.');
      throw invalidTransition(current, to);
    }
    // A cancelled order can't be paid any more: its open payment page counts as expired.
    // The page itself closes at the provider (staff cancels) or has already closed (a hold
    // outlasts its page, ADR 0021); a payment that still arrives is refunded.
    if (to === 'cancelled' && updated.payment?.status === 'open') {
      await OrderModel.updateOne(
        { orgId, _id: orderId, 'payment.status': 'open' },
        { $set: { 'payment.status': 'expired', 'payment.url': null } },
        { session },
      );
      updated.payment.status = 'expired';
      updated.payment.url = null;
    }
    const moved = { actorUserId, actorKeyId, expired, now };
    await moveStock(orgId, updated, from, to, moved, session);
    return {
      changed: updated,
      dispatch: await recordOrderEvent(updated, from, { session, at: now }),
    };
  });
  ringJob(dispatch);

  await audit({
    action: AuditAction.ORDER_STATUS_CHANGED,
    orgId,
    actorUserId,
    actorKeyId,
    targetType: 'order',
    targetId: orderId.toString(),
    meta: { number: changed.number, from, to, ...(reason === '' ? {} : { reason }) },
  });
  return changed;
}

/** What a transition does to each line's stock (ADR 0016 §4); null when nothing moves. */
function stockEffect(
  from: OrderStatus,
  to: OrderStatus,
  expired: boolean,
): { onHand: -1 | 0 | 1; reserved: -1 | 0; reason: StockMovementReason } | null {
  if (from === 'pending' && to === 'paid')
    return { onHand: -1, reserved: -1, reason: 'order_paid' };
  if (from === 'pending' && to === 'cancelled') {
    return { onHand: 0, reserved: -1, reason: expired ? 'order_expired' : 'order_cancelled' };
  }
  // Paid but not yet sent: the goods go back on the shelf. After fulfilment they have left,
  // so a refund doesn't touch stock (a return is a separate adjustment).
  if (from === 'paid' && to === 'refunded')
    return { onHand: 1, reserved: 0, reason: 'order_refunded' };
  return null;
}

async function moveStock(
  orgId: Types.ObjectId,
  order: OrderDocument,
  from: OrderStatus,
  to: OrderStatus,
  { actorUserId, actorKeyId, expired, now }: Omit<TransitionOptions, 'reason'>,
  session: ClientSession,
): Promise<void> {
  const effect = stockEffect(from, to, expired);
  if (effect === null) return;

  // Same fixed order as placing, so concurrent transitions lock variants alike.
  const lines = [...order.lines].sort((a, b) =>
    a.variantId.toString().localeCompare(b.variantId.toString()),
  );
  for (const line of lines) {
    const onHandDelta = effect.onHand * line.quantity;
    const reservedDelta = effect.reserved * line.quantity;
    // The guard can't fail while the invariants hold (an adjustment never takes onHand
    // below reserved). If it ever does, this is a bug: fail loudly rather than go negative.
    const moved = await VariantModel.updateOne(
      {
        orgId,
        _id: line.variantId,
        reserved: { $gte: -reservedDelta },
        onHand: { $gte: -onHandDelta },
      },
      { $inc: { onHand: onHandDelta, reserved: reservedDelta } },
      { session },
    );
    if (moved.modifiedCount === 0) {
      throw new Error(
        `Stock for variant ${line.variantId.toString()} does not cover order ${order._id.toString()}`,
      );
    }
  }
  await StockMovementModel.insertMany(
    lines.map((line) => ({
      orgId,
      variantId: line.variantId,
      productId: line.productId,
      onHandDelta: effect.onHand * line.quantity,
      reservedDelta: effect.reserved * line.quantity,
      reason: effect.reason,
      orderId: order._id,
      actorUserId,
      actorKeyId,
      note: `Order #${String(order.number)}`,
      at: now,
    })),
    { session },
  );
}

// ---------------------------------------------------------------------------------------
// Releasing expired holds (ADR 0016 §5): on demand, plus a scheduled backstop

/**
 * Cancels the shop's pending orders whose hold has run out, returning their reserved
 * stock. With `variantIds`, only orders holding one of those variants (before a new order
 * reserves them). Each release is its own conditional transition, so a release racing a
 * payment or another release applies at most once. Returns how many were released.
 */
export async function releaseExpiredHolds(
  orgId: Types.ObjectId,
  now = new Date(),
  variantIds?: Types.ObjectId[],
): Promise<number> {
  const expired = await OrderModel.find({
    orgId,
    status: 'pending',
    holdUntil: { $lte: now },
    ...(variantIds === undefined ? {} : { 'lines.variantId': { $in: variantIds } }),
  })
    .select({ _id: 1 })
    .limit(RELEASE_BATCH);
  let released = 0;
  for (const { _id } of expired) {
    if ((await releaseOne(orgId, _id, now)) !== null) released += 1;
  }
  return released;
}

/** The scheduled backstop: every shop in turn, each inside its own tenant context. */
export async function releaseExpiredHoldsEverywhere(now = new Date()): Promise<number> {
  let released = 0;
  // Organisations are global (not tenant data); the orders query stays per shop, on the
  // orgId-first index.
  for await (const org of OrganisationModel.find({}).select({ _id: 1 }).cursor()) {
    released += await withTenant(org._id, () => releaseExpiredHolds(org._id, now));
  }
  return released;
}

/** Releases one expired order; null if it was no longer pending (someone else won). */
async function releaseOne(
  orgId: Types.ObjectId,
  orderId: Types.ObjectId,
  now: Date,
): Promise<OrderDocument | null> {
  try {
    return await applyTransition(orgId, orderId, 'pending', 'cancelled', {
      actorUserId: null,
      reason: 'Hold expired',
      expired: true,
      now,
    });
  } catch (error) {
    if (error instanceof AppError && error.code === ErrorCode.INVALID_TRANSITION) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------
// Reading

/**
 * One page of the shop's orders, newest first, after releasing expired holds so every
 * status shown is current. Keyset paging on the order number: each page is a range scan
 * on an orgId-first index.
 */
export async function listOrders(
  orgId: Types.ObjectId,
  query: OrdersQuery,
  now = new Date(),
): Promise<OrdersResponse> {
  const { orders, nextCursor } = await findOrderPage(orgId, query, now);
  return {
    orders: orders.map((order) => ({
      id: order._id.toString(),
      number: order.number,
      source: order.source,
      status: order.status,
      customer: { name: order.customer.name, email: order.customer.email ?? null },
      currency: order.currency,
      totalMinor: order.totalMinor,
      itemCount: order.lines.reduce((sum, line) => sum + line.quantity, 0),
      holdUntil: order.holdUntil?.toISOString() ?? null,
      createdAt: order.createdAt.toISOString(),
    })),
    nextCursor,
  };
}

/** The page behind listOrders, as documents: the public API has its own shape for them. */
export async function findOrderPage(
  orgId: Types.ObjectId,
  { status, q, before, limit }: OrdersQuery,
  now = new Date(),
): Promise<{ orders: OrderDocument[]; nextCursor: number | null }> {
  await releaseExpiredHolds(orgId, now);

  const filter: QueryFilter<OrderDocument> = { orgId };
  if (status !== undefined) filter.status = status;
  if (q !== undefined && q !== '') {
    const number = orderNumberQuery(q);
    if (number !== null) filter.number = number;
    else filter['customer.email'] = { $regex: `^${escapeRegex(q.toLowerCase())}` };
  }
  if (before !== undefined) {
    // An exact number search and a cursor together: the number must also be before it.
    filter.number =
      typeof filter.number === 'number' ? { $eq: filter.number, $lt: before } : { $lt: before };
  }

  const rows = await OrderModel.find(filter)
    .sort({ number: -1 })
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    orders: page,
    nextCursor: rows.length > limit ? (page.at(-1)?.number ?? null) : null,
  };
}

/** One order, after releasing the shop's expired holds so its status is current. */
export async function getOrder(
  orgId: Types.ObjectId,
  orderId: string,
  now = new Date(),
): Promise<Order> {
  return toOrderDto(await findCurrentOrder(orgId, orderId, now));
}

export async function findCurrentOrder(
  orgId: Types.ObjectId,
  orderId: string,
  now = new Date(),
): Promise<OrderDocument> {
  await releaseExpiredHolds(orgId, now);
  return findOrder(orgId, orderId);
}

async function findOrder(orgId: Types.ObjectId, orderId: string): Promise<OrderDocument> {
  const order = await OrderModel.findOne({ orgId, _id: objectId(orderId, 'No such order.') });
  if (order === null) throw notFoundError('No such order.');
  return order;
}

function isExpired(order: OrderDocument, now: Date): boolean {
  return order.status === 'pending' && order.holdUntil != null && order.holdUntil <= now;
}

function invalidTransition(order: OrderDocument, to: OrderStatus, why?: string): AppError {
  return new AppError(409, ErrorCode.INVALID_TRANSITION, 'Invalid status change', {
    detail: `Order #${String(order.number)} is ${order.status}: it can't be marked ${to}.${why === undefined ? '' : ` ${why}`}`,
  });
}

export async function toOrderDto(order: OrderDocument): Promise<Order> {
  const nameOf = await actorNames(order.orgId, order.history);
  return {
    id: order._id.toString(),
    number: order.number,
    source: order.source,
    status: order.status,
    customer: { name: order.customer.name, email: order.customer.email ?? null },
    currency: order.currency,
    lines: order.lines.map((line) => ({
      variantId: line.variantId.toString(),
      productId: line.productId.toString(),
      sku: line.sku,
      name: line.name,
      title: line.title,
      unitPriceMinor: line.unitPriceMinor,
      quantity: line.quantity,
      lineTotalMinor: line.lineTotalMinor,
    })),
    totalMinor: order.totalMinor,
    holdUntil: order.holdUntil?.toISOString() ?? null,
    payment:
      order.payment == null
        ? null
        : {
            provider: order.payment.provider,
            status: order.payment.status,
            sessionId: order.payment.sessionId,
            paymentId: order.payment.paymentId ?? null,
            refundId: order.payment.refundId ?? null,
          },
    history: order.history.map((h) => {
      const actor = nameOf(h);
      return {
        from: h.from ?? null,
        to: h.to,
        at: h.at.toISOString(),
        actor: actor === null ? null : { id: actor.id, name: actor.name },
        reason: h.reason,
      };
    }),
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

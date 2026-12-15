// The live streams that are open now, one small record each (ADR 0025). Streams run on
// several function instances that can't see each other, and behind Vercel's rewrite an
// instance isn't told when the browser leaves. So a stream looks for its own record on
// every read and ends once it is gone: deleting the record is how anyone ends a stream.
//
// Belongs to a person, like a session, not to a shop: the limit is per person.
import { model, Schema, type Types } from 'mongoose';
import { MAX_LIVE_STREAMS } from '@stockroom/shared';

const liveStreamSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    createdAt: { type: Date, required: true, immutable: true },
    /** When it ends by itself. A crashed function's record goes away a little later. */
    endsAt: { type: Date, required: true, immutable: true },
  },
  { versionKey: false },
);
liveStreamSchema.index({ userId: 1, createdAt: -1 });
liveStreamSchema.index({ endsAt: 1 }, { expireAfterSeconds: 60 });

export const LiveStreamModel = model('LiveStream', liveStreamSchema, 'liveStreams');

/** Records a new stream, and ends the person's oldest ones beyond the limit. */
export async function registerStream(userId: string, lifetimeMs: number): Promise<Types.ObjectId> {
  const now = Date.now();
  const stream = await LiveStreamModel.create({
    userId,
    createdAt: new Date(now),
    endsAt: new Date(now + lifetimeMs),
  });
  const tooMany = await LiveStreamModel.find({ userId }, { _id: 1 })
    .sort({ createdAt: -1 })
    .skip(MAX_LIVE_STREAMS)
    .lean();
  if (tooMany.length > 0) {
    await LiveStreamModel.deleteMany({ _id: { $in: tooMany.map((old) => old._id) } });
  }
  return stream._id;
}

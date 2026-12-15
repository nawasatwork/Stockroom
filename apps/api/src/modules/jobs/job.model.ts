// Background jobs (ADR 0022). The document is the job; a queue message only says "look at
// this one". Written in the same transaction as the change that causes it.
//
// Not tenant-scoped: the runner must find any job by id, and account emails belong to no
// shop. A job that does belong to one carries its orgId, and runs in that shop's context.
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';

export const JOB_TYPES = [
  'email.send',
  'event.dispatch',
  'webhook.deliver',
  'import.check',
  'import.apply',
] as const;
export type JobType = (typeof JOB_TYPES)[number];

export const JOB_STATUSES = ['pending', 'running', 'done', 'dead'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

const jobSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    /** Not an enum here: an older deployment must be able to read a newer one's job. */
    type: { type: String, required: true, immutable: true },
    /** Optional name that can exist only once, for jobs that must not be created twice. */
    key: { type: String, immutable: true },
    /** Ids only, never secrets: the handler reads the rest when it runs. */
    payload: { type: Schema.Types.Mixed, required: true, immutable: true },
    /**
     * A secret that can't be made again (a customer's order link), encrypted (ADR 0026).
     * Erased when the job finishes, however it finishes.
     */
    secret: { type: String, default: null },
    status: { type: String, enum: JOB_STATUSES, default: 'pending', required: true },
    /** How many times it has been started. Also tells one worker's claim from the next's. */
    attempt: { type: Number, default: 0, required: true },
    /** Not before this time. Moves forward after a failed attempt. */
    runAt: { type: Date, required: true },
    /** While running: after this the worker counts as dead and the job can be claimed again. */
    leaseUntil: { type: Date, default: null },
    lastError: { type: String, default: null },
    finishedAt: { type: Date, default: null },
    /** Set when finished; MongoDB deletes the job soon after (TTL index). */
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);

jobSchema.index(
  { key: 1 },
  { unique: true, partialFilterExpression: { key: { $type: 'string' } } },
);
jobSchema.index({ status: 1, runAt: 1 });
jobSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type JobDocument = HydratedDocumentFromSchema<typeof jobSchema>;

export const JobModel = model('Job', jobSchema, 'jobs');

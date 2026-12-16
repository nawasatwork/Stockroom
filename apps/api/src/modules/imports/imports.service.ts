// Starting, confirming and looking at catalogue imports (ADR 0026). The work itself is done
// by the jobs in import-jobs.ts. Runs in the shop's tenant context, for owners and admins.
import { randomBytes } from 'node:crypto';
import {
  ErrorCode,
  IMPORT_CHECK_VALID_HOURS,
  type Import,
  type ImportRow,
  type ImportRowsQuery,
  type ImportRowsResponse,
  type StartImportRequest,
  type StartImportResponse,
} from '@stockroom/shared';
import { Types, type ClientSession, type QueryFilter } from 'mongoose';
import { AppError, notFoundError } from '../../lib/errors.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { objectId } from '../catalogue/catalogue.service.ts';
import { reachStorage, requireStorage, UPLOAD_URL_SECONDS } from '../catalogue/images.service.ts';
import { StoredObjectModel } from '../catalogue/stored-object.model.ts';
import type { Jobs } from '../jobs/jobs.service.ts';
import { getOrganisation, inTransaction, lockOrg } from '../orgs/orgs.service.ts';
import { UserModel } from '../users/user.model.ts';
import {
  CHANGING_ACTIONS,
  countsOf,
  ImportModel,
  ImportRowModel,
  type ImportDocument,
  type ImportRowDocument,
} from './import.model.ts';

/** The member importing. Imports are never made with an API key. */
export interface ImportActor {
  orgId: Types.ObjectId;
  userId: string;
}

const CONTENT_TYPE = 'text/csv';
/** After this the sweep deletes the file: long after the check, even one that had to retry. */
const KEEP_FILE_MS = 2 * 60 * 60_000;
/** How long after starting the upload the check can be asked for. */
const UPLOAD_WITHIN_MS = 15 * 60_000;
const LIST_LENGTH = 10;

// ---------------------------------------------------------------------------------------
// Steps

/** Step 1: a place to upload the file to. One import at a time per shop. */
export async function startImport(
  { orgId, userId }: ImportActor,
  storage: ObjectStorage | null,
  { fileName, size }: StartImportRequest,
): Promise<StartImportResponse> {
  const store = requireStorage(storage);
  const now = new Date();
  const fileKey = `orgs/${orgId.toString()}/imports/${randomBytes(16).toString('base64url')}`;
  const { doc, replaced } = await inTransaction(async (session) => {
    await lockOrg(orgId, session);
    const replaced = await makeRoom(orgId, now, session);
    const { currency } = await getOrganisation(orgId);
    const [doc] = await ImportModel.create(
      [
        {
          fileName,
          size,
          fileKey,
          currency,
          status: 'uploading',
          startedBy: userId,
          createdAt: now,
        },
      ],
      { session },
    );
    if (doc === undefined) throw new Error('Import was not created');
    // Every file in the bucket has a record that says when it goes (ADR 0018).
    const expiresAt = new Date(now.getTime() + UPLOAD_WITHIN_MS);
    const deleteAfter = new Date(now.getTime() + KEEP_FILE_MS);
    await StoredObjectModel.create(
      [{ kind: 'import', key: fileKey, contentType: CONTENT_TYPE, size, expiresAt, deleteAfter }],
      { session },
    );
    return { doc, replaced };
  });
  if (replaced.length > 0) await deleteRows(orgId, replaced);
  const url = await reachStorage(() =>
    store.presignUpload(fileKey, { contentType: CONTENT_TYPE, size }, UPLOAD_URL_SECONDS),
  );
  return {
    import: await toImportDto(doc),
    upload: {
      url,
      contentType: CONTENT_TYPE,
      expiresAt: new Date(now.getTime() + UPLOAD_URL_SECONDS * 1000).toISOString(),
    },
  };
}

/** Step 2, after the browser's PUT: has the file read and checked. Changes nothing yet. */
export async function checkImport(
  { orgId }: ImportActor,
  storage: ObjectStorage | null,
  id: string,
  jobs: Jobs,
): Promise<Import> {
  const store = requireStorage(storage);
  const found = await findImport(orgId, id);
  if (found.status !== 'uploading') throw notReady(found);
  const stored = await reachStorage(() => store.head(found.fileKey));
  if (stored?.size !== found.size) {
    throw new AppError(422, ErrorCode.UPLOAD_INVALID, 'Upload not accepted', {
      detail: 'The file has not arrived completely. Upload it again.',
    });
  }
  const { doc, job } = await inTransaction(async (session) => {
    const doc = await ImportModel.findOneAndUpdate(
      { orgId, _id: found._id, status: 'uploading' },
      { $set: { status: 'checking' } },
      { returnDocument: 'after', session },
    );
    if (doc === null) throw notReady(await findImport(orgId, id));
    const payload = { orgId: orgId.toString(), importId: doc._id.toString() };
    return { doc, job: await jobs.create({ type: 'import.check', orgId, payload }, session) };
  });
  jobs.ring(job);
  return toImportDto(doc);
}

/** Step 3, confirmed by a person: applies the rows. Also continues one that stopped. */
export async function applyImport(
  { orgId, userId }: ImportActor,
  id: string,
  jobs: Jobs,
): Promise<Import> {
  const found = await findImport(orgId, id);
  const now = new Date();
  const { doc, job } = await inTransaction(async (session) => {
    await lockOrg(orgId, session);
    const current = await ImportModel.findOne({ orgId, _id: found._id }).session(session);
    if (current === null) throw noSuchImport();
    if (current.status !== 'ready' && current.status !== 'stopped') throw notReady(current);
    if (applyBefore(current) <= now) {
      throw importNotReady('The check is more than a day old. Upload the file again.');
    }
    if ((await getOrganisation(orgId)).currency !== current.currency) {
      throw importNotReady("The shop's currency has changed. Upload the file again.");
    }
    if (totalOf(current) === 0) throw importNotReady('This file changes nothing.');
    // A stopped import may have been overtaken by a newer one.
    if (current.status === 'stopped') await makeRoom(orgId, now, session);

    const doc = await ImportModel.findOneAndUpdate(
      { orgId, _id: current._id, status: current.status },
      { $set: { status: 'applying', problem: null, appliedBy: userId }, $inc: { run: 1 } },
      { returnDocument: 'after', session },
    );
    if (doc === null) throw notReady(current);
    return { doc, job: await jobs.create(applyJob(doc, 1), session) };
  });
  jobs.ring(job);
  await audit({
    action: AuditAction.IMPORT_APPLIED,
    orgId,
    actorUserId: userId,
    targetType: 'import',
    targetId: doc._id.toString(),
    meta: { fileName: doc.fileName, ...countsOf(doc) },
  });
  return toImportDto(doc);
}

/** Before it is applied. After that there is no way back, so there is nothing to cancel. */
export async function cancelImport({ orgId }: ImportActor, id: string): Promise<void> {
  const found = await findImport(orgId, id);
  const cancelled = await ImportModel.findOneAndUpdate(
    { orgId, _id: found._id, status: { $in: ['uploading', 'checking', 'ready'] } },
    { $set: { status: 'cancelled', finishedAt: new Date() } },
  );
  if (cancelled === null) throw notReady(await findImport(orgId, id));
  await deleteRows(orgId, [found._id]);
}

/** One part of applying: the job hands on to the next part when its time is up. */
export function applyJob({ orgId, _id, run }: ImportDocument, part: number) {
  const importId = _id.toString();
  return {
    type: 'import.apply' as const,
    orgId,
    payload: { orgId: orgId.toString(), importId, run, part },
    key: `import:${importId}:${String(run)}:${String(part)}`,
  };
}

export async function deleteRows(
  orgId: Types.ObjectId,
  importIds: readonly Types.ObjectId[],
): Promise<void> {
  await ImportRowModel.deleteMany({ orgId, importId: { $in: importIds } });
}

// ---------------------------------------------------------------------------------------
// Reading

export async function listImports(orgId: Types.ObjectId): Promise<Import[]> {
  const docs = await ImportModel.find({ orgId }).sort({ _id: -1 }).limit(LIST_LENGTH);
  return Promise.all(docs.map(toImportDto));
}

export async function getImport(orgId: Types.ObjectId, id: string): Promise<Import> {
  return toImportDto(await findImport(orgId, id));
}

export async function listImportRows(
  orgId: Types.ObjectId,
  id: string,
  { show, after, limit }: ImportRowsQuery,
): Promise<ImportRowsResponse> {
  const { _id: importId } = await findImport(orgId, id);
  const filter: QueryFilter<ImportRowDocument> = { orgId, importId, row: { $gt: after } };
  if (show === 'problems') filter.$or = [{ action: 'error' }, { result: 'failed' }];
  if (show === 'changes') filter.action = { $in: [...CHANGING_ACTIONS] };
  const found = await ImportRowModel.find(filter)
    .sort({ row: 1 })
    .limit(limit + 1);
  const page = found.slice(0, limit);
  return {
    rows: page.map(toRowDto),
    nextAfter: found.length > limit ? (page.at(-1)?.row ?? null) : null,
  };
}

// ---------------------------------------------------------------------------------------

/**
 * Refuses while another import is being worked on or waits for an answer. One that was
 * left behind (never uploaded, or checked too long ago) is cancelled instead.
 */
async function makeRoom(
  orgId: Types.ObjectId,
  now: Date,
  session: ClientSession,
): Promise<Types.ObjectId[]> {
  const open = await ImportModel.find({
    orgId,
    status: { $in: ['uploading', 'checking', 'ready', 'applying'] },
  }).session(session);
  const inTheWay = open.find(
    (doc) =>
      doc.status === 'checking' ||
      doc.status === 'applying' ||
      (doc.status === 'ready' && applyBefore(doc) > now),
  );
  if (inTheWay !== undefined) {
    throw new AppError(409, ErrorCode.IMPORT_IN_PROGRESS, 'Another import is open', {
      detail:
        inTheWay.status === 'ready'
          ? `"${inTheWay.fileName}" is checked and waits to be imported. Import or cancel it first.`
          : `"${inTheWay.fileName}" is still being worked on. Wait until it has finished.`,
    });
  }
  const leftBehind = open.map((doc) => doc._id);
  await ImportModel.updateMany(
    { orgId, _id: { $in: leftBehind } },
    { $set: { status: 'cancelled', finishedAt: now } },
    { session },
  );
  return leftBehind;
}

async function findImport(orgId: Types.ObjectId, id: string): Promise<ImportDocument> {
  const doc = await ImportModel.findOne({ orgId, _id: objectId(id, 'No such import.') });
  if (doc === null) throw noSuchImport();
  return doc;
}

const noSuchImport = () => notFoundError('No such import.');

function importNotReady(detail: string): AppError {
  return new AppError(409, ErrorCode.IMPORT_NOT_READY, 'Not possible now', { detail });
}

const notReady = ({ status }: ImportDocument) =>
  importNotReady(`This can't be done with an import that is ${status}.`);

/** Null only before the check, when nobody can apply it yet. */
function applyBefore({ checkedAt, createdAt }: ImportDocument): Date {
  return new Date((checkedAt ?? createdAt).getTime() + IMPORT_CHECK_VALID_HOURS * 3_600_000);
}

function totalOf(doc: ImportDocument): number {
  const counts = countsOf(doc);
  if (counts === null) return 0;
  return CHANGING_ACTIONS.reduce((sum, action) => sum + counts[action], 0);
}

async function toImportDto(doc: ImportDocument): Promise<Import> {
  const user = await UserModel.findById(doc.startedBy, { name: 1 });
  const canApply = doc.status === 'ready' || doc.status === 'stopped';
  return {
    id: doc._id.toString(),
    fileName: doc.fileName,
    status: doc.status,
    problem: doc.problem ?? null,
    ignoredColumns: [...doc.ignoredColumns],
    counts: countsOf(doc),
    progress: { applied: doc.applied, failed: doc.failed, total: totalOf(doc) },
    startedBy: user?.name ?? null,
    createdAt: doc.createdAt.toISOString(),
    applyBefore: canApply ? applyBefore(doc).toISOString() : null,
    finishedAt: doc.finishedAt?.toISOString() ?? null,
  };
}

function toRowDto(doc: ImportRowDocument): ImportRow {
  return {
    row: doc.row,
    sku: doc.sku,
    name: doc.name,
    action: doc.action,
    result: doc.result ?? null,
    problems: doc.problems.map(({ column, message }) => ({ column: column ?? null, message })),
    changes: doc.changes.map(({ column, from, to }) => ({ column, from: from ?? null, to })),
  };
}

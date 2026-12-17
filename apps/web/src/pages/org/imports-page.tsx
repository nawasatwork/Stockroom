// Importing products from a CSV file (owners and admins): what the file must look like, the
// upload, and the latest imports.
import {
  importsResponseSchema,
  MAX_IMPORT_ROWS,
  type Import,
  type ImportStatus,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button, Card, ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { Pill } from '../../components/webhook-ui.tsx';
import { api } from '../../lib/api.ts';
import { canEditCatalogue } from '../../lib/catalogue.ts';
import {
  checkImportFile,
  downloadCsv,
  IMPORT_STATUS_LABELS,
  IMPORT_TEMPLATE,
  isWorking,
  uploadImport,
} from '../../lib/imports.ts';
import { formatDate } from '../sessions-page.tsx';
import { useOrg } from './org-layout.tsx';

export const importsQueryKey = (orgId: string) => ['org', orgId, 'imports'] as const;
export const importQueryKey = (orgId: string, importId: string) =>
  [...importsQueryKey(orgId), importId] as const;

export function ImportsPage() {
  const { org, role } = useOrg();
  const editor = canEditCatalogue(role);
  const imports = useQuery({
    queryKey: importsQueryKey(org.id),
    queryFn: () => api('GET', `/api/orgs/${org.id}/imports`, { schema: importsResponseSchema }),
    staleTime: 0,
    enabled: editor,
    refetchInterval: (query) =>
      query.state.data?.imports.some(({ status }) => isWorking(status)) ? 2_000 : false,
  });

  if (!editor) return <Notice>Only an owner or admin can import products.</Notice>;
  if (imports.isPending) return <Loading />;
  if (imports.isError) return <ErrorNotice error={imports.error} />;

  return (
    <div className="space-y-6">
      <div>
        <Link className="text-sm text-slate-600 hover:underline" to=".." relative="path">
          ← Products
        </Link>
        <h2 className="mt-1 text-xl font-semibold">Import products</h2>
      </div>
      {imports.data.available ? (
        <Upload />
      ) : (
        <Notice tone="warning">
          File storage is not set up on this server, so imports are off.
        </Notice>
      )}
      <Columns currency={org.currency} />
      {imports.data.imports.length > 0 && <Latest imports={imports.data.imports} />}
    </div>
  );
}

function Upload() {
  const { org } = useOrg();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [fileError, setFileError] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: (file: File) => uploadImport(org.id, file),
    onSuccess: (started) => {
      queryClient.setQueryData(importQueryKey(org.id, started.id), started);
      void navigate(started.id);
    },
    onError: () => queryClient.invalidateQueries({ queryKey: importsQueryKey(org.id) }),
  });
  return (
    <Card className="max-w-2xl space-y-3">
      <p className="text-sm text-slate-600">
        Choose a CSV file. You will see what it would change, and any mistakes in it, before
        anything happens.
      </p>
      {fileError !== null && <Notice tone="error">{fileError}</Notice>}
      <ErrorNotice error={upload.error} />
      <label
        htmlFor="import-file"
        className={`inline-block rounded-control bg-brand-700 px-4 py-2 text-sm font-medium text-white focus-within:ring-2 focus-within:ring-brand-300 ${
          upload.isPending ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-brand-800'
        }`}
      >
        {upload.isPending ? 'Uploading…' : 'Choose file'}
        <input
          id="import-file"
          type="file"
          accept=".csv,.tsv,.txt,text/csv"
          className="sr-only"
          disabled={upload.isPending}
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file === undefined) return;
            const problem = checkImportFile(file);
            setFileError(problem);
            if (problem === null) upload.mutate(file);
            // Choosing the same file again, once corrected, should upload it again.
            event.target.value = '';
          }}
        />
      </label>
    </Card>
  );
}

function Columns({ currency }: { currency: string }) {
  const columns = [
    ['sku', 'Required. A SKU you already have is updated; another one is added.'],
    ['name', 'Required for a new SKU. New SKUs with the same name become variants of one product.'],
    ['variant', 'What tells it apart, like "Red / L". Leave it empty if there is only one.'],
    ['description', 'Shown on the shop page.'],
    ['price', `Required for a new SKU. In ${currency}, like 19.99, without a currency sign.`],
    ['stock', 'How many are in the shop now, including those reserved for orders.'],
    ['status', 'draft, active or archived. New products are drafts unless you say otherwise.'],
  ] as const;
  return (
    <Card className="max-w-2xl space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">What the file looks like</h3>
        <Button
          tone="secondary"
          onClick={() => {
            downloadCsv('stockroom-template.csv', IMPORT_TEMPLATE);
          }}
        >
          Download a template
        </Button>
      </div>
      <p className="text-slate-600">
        The first line names the columns, in any order. Leave out columns you don&apos;t need. An
        empty cell changes nothing, and products that aren&apos;t in the file stay as they are. Up
        to {MAX_IMPORT_ROWS.toLocaleString('en')} rows and 5 MB.
      </p>
      <dl className="space-y-2">
        {columns.map(([name, text]) => (
          <div key={name} className="grid gap-x-4 sm:grid-cols-[7rem_1fr]">
            <dt>
              <code>{name}</code>
            </dt>
            <dd className="text-slate-600">{text}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

const STATUS_TONES: Record<ImportStatus, 'good' | 'busy' | 'bad' | 'off'> = {
  uploading: 'off',
  checking: 'busy',
  ready: 'busy',
  applying: 'busy',
  done: 'good',
  failed: 'bad',
  stopped: 'bad',
  cancelled: 'off',
};

function Latest({ imports }: { imports: Import[] }) {
  return (
    <section className="space-y-3">
      <h3 className="font-semibold">Latest imports</h3>
      <ul className="divide-y divide-slate-200 rounded-panel border border-slate-200 bg-white shadow-panel">
        {imports.map((item) => (
          <li key={item.id} className="flex items-center justify-between gap-4 px-6 py-3 text-sm">
            <div className="min-w-0">
              <Link className="font-medium break-all text-brand-700 hover:underline" to={item.id}>
                {item.fileName}
              </Link>
              <p className="text-slate-600">
                {formatDate(item.createdAt)}
                {item.startedBy !== null && ` · ${item.startedBy}`}
              </p>
            </div>
            <Pill tone={STATUS_TONES[item.status]}>{IMPORT_STATUS_LABELS[item.status]}</Pill>
          </li>
        ))}
      </ul>
    </section>
  );
}

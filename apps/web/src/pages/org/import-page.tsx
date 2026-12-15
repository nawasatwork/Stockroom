// One import: what the file would change, the confirmation, the progress and the result.
import { importRowsResponseSchema, importSchema, type Import } from '@stockroom/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { SelectField } from '../../components/catalogue-ui.tsx';
import { Button, ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { Pill } from '../../components/webhook-ui.tsx';
import { api } from '../../lib/api.ts';
import { withFilter } from '../../lib/catalogue.ts';
import {
  changesText,
  changeText,
  downloadCsv,
  IMPORT_ACTION_LABELS,
  isWorking,
  problemReport,
  problemText,
} from '../../lib/imports.ts';
import { formatDate } from '../sessions-page.tsx';
import { importQueryKey, importsQueryKey } from './imports-page.tsx';
import { useOrg } from './org-layout.tsx';

export function ImportPage() {
  const { org } = useOrg();
  const { importId = '' } = useParams();
  const found = useQuery({
    queryKey: importQueryKey(org.id, importId),
    queryFn: () => api('GET', `/api/orgs/${org.id}/imports/${importId}`, { schema: importSchema }),
    staleTime: 0,
    refetchInterval: (query) =>
      query.state.data !== undefined && isWorking(query.state.data.status) ? 1_000 : false,
  });

  if (found.isPending) return <Loading />;
  if (found.isError) return <ErrorNotice error={found.error} />;
  const item = found.data;
  return (
    <div className="space-y-6">
      <div>
        <Link className="text-sm text-slate-600 hover:underline" to=".." relative="path">
          ← Import products
        </Link>
        <h2 className="mt-1 text-xl font-semibold break-all">{item.fileName}</h2>
        <p className="text-sm text-slate-500">
          {formatDate(item.createdAt)}
          {item.startedBy !== null && ` · ${item.startedBy}`}
        </p>
      </div>
      <Status item={item} />
      {item.ignoredColumns.length > 0 && (
        <Notice>
          These columns are not known and were left out: {item.ignoredColumns.join(', ')}.
        </Notice>
      )}
      {item.counts !== null && item.status !== 'cancelled' && <Rows item={item} />}
    </div>
  );
}

function Status({ item }: { item: Import }) {
  const { org } = useOrg();
  const queryClient = useQueryClient();
  const path = `/api/orgs/${org.id}/imports/${item.id}`;
  // Under the list's key, so the list, this import and its rows are all refreshed.
  const refresh = () => queryClient.invalidateQueries({ queryKey: importsQueryKey(org.id) });
  const apply = useMutation({
    mutationFn: () => api('POST', `${path}/apply`, { body: {}, schema: importSchema }),
    onSettled: refresh,
  });
  const cancel = useMutation({
    mutationFn: () => api('POST', `${path}/cancel`, { body: {} }),
    onSettled: refresh,
  });

  const changes = changesText(item);
  const { applied, failed, total } = item.progress;
  const errors = item.counts?.error ?? 0;
  const importButton = (label: string) => (
    <Button
      disabled={apply.isPending}
      onClick={() => {
        apply.mutate();
      }}
    >
      {apply.isPending ? 'Starting…' : label}
    </Button>
  );
  const cancelButton = (
    <Button
      tone="secondary"
      disabled={cancel.isPending}
      onClick={() => {
        cancel.mutate();
      }}
    >
      Cancel
    </Button>
  );

  switch (item.status) {
    case 'uploading':
      return (
        <Notice tone="warning">This file was never uploaded completely. Choose it again.</Notice>
      );
    case 'checking':
      return <Loading label="Checking the file. Nothing has been changed yet." />;
    case 'cancelled':
      return <Notice>This import was cancelled. It changed nothing.</Notice>;
    case 'failed':
      return (
        <Notice tone="error">
          {item.problem ?? 'This file can’t be used.'} Nothing was changed.
        </Notice>
      );
    case 'ready':
      return (
        <div className="space-y-4">
          <Notice tone={changes === null ? 'info' : 'success'}>
            <p className="font-medium">
              {changes === null ? 'This file changes nothing.' : `Ready to import: ${changes}.`}
            </p>
            <p>
              Nothing has been changed yet.
              {errors > 0 &&
                ` ${String(errors)} ${errors === 1 ? 'row has a problem and is' : 'rows have problems and are'} left out.`}
              {changes !== null &&
                item.applyBefore !== null &&
                ` This check can be used until ${formatDate(item.applyBefore)}.`}
            </p>
          </Notice>
          <ErrorNotice error={apply.error ?? cancel.error} />
          <div className="flex gap-3">
            {changes !== null &&
              importButton(`Import ${String(total)} ${total === 1 ? 'row' : 'rows'}`)}
            {cancelButton}
          </div>
        </div>
      );
    case 'applying': {
      const done = applied + failed;
      return (
        <div className="space-y-2" aria-live="polite">
          <p className="text-sm font-medium">
            Importing: {done} of {total} rows
          </p>
          <progress className="h-2 w-full max-w-xl" value={done} max={total} />
          <p className="text-sm text-slate-500">You can leave this page; the import goes on.</p>
        </div>
      );
    }
    case 'stopped':
      return (
        <div className="space-y-4">
          <Notice tone="error">
            {item.problem} {applied} of {total} rows are imported. Continue, and the others follow.
          </Notice>
          <ErrorNotice error={apply.error} />
          {importButton('Continue')}
        </div>
      );
    case 'done':
      return (
        <Notice tone={failed > 0 ? 'warning' : 'success'}>
          <p className="font-medium">
            {applied} {applied === 1 ? 'row' : 'rows'} imported
            {failed > 0 && `, ${String(failed)} could not be`}.
          </p>
          <Link className="underline" to="../.." relative="path">
            Go to the products
          </Link>
        </Notice>
      );
  }
}

const SHOW = ['all', 'problems', 'changes'] as const;

function Rows({ item }: { item: Import }) {
  const { org } = useOrg();
  const [search, setSearch] = useSearchParams();
  const show = SHOW.find((value) => value === search.get('show')) ?? 'all';
  const rows = useInfiniteQuery({
    // The status is part of the key: rows get their results while the import runs.
    queryKey: [...importQueryKey(org.id, item.id), 'rows', show, item.status],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      api(
        'GET',
        `/api/orgs/${org.id}/imports/${item.id}/rows?show=${show}&after=${String(pageParam)}`,
        { schema: importRowsResponseSchema },
      ),
    getNextPageParam: (last) => last.nextAfter ?? undefined,
  });
  const report = useMutation({
    mutationFn: () => problemReport(org.id, item.id),
    onSuccess: (text) => {
      downloadCsv(`problems-${item.fileName.replace(/\.\w+$/, '')}.csv`, text);
    },
  });
  const list = rows.data?.pages.flatMap((page) => page.rows) ?? [];
  const problems = (item.counts?.error ?? 0) + item.progress.failed;

  return (
    <section className="space-y-3" aria-labelledby="rows-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h3 id="rows-heading" className="font-semibold">
          Rows
        </h3>
        <div className="flex items-end gap-3">
          {problems > 0 && (
            <Button
              tone="secondary"
              disabled={report.isPending}
              onClick={() => {
                report.mutate();
              }}
            >
              Download problems
            </Button>
          )}
          <SelectField
            label="Show"
            name="show"
            value={show === 'all' ? '' : show}
            onChange={(event) => {
              setSearch((current) => withFilter(current, 'show', event.target.value), {
                replace: true,
              });
            }}
          >
            <option value="">All rows</option>
            <option value="problems">Problems ({problems})</option>
            <option value="changes">Changes ({item.progress.total})</option>
          </SelectField>
        </div>
      </div>
      <ErrorNotice error={rows.error ?? report.error} />
      {rows.isPending && <Loading />}
      {rows.isSuccess && list.length === 0 && (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white px-6 py-10 text-center text-sm text-slate-600">
          No rows like this.
        </p>
      )}
      {list.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th className="px-4 py-3 font-medium">Row</th>
                <th className="px-4 py-3 font-medium">SKU</th>
                <th className="px-4 py-3 font-medium">Name</th>
                <th className="px-4 py-3 font-medium">What</th>
                <th className="px-4 py-3 font-medium">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {list.map((row) => {
                const bad = row.problems.length > 0;
                return (
                  <tr key={row.row} className="align-top">
                    <td className="px-4 py-3 text-slate-500">{row.row}</td>
                    <td className="px-4 py-3 break-all">{row.sku === '' ? '—' : row.sku}</td>
                    <td className="px-4 py-3">{row.name === '' ? '—' : row.name}</td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <Pill tone={bad ? 'bad' : row.action === 'unchanged' ? 'off' : 'good'}>
                        {row.result === 'failed'
                          ? 'Not imported'
                          : IMPORT_ACTION_LABELS[row.action]}
                      </Pill>
                    </td>
                    <td className="px-4 py-3">
                      {bad ? (
                        <ul className="text-rose-700">
                          {row.problems.map((problem) => (
                            <li key={problemText(problem)}>{problemText(problem)}</li>
                          ))}
                        </ul>
                      ) : (
                        <ul className="text-slate-600">
                          {row.changes.map((change) => (
                            <li key={change.column}>{changeText(change)}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {rows.hasNextPage && (
        <Button
          tone="secondary"
          disabled={rows.isFetchingNextPage}
          onClick={() => {
            void rows.fetchNextPage();
          }}
        >
          {rows.isFetchingNextPage ? 'Loading…' : 'Show more rows'}
        </Button>
      )}
    </section>
  );
}

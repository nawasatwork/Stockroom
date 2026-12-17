// The public API's documentation, for everyone (ADR 0029 §6). The reference is drawn from
// the document that the API makes from its own code.
import { useQuery } from '@tanstack/react-query';
import { Fragment } from 'react';
import { Card, ErrorNotice, Loading, PageTitle, TEXT_LINK } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import {
  curlFor,
  describeField,
  endpointsByTag,
  exampleOf,
  fieldRows,
  jsonBody,
  openApiSchema,
  typeText,
  type Endpoint,
  type FieldRow,
  type OpenApi,
} from '../lib/openapi.ts';

const DOCUMENT_PATH = '/api/v1/openapi.json';
const DOCS = 'https://github.com/nawasatwork/Stockroom/blob/main/docs';

export function DevelopersPage() {
  const document = useQuery({
    queryKey: ['openapi'],
    queryFn: () => api('GET', DOCUMENT_PATH, { schema: openApiSchema }),
    staleTime: Infinity,
  });

  return (
    <div className="space-y-8">
      <PageTitle subtitle="Let another program read and change a shop's products, stock and orders.">
        Stockroom API
      </PageTitle>
      <GettingStarted />
      {document.isPending && <Loading />}
      {document.isError && <ErrorNotice error={document.error} />}
      {document.isSuccess && <Reference doc={document.data} />}
    </div>
  );
}

function GettingStarted() {
  return (
    <Card className="space-y-4 text-sm text-slate-700">
      <h2 className="text-lg font-semibold text-slate-900">Start here</h2>
      <ol className="list-decimal space-y-2 pl-5">
        <li>
          In the dashboard, open your organisation, go to <strong>API keys</strong> and make a key
          with only the permissions your program needs.
        </li>
        <li>Send the key with every request, in the Authorization header:</li>
      </ol>
      <Code label="First request">
        {`curl "${window.location.origin}/api/v1/shop" \\\n  -H "Authorization: Bearer srk_..."`}
      </Code>
      <ul className="list-disc space-y-2 pl-5">
        <li>
          <strong>Amounts</strong> are whole numbers in the currency's smallest unit: 1500 is 15.00
          USD.
        </li>
        <li>
          <strong>No answer? Send it again.</strong> Placing an order and changing stock need an{' '}
          <Mono>Idempotency-Key</Mono>: a new random value for each new request, and the same value
          when you repeat one. It then happens only once.
        </li>
        <li>
          <strong>Limits:</strong> 60 requests in any 60 seconds and 5,000 a day for the whole shop.
          Over it, the answer is 429, and <Mono>Retry-After</Mono> says how many seconds to wait.
        </li>
        <li>
          <strong>Errors</strong> are JSON. Decide by <Mono>code</Mono>: the texts may change.{' '}
          <DocLink href={`${DOCS}/problems.md`}>All codes</DocLink>
        </li>
        <li>
          <strong>New orders</strong> are better followed with{' '}
          <DocLink href={`${DOCS}/WEBHOOKS.md`}>webhooks</DocLink> than by asking again and again.
        </li>
      </ul>
      <p>
        In Windows PowerShell write <Mono>curl.exe</Mono>, and use Git Bash for the examples with a
        body. For tools: <DocLink href={DOCUMENT_PATH}>the OpenAPI 3.1 document</DocLink>.
      </p>
    </Card>
  );
}

function Reference({ doc }: { doc: OpenApi }) {
  const groups = endpointsByTag(doc);
  return (
    <>
      <nav aria-label="Contents" className="text-sm">
        <ul className="flex flex-wrap gap-x-4 gap-y-1">
          {groups.map(({ tag }) => (
            <li key={tag}>
              <a className="text-brand-700 hover:underline" href={`#${tag.toLowerCase()}`}>
                {tag}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      {groups.map(({ tag, endpoints }) => (
        <section key={tag} aria-labelledby={tag.toLowerCase()} className="space-y-3">
          <h2 id={tag.toLowerCase()} className="scroll-mt-4 text-lg font-semibold">
            {tag}
          </h2>
          {endpoints.map((endpoint) => (
            <EndpointDetails key={endpoint.operation.operationId} doc={doc} endpoint={endpoint} />
          ))}
        </section>
      ))}
    </>
  );
}

const METHOD_TONES: Record<string, string> = {
  get: 'bg-sky-100 text-sky-800',
  post: 'bg-emerald-100 text-emerald-800',
  patch: 'bg-amber-100 text-amber-800',
};

function EndpointDetails({ doc, endpoint }: { doc: OpenApi; endpoint: Endpoint }) {
  const { method, path, operation } = endpoint;
  const body = jsonBody(operation.requestBody?.content);
  const answers = Object.entries(operation.responses);
  const [okStatus, ok] = answers.find(([status]) => status.startsWith('2')) ?? [];
  const answer = jsonBody(ok?.content);
  const parameters: FieldRow[] = operation.parameters.map((p) => ({
    name: p.name,
    type: `${typeText(doc, p.schema)}, in the ${PLACES[p.in]}`,
    required: p.required,
    description: describeField({ ...p.schema, description: p.description }),
  }));

  return (
    <details className="rounded-panel border border-slate-200 bg-white shadow-panel">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
        <span
          className={`rounded px-2 py-0.5 font-mono text-xs font-semibold uppercase ${METHOD_TONES[method] ?? ''}`}
        >
          {method}
        </span>
        <code className="font-medium break-all">{path}</code>
        <span className="text-slate-600">{operation.summary}</span>
      </summary>
      <div className="space-y-4 border-t border-slate-200 px-4 py-4 text-sm text-slate-700">
        <p>
          {operation.description !== undefined && (
            <>
              <WithCode text={operation.description} />{' '}
            </>
          )}
          {operation['x-permission'] === null ? (
            'Any key may do this.'
          ) : (
            <>
              Needs the permission <Mono>{operation['x-permission']}</Mono>.
            </>
          )}
        </p>
        {parameters.length > 0 && <FieldTable title="Parameters" rows={parameters} />}
        {body !== undefined && <FieldTable title="Body" rows={fieldRows(doc, body)} />}
        <Code label="Example">{curlFor(doc, endpoint, window.location.origin)}</Code>
        {answer !== undefined && (
          <Code label={`Answer (${okStatus ?? ''})`}>
            {JSON.stringify(exampleOf(doc, answer), null, 2)}
          </Code>
        )}
        <div>
          <h3 className="font-medium text-slate-900">Errors</h3>
          <ul className="mt-1 space-y-1">
            {answers
              .filter(([status]) => !status.startsWith('2'))
              .map(([status, { description }]) => (
                <li key={status}>
                  {status}: <WithCode text={description} />
                </li>
              ))}
          </ul>
        </div>
      </div>
    </details>
  );
}

const PLACES = { path: 'path', query: 'query', header: 'header' } as const;

function FieldTable({ title, rows }: { title: string; rows: FieldRow[] }) {
  return (
    <div>
      <h3 className="font-medium text-slate-900">{title}</h3>
      <dl className="mt-1 divide-y divide-slate-100">
        {rows.map((row) => (
          <div key={row.name} className="py-2 sm:grid sm:grid-cols-[16rem_1fr] sm:gap-4">
            <dt>
              <code className="break-all">{row.name}</code>
              <span className="block text-xs text-slate-600">
                {row.type}
                {row.required ? '' : ', optional'}
              </span>
            </dt>
            <dd>
              <WithCode text={row.description} />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** Text in which `this` is shown as code. */
function WithCode({ text }: { text: string }) {
  return text
    .split('`')
    .map((part, i) =>
      i % 2 === 1 ? <Mono key={i}>{part}</Mono> : <Fragment key={i}>{part}</Fragment>,
    );
}

function Mono({ children }: { children: string }) {
  return <code className="rounded bg-slate-100 px-1 py-0.5 text-xs">{children}</code>;
}

function Code({ label, children }: { label: string; children: string }) {
  return (
    <figure>
      <figcaption className="text-sm font-medium text-slate-900">{label}</figcaption>
      {/* Can be scrolled, so it must be reachable with the keyboard. */}
      <pre
        tabIndex={0}
        aria-label={label}
        className="mt-1 overflow-x-auto rounded border border-slate-200 bg-slate-50 p-3 text-xs"
      >
        {children}
      </pre>
    </figure>
  );
}

function DocLink({ href, children }: { href: string; children: string }) {
  return (
    <a className={TEXT_LINK} href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

// "/": what Stockroom is and the way into the demo when signed out; your organisations
// when signed in.
import {
  createOrgRequestSchema,
  meResponseSchema,
  orgResponseSchema,
  type CreateOrgRequest,
  type MeResponse,
} from '@stockroom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { CurrencySelect } from '../components/currency-select.tsx';
import {
  Button,
  Card,
  ErrorNotice,
  Field,
  Loading,
  Notice,
  PageTitle,
  PANEL,
  TEXT_LINK,
} from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { errorMessage, fieldErrors } from '../lib/api-error.ts';
import { ME_QUERY_KEY, switchUser, useMe } from '../lib/auth.ts';
import { readForm } from '../lib/form.ts';
import { pendingInvite } from '../lib/link-token.ts';

export function HomePage() {
  const me = useMe();
  if (me.isPending) return <Loading />;
  if (me.isError) return <ErrorNotice error={me.error} />;
  return me.data === null ? <Welcome /> : <Organisations me={me.data} />;
}

/** What a visitor sees first: what Stockroom is, and the demo one click away. */
function Welcome() {
  return (
    <div className="space-y-12 py-6 sm:py-10">
      <section className="max-w-3xl">
        <p className="text-sm font-semibold text-brand-700">
          A portfolio project, built in the open
        </p>
        <h1 className="mt-2 text-4xl font-bold tracking-tight text-balance sm:text-5xl">
          The back room of a small online shop
        </h1>
        <p className="mt-4 text-lg text-slate-600">
          Stockroom keeps a shop&apos;s products, stock and orders, takes payments, and lets a team
          work together, with an API for other programs. Every shop&apos;s data is kept apart from
          every other&apos;s.
        </p>
        <DemoButton />
        <p className="mt-4 text-sm text-slate-600">
          Or{' '}
          <Link className={TEXT_LINK} to="/sign-up">
            create an account
          </Link>{' '}
          or{' '}
          <Link className={TEXT_LINK} to="/sign-in">
            sign in
          </Link>
          .
        </p>
      </section>

      <section aria-labelledby="features">
        <h2 id="features" className="text-xl font-semibold tracking-tight">
          What it does
        </h2>
        <ul className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map(({ title, text }) => (
            <li key={title} className={`${PANEL} p-5`}>
              <h3 className="font-semibold">{title}</h3>
              <p className="mt-1 text-sm text-slate-600">{text}</p>
            </li>
          ))}
        </ul>
      </section>

      <p className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
        <Link className={TEXT_LINK} to="/developers">
          API documentation
        </Link>
        <a className={TEXT_LINK} href="https://github.com/nawasatwork/Stockroom">
          Source code on GitHub
        </a>
        <Link className={TEXT_LINK} to="/status">
          System status
        </Link>
      </p>
    </div>
  );
}

const FEATURES = [
  {
    title: 'Products and stock',
    text: 'Products with options, pictures and prices. Every change to stock is written in a ledger, with who made it and why.',
  },
  {
    title: 'Orders that never oversell',
    text: 'Orders from the shop, the phone and the API hold their stock the moment they are placed, even when many buyers want the last one.',
  },
  {
    title: 'Payments and refunds',
    text: 'Customers pay online (simulated here, Stripe in test mode); refunds go back the same way.',
  },
  {
    title: 'A team with roles',
    text: 'Owners, admins and staff, each allowed what their role needs, with invitations and an audit log.',
  },
  {
    title: 'Live and connected',
    text: 'New orders appear on their own. Webhooks tell other programs, and an API with keys lets them work with the shop.',
  },
  {
    title: 'Imports',
    text: 'A whole catalogue from a CSV file, checked row by row before anything changes.',
  },
] as const;

/** "Look around the demo" (ADR 0030): signed in at once, read-only, for an hour. */
function DemoButton() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const start = useMutation({
    mutationFn: () => api('POST', '/api/auth/demo', { schema: meResponseSchema }),
    onSuccess: (me) => {
      switchUser(queryClient, me);
      const shop = me.memberships[0]?.org;
      void navigate(shop === undefined ? '/' : `/orgs/${shop.id}/orders`);
    },
  });
  return (
    <div className="mt-8">
      <Button
        disabled={start.isPending}
        onClick={() => {
          start.mutate();
        }}
      >
        {start.isPending ? 'Opening the demo…' : 'Look around the demo'}
      </Button>
      <p className="mt-2 text-sm text-slate-600">
        No account needed. You see a sample shop for an hour; nothing can be changed.
      </p>
      {start.isError && (
        <div className="mt-3 max-w-xl">
          <ErrorNotice error={start.error} />
        </div>
      )}
    </div>
  );
}

function Organisations({ me }: { me: MeResponse }) {
  const invite = pendingInvite.get();
  return (
    <section className="space-y-6">
      <PageTitle subtitle={`Signed in as ${me.user.email}`}>Your organisations</PageTitle>

      {!me.user.emailVerified && (
        <Notice tone="warning">
          Verify your email address to create an organisation or accept an invitation. Open the link
          we sent you. <ResendVerificationButton />
        </Notice>
      )}
      {invite !== undefined && (
        <Notice>
          You have an invitation waiting.{' '}
          <Link className="font-medium underline" to="/accept-invite">
            Accept it
          </Link>
        </Notice>
      )}

      {me.memberships.length === 0 ? (
        <Card>
          <p className="text-slate-600">
            You're not in any organisation yet. Create one, or ask a colleague to invite you.
          </p>
        </Card>
      ) : (
        <ul className="divide-y divide-slate-200 rounded-panel border border-slate-200 bg-white shadow-panel">
          {me.memberships.map(({ org, role }) => (
            <li key={org.id}>
              <Link
                to={`/orgs/${org.id}`}
                className="flex items-center justify-between px-6 py-4 hover:bg-slate-50"
              >
                <span className="font-medium">{org.name}</span>
                <span className="text-sm text-slate-600">{role}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <CreateOrganisation disabled={!me.user.emailVerified} />
    </section>
  );
}

function CreateOrganisation({ disabled }: { disabled: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useMutation({
    mutationFn: (input: CreateOrgRequest) =>
      api('POST', '/api/orgs', { body: input, schema: orgResponseSchema }),
    onSuccess: async ({ org }) => {
      await queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void navigate(`/orgs/${org.id}`);
    },
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = readForm(createOrgRequestSchema, event.currentTarget);
    setErrors(form.ok ? {} : form.errors);
    if (form.ok) create.mutate(form.data);
  }

  return (
    <Card>
      <h2 className="font-semibold">Create an organisation</h2>
      <p className="mt-1 text-sm text-slate-600">One per shop. You'll be its owner.</p>
      <form className="mt-4 flex items-start gap-3" onSubmit={submit} noValidate>
        <div className="flex-1">
          <Field
            label="Name"
            name="name"
            placeholder="Acme Supplies"
            disabled={disabled}
            error={{ ...fieldErrors(create.error), ...errors }.name}
          />
        </div>
        <div className="w-56">
          <CurrencySelect disabled={disabled} />
        </div>
        <Button type="submit" className="mt-6" disabled={disabled || create.isPending}>
          Create
        </Button>
      </form>
      <div className="mt-3">
        <ErrorNotice error={create.error} />
      </div>
    </Card>
  );
}

export function ResendVerificationButton() {
  const resend = useMutation({
    mutationFn: () => api('POST', '/api/auth/resend-verification'),
  });
  if (resend.isSuccess) return <span className="font-medium">Sent. Check your inbox.</span>;
  return (
    <>
      <button
        type="button"
        className="font-medium underline disabled:opacity-50"
        disabled={resend.isPending}
        onClick={() => {
          resend.mutate();
        }}
      >
        Send it again
      </button>
      {resend.isError && <span className="ml-2">{errorMessage(resend.error)}</span>}
    </>
  );
}

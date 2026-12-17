// "/": a short introduction when signed out; your organisations when signed in.
import {
  createOrgRequestSchema,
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
  LinkButton,
  Loading,
  Notice,
  PageTitle,
} from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { errorMessage, fieldErrors } from '../lib/api-error.ts';
import { ME_QUERY_KEY, useMe } from '../lib/auth.ts';
import { readForm } from '../lib/form.ts';
import { pendingInvite } from '../lib/link-token.ts';

export function HomePage() {
  const me = useMe();
  if (me.isPending) return <Loading />;
  if (me.isError) return <ErrorNotice error={me.error} />;
  return me.data === null ? <Welcome /> : <Organisations me={me.data} />;
}

function Welcome() {
  return (
    <section className="py-10 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">Stockroom</h1>
      <p className="mx-auto mt-3 max-w-xl text-slate-600">
        Commerce operations for small shops: catalogue, inventory and orders, with your team. A
        portfolio project, built in the open.
      </p>
      <div className="mt-8 flex justify-center gap-3">
        <LinkButton to="/sign-up">Create an account</LinkButton>
        <LinkButton to="/sign-in" tone="secondary">
          Sign in
        </LinkButton>
      </div>
      <p className="mt-10 text-sm">
        <Link className="text-slate-600 underline" to="/status">
          System status
        </Link>
      </p>
    </section>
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

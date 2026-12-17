import { registerRequestSchema, type RegisterRequest } from '@stockroom/shared';
import { useMutation } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link, Navigate } from 'react-router';
import {
  Button,
  Card,
  DemoEmailNotice,
  ErrorNotice,
  Field,
  NarrowCard,
  Notice,
  PageTitle,
  TEXT_LINK,
} from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import { useMe } from '../../lib/auth.ts';
import { readForm } from '../../lib/form.ts';

export function SignUpPage() {
  const me = useMe();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const signUp = useMutation({
    mutationFn: (input: RegisterRequest) => api('POST', '/api/auth/register', { body: input }),
  });

  if (me.data) return <Navigate to="/" replace />;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = readForm(registerRequestSchema, event.currentTarget);
    setErrors(form.ok ? {} : form.errors);
    if (form.ok) signUp.mutate(form.data);
  }

  if (signUp.isSuccess) {
    // The same answer whether or not the address already had an account: the email says.
    return (
      <NarrowCard>
        <PageTitle>Check your email</PageTitle>
        <Card className="space-y-4">
          <p>
            We sent a link to <strong>{signUp.variables.email}</strong>. Open it to verify your
            address. You can already{' '}
            <Link className={TEXT_LINK} to="/sign-in">
              sign in
            </Link>
            .
          </p>
          <DemoEmailNotice />
        </Card>
      </NarrowCard>
    );
  }

  const shown = { ...fieldErrors(signUp.error), ...errors };
  return (
    <NarrowCard>
      <PageTitle>Create your account</PageTitle>
      <Card>
        <form className="space-y-4" onSubmit={submit} noValidate>
          <ErrorNotice error={signUp.error} />
          <Field label="Name" name="name" autoComplete="name" error={shown.name} />
          <Field label="Email" name="email" type="email" autoComplete="email" error={shown.email} />
          <Field
            label="Password"
            name="password"
            type="password"
            autoComplete="new-password"
            hint="At least 12 characters. A few random words make a strong one."
            error={shown.password}
          />
          <Button type="submit" className="w-full" disabled={signUp.isPending}>
            {signUp.isPending ? 'Creating…' : 'Create account'}
          </Button>
        </form>
      </Card>
      <div className="mt-4 space-y-3 text-sm">
        <Notice>Joining through an invite? Use the email address the invite was sent to.</Notice>
        <p>
          Already have an account?{' '}
          <Link className={TEXT_LINK} to="/sign-in">
            Sign in
          </Link>
        </p>
      </div>
    </NarrowCard>
  );
}

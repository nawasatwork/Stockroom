import {
  loginRequestSchema,
  loginResponseSchema,
  meResponseSchema,
  type LoginRequest,
} from '@stockroom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import {
  Button,
  Card,
  ErrorNotice,
  Field,
  NarrowCard,
  Notice,
  PageTitle,
} from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import { safeNext, switchUser, useMe } from '../../lib/auth.ts';
import { readForm } from '../../lib/form.ts';

export function SignInPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const me = useMe();
  const [errors, setErrors] = useState<Record<string, string>>({});

  const signIn = useMutation({
    mutationFn: (input: LoginRequest) =>
      api('POST', '/api/auth/login', { body: input, schema: loginResponseSchema }),
    onSuccess: async () => {
      // Everything cached belonged to "signed out": start fresh with the new user.
      switchUser(queryClient, await api('GET', '/api/me', { schema: meResponseSchema }));
      void navigate(next, { replace: true });
    },
  });

  if (me.data) return <Navigate to={next} replace />;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = readForm(loginRequestSchema, event.currentTarget);
    setErrors(form.ok ? {} : form.errors);
    if (form.ok) signIn.mutate(form.data);
  }

  const notice = params.get('notice');
  const shown = { ...fieldErrors(signIn.error), ...errors };
  return (
    <NarrowCard>
      <PageTitle>Sign in</PageTitle>
      <Card>
        <form className="space-y-4" onSubmit={submit} noValidate>
          {notice === 'password-reset' && (
            <Notice tone="success">Password changed. Sign in with your new password.</Notice>
          )}
          {notice === 'signed-out' && <Notice>Your session ended. Sign in again.</Notice>}
          <ErrorNotice error={signIn.error} />
          <Field label="Email" name="email" type="email" autoComplete="email" error={shown.email} />
          <Field
            label="Password"
            name="password"
            type="password"
            autoComplete="current-password"
            error={shown.password}
          />
          <Button type="submit" className="w-full" disabled={signIn.isPending}>
            {signIn.isPending ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
      </Card>
      <p className="mt-4 flex justify-between text-sm">
        <Link className="text-indigo-600" to="/forgot-password">
          Forgot your password?
        </Link>
        <Link className="text-indigo-600" to={`/sign-up?next=${encodeURIComponent(next)}`}>
          Create an account
        </Link>
      </p>
    </NarrowCard>
  );
}

// "Forgot password" (asks for the email) and "reset password" (the emailed link).
import {
  forgotPasswordRequestSchema,
  newPasswordSchema,
  type ForgotPasswordRequest,
} from '@stockroom/shared';
import { useMutation } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { z } from 'zod';
import {
  Button,
  Card,
  DemoEmailNotice,
  ErrorNotice,
  Field,
  NarrowCard,
  Notice,
  PageTitle,
} from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import { readForm } from '../../lib/form.ts';
import { useLinkToken } from '../../lib/link-token.ts';

export function ForgotPasswordPage() {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const request = useMutation({
    mutationFn: (input: ForgotPasswordRequest) =>
      api('POST', '/api/auth/forgot-password', { body: input }),
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = readForm(forgotPasswordRequestSchema, event.currentTarget);
    setErrors(form.ok ? {} : form.errors);
    if (form.ok) request.mutate(form.data);
  }

  if (request.isSuccess) {
    return (
      <NarrowCard>
        <PageTitle>Check your email</PageTitle>
        <Card className="space-y-4">
          <p>
            If <strong>{request.variables.email}</strong> has an account, we sent it a link to
            choose a new password. The link works for 30 minutes.
          </p>
          <DemoEmailNotice />
        </Card>
      </NarrowCard>
    );
  }

  return (
    <NarrowCard>
      <PageTitle subtitle="We'll email you a link to choose a new one.">
        Forgot your password?
      </PageTitle>
      <Card>
        <form className="space-y-4" onSubmit={submit} noValidate>
          <ErrorNotice error={request.error} />
          <Field
            label="Email"
            name="email"
            type="email"
            autoComplete="email"
            error={errors.email}
          />
          <Button type="submit" className="w-full" disabled={request.isPending}>
            Send reset link
          </Button>
        </form>
      </Card>
    </NarrowCard>
  );
}

const resetFormSchema = z
  .object({ password: newPasswordSchema, confirm: z.string() })
  .refine((v) => v.password === v.confirm, { path: ['confirm'], error: "Passwords don't match" });

export function ResetPasswordPage() {
  const token = useLinkToken();
  const navigate = useNavigate();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const reset = useMutation({
    mutationFn: (password: string) =>
      api('POST', '/api/auth/reset-password', { body: { token, password } }),
    onSuccess: () => void navigate('/sign-in?notice=password-reset', { replace: true }),
  });

  if (token === undefined) return <BrokenLink />;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = readForm(resetFormSchema, event.currentTarget);
    setErrors(form.ok ? {} : form.errors);
    if (form.ok) reset.mutate(form.data.password);
  }

  const shown = { ...fieldErrors(reset.error), ...errors };
  return (
    <NarrowCard>
      <PageTitle subtitle="Every device signed in to your account will be signed out.">
        Choose a new password
      </PageTitle>
      <Card>
        <form className="space-y-4" onSubmit={submit} noValidate>
          <ErrorNotice error={reset.error} />
          <Field
            label="New password"
            name="password"
            type="password"
            autoComplete="new-password"
            hint="At least 12 characters."
            error={shown.password}
          />
          <Field
            label="Repeat it"
            name="confirm"
            type="password"
            autoComplete="new-password"
            error={shown.confirm}
          />
          <Button type="submit" className="w-full" disabled={reset.isPending}>
            Change password
          </Button>
        </form>
      </Card>
    </NarrowCard>
  );
}

/** For a link page opened without a token (mistyped, or already used and cleaned). */
export function BrokenLink() {
  return (
    <NarrowCard>
      <PageTitle>This link is incomplete</PageTitle>
      <Notice tone="warning">
        Open the link from the email again, exactly as it was sent. If it has expired, ask for a new
        one:{' '}
        <Link to="/forgot-password" className="underline">
          reset password
        </Link>{' '}
        or{' '}
        <Link to="/" className="underline">
          resend the verification email
        </Link>
        .
      </Notice>
    </NarrowCard>
  );
}

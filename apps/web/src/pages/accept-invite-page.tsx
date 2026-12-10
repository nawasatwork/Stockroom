// Accepting an invitation. The link may be opened signed out, by someone who still has
// to sign up and verify; the token waits in localStorage meanwhile (link-token.ts).
import { ErrorCode, orgResponseSchema } from '@stockroom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  Button,
  Card,
  ErrorNotice,
  LinkButton,
  Loading,
  NarrowCard,
  Notice,
  PageTitle,
} from '../components/ui.tsx';
import { api, ApiError } from '../lib/api.ts';
import { ME_QUERY_KEY, useMe } from '../lib/auth.ts';
import { pendingInvite, useLinkToken } from '../lib/link-token.ts';
import { ResendVerificationButton } from './home-page.tsx';
import { BrokenLink } from './auth/password-pages.tsx';

export function AcceptInvitePage() {
  const fromLink = useLinkToken();
  // Saved the moment the page opens, before any sign-in or sign-up detour.
  const [token] = useState(() => {
    if (fromLink !== undefined) pendingInvite.set(fromLink);
    return fromLink ?? pendingInvite.get();
  });
  const me = useMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const accept = useMutation({
    mutationFn: () =>
      api('POST', '/api/invites/accept', { body: { token }, schema: orgResponseSchema }),
    onSuccess: async ({ org }) => {
      pendingInvite.clear();
      await queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
      void navigate(`/orgs/${org.id}`, { replace: true });
    },
    onError: (error) => {
      // A dead link stays dead: don't keep offering it.
      if (error instanceof ApiError && error.code === ErrorCode.TOKEN_INVALID)
        pendingInvite.clear();
    },
  });

  if (token === undefined) return <BrokenLink />;
  if (me.isPending) return <Loading />;

  if (me.data === null || me.data === undefined) {
    const next = encodeURIComponent('/accept-invite');
    return (
      <NarrowCard>
        <PageTitle>You're invited</PageTitle>
        <Card className="space-y-4">
          <p>
            Sign in, or create an account,{' '}
            <strong>with the email address the invitation was sent to</strong>. You'll come back
            here to accept it.
          </p>
          <div className="flex gap-3">
            <LinkButton to={`/sign-in?next=${next}`} className="flex-1">
              Sign in
            </LinkButton>
            <LinkButton to={`/sign-up?next=${next}`} tone="secondary" className="flex-1">
              Create account
            </LinkButton>
          </div>
        </Card>
      </NarrowCard>
    );
  }

  const code = accept.error instanceof ApiError ? accept.error.code : undefined;
  return (
    <NarrowCard>
      <PageTitle>Accept your invitation</PageTitle>
      <Card className="space-y-4">
        <p>
          Signed in as <strong>{me.data.user.email}</strong>.
        </p>
        {!me.data.user.emailVerified && (
          <Notice tone="warning">
            Verify your email address first: open the link we sent you. <ResendVerificationButton />
          </Notice>
        )}
        {code === ErrorCode.FORBIDDEN ? (
          <Notice tone="error">
            This invitation was sent to a different email address. Sign out, then sign in or sign up
            with that address.
          </Notice>
        ) : code === ErrorCode.ALREADY_MEMBER ? (
          <Notice>
            You're already a member.{' '}
            <Link className="underline" to="/">
              See your organisations
            </Link>
          </Notice>
        ) : (
          <ErrorNotice error={accept.error} />
        )}
        <Button
          className="w-full"
          disabled={accept.isPending || !me.data.user.emailVerified}
          onClick={() => {
            accept.mutate();
          }}
        >
          Accept invitation
        </Button>
      </Card>
    </NarrowCard>
  );
}

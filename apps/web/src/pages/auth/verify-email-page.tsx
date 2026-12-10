import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Button, Card, ErrorNotice, NarrowCard, Notice, PageTitle } from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { ME_QUERY_KEY } from '../../lib/auth.ts';
import { pendingInvite, useLinkToken } from '../../lib/link-token.ts';
import { BrokenLink } from './password-pages.tsx';

/**
 * Verification is a button, not automatic on load: link scanners in mail systems open
 * links, and React's development mode runs effects twice, which would use the token up
 * before the user sees a result.
 */
export function VerifyEmailPage() {
  const token = useLinkToken();
  const queryClient = useQueryClient();
  const verify = useMutation({
    mutationFn: () => api('POST', '/api/auth/verify-email', { body: { token } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY }),
  });

  if (token === undefined) return <BrokenLink />;

  return (
    <NarrowCard>
      <PageTitle>Verify your email</PageTitle>
      <Card className="space-y-4">
        {verify.isSuccess ? (
          <>
            <Notice tone="success">Your email address is verified.</Notice>
            {pendingInvite.get() !== undefined ? (
              <Link className="font-medium text-indigo-600" to="/accept-invite">
                Continue to your invitation →
              </Link>
            ) : (
              <Link className="font-medium text-indigo-600" to="/">
                Continue to Stockroom →
              </Link>
            )}
          </>
        ) : (
          <>
            <p>Confirm that this email address is yours.</p>
            <ErrorNotice error={verify.error} />
            <Button
              className="w-full"
              disabled={verify.isPending}
              onClick={() => {
                verify.mutate();
              }}
            >
              Verify my email
            </Button>
          </>
        )}
      </Card>
    </NarrowCard>
  );
}

'use client';

import { type CurrentUser, invitationAcceptanceSchema } from '@workaholyx/contracts';
import { useRouter } from 'next/navigation';
import { EmailedLink } from '../../../components/emailed-link';
import { TextLink } from '../../../components/text-link';
import { Alert } from '../../../components/ui/alert';
import { Button } from '../../../components/ui/button';
import { Spinner } from '../../../components/ui/spinner';
import { request } from '../../../lib/api/client';
import { errorText, explain } from '../../../lib/api/errors';
import { type EmailedLinkPath, spendLink } from '../../../lib/emailed-token';
import { useAction } from '../../../lib/forms/use-form';
import { useChange } from '../../../lib/session/change';
import { ReadFailure, redirect } from '../../../lib/session/require-session';
import { refreshSession, signOut, useSession } from '../../../lib/session/session';

const PATH: EmailedLinkPath = '/accept-invitation';
const TITLE = 'Accept your invitation';

export function AcceptInvitation() {
  return (
    <EmailedLink
      path={PATH}
      title={TITLE}
      // For the moment until the workspace or the organization opens.
      used={{ title: TITLE, content: <Spinner aria-label="Loading" /> }}
      invalid={
        <>
          <p>
            Open the link in the email again first. If this page comes back, look on your home page:
            you may have joined already. If not, ask the person who invited you for a new
            invitation.
          </p>
          <TextLink href="/">Go to the start page</TextLink>
        </>
      }
      unsure="The answer to a request with this link did not arrive, so the invitation may have been accepted already. Trying again is safe: either it is accepted then, or this page says that the link does not work. In that case, look for the organization and its workspaces from the home page."
    >
      {(token) => <Invited token={token} />}
    </EmailedLink>
  );
}

/**
 * What the person has to do before the API takes the token. Not `<RequireSession>`: it would send
 * them to another page, and the token would be gone without a word.
 */
function Invited({ token }: { token: string }) {
  const session = useSession();
  switch (session.status) {
    case 'loading':
      return <Spinner aria-label="Loading" />;
    case 'unreachable':
      return <ReadFailure error={session.error} again={refreshSession} />;
    case 'signed-out':
      return (
        <>
          <p>
            Sign in or create an account with the email address this invitation was sent to. Then
            open the link in the email again.
          </p>
          {/* No way back to this page in the links: it will have forgotten the token. */}
          <div className="flex flex-wrap gap-x-4">
            <TextLink href="/sign-in">Sign in</TextLink>
            <TextLink href="/register">Create an account</TextLink>
          </div>
        </>
      );
    case 'unverified':
      return (
        <>
          <SignedInAs user={session.user} />
          <p>Verify your email address first. Then open the link in the invitation email again.</p>
          <TextLink href="/check-email">Verify your email address</TextLink>
          <SignOut />
        </>
      );
    case 'verified':
      return (
        <>
          <SignedInAs user={session.user} />
          <Accept user={session.user} token={token} />
          <SignOut />
        </>
      );
  }
}

function SignedInAs({ user }: { user: CurrentUser }) {
  return (
    <p className="wrap-anywhere">
      You are signed in as <strong className="font-medium">{user.email}</strong>.
    </p>
  );
}

function Accept({ user, token }: { user: CurrentUser; token: string }) {
  const router = useRouter();
  const change = useChange(user);
  const accept = useAction(async () => {
    // `spendLink` inside: when `change` finds somebody else signed in nothing is sent, and the link
    // is as good as before.
    const joined = await change(() =>
      spendLink(() =>
        request('POST', '/invitations/accept', {
          body: { token },
          schema: invitationAcceptanceSchema,
        }).catch(
          explain({
            INVITATION_EMAIL_MISMATCH:
              'This invitation was sent to another email address. Sign in with the invited address, then open the link in the email again.',
            MEMBERSHIP_DEACTIVATED:
              'Your access there is deactivated. Ask an owner of the organization to reactivate it.',
            ALREADY_HAS_ROLE:
              'You already have this role or a higher one, so there is nothing to accept.',
            READMISSION_NOT_ALLOWED:
              'You were removed from this organization. Only an invitation from one of its owners lets you join again.',
          }),
        ),
      ),
    );
    // Refused or not sent, or the person has gone to another page and stays there.
    if (joined === undefined || window.location.pathname !== PATH) return;
    const { workspaceId, organizationId } = joined;
    // Not kept in the history: the back button would lead to a link that is used.
    redirect(
      workspaceId === null ? `/organizations/${organizationId}` : `/workspaces/${workspaceId}`,
      router,
    );
  });
  return (
    <>
      {accept.failure !== undefined && <Alert tone="danger">{errorText(accept.failure)}</Alert>}
      <Button size="lg" loading={accept.pending} onClick={() => void accept.run()}>
        Accept invitation
      </Button>
    </>
  );
}

function SignOut() {
  const leave = useAction(signOut);
  return (
    <>
      {leave.failure !== undefined && <Alert tone="danger">{errorText(leave.failure)}</Alert>}
      <Button variant="secondary" loading={leave.pending} onClick={() => void leave.run()}>
        Sign out
      </Button>
    </>
  );
}

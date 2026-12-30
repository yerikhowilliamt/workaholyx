'use client';

import type { CurrentUser } from '@workaholyx/contracts';
import { useState } from 'react';
import { InvitationList } from './invitation-list';
import { InviteForm } from './invite-form';

/**
 * The form and the open invitations of an organization or a workspace, for someone who may see
 * them. `refused` is called when the API refuses the list: read again what it belongs to.
 */
export function Invitations({
  user,
  kind,
  id,
  ownersOnly = false,
  refused,
}: {
  user: CurrentUser;
  kind: 'organization' | 'workspace';
  id: string;
  /** A workspace without an owner yet. */
  ownersOnly?: boolean;
  refused: () => void;
}) {
  // What the form says holds an address too: a refused list builds the form again, empty.
  const [refusals, setRefusals] = useState(0);
  // A new command, in the form or in the list, takes away what the other one still says.
  const [sends, setSends] = useState(0);
  const [commands, setCommands] = useState(0);
  return (
    <>
      <InviteForm
        key={refusals}
        user={user}
        kind={kind}
        id={id}
        ownersOnly={ownersOnly}
        onCommand={() => {
          setSends((count) => count + 1);
        }}
        otherCommands={commands}
      />
      <InvitationList
        user={user}
        kind={kind}
        id={id}
        onCommand={() => {
          setCommands((count) => count + 1);
        }}
        otherCommands={sends}
        refused={() => {
          setRefusals((count) => count + 1);
          refused();
        }}
      />
    </>
  );
}

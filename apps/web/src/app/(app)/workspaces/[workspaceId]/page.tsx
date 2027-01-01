'use client';

import { Plus } from 'lucide-react';
import { Icon } from '../../../../components/icon';
import { Alert } from '../../../../components/ui/alert';
import { ButtonLink } from '../../../../components/ui/button';
import { BoardList, useBoards } from '../board-list';
import { useWorkspace } from './workspace';

export default function WorkspaceOverviewPage() {
  const { status, description } = useWorkspace().workspace;
  return (
    <>
      {status === 'PENDING_ACTIVATION' && (
        <Alert tone="info">
          This workspace becomes active when its first owner accepts an invitation. Whoever created
          it is not its owner.
        </Alert>
      )}
      {description === null ? (
        <p className="text-muted-foreground">No description.</p>
      ) : (
        <p className="text-body-lg wrap-anywhere whitespace-pre-line">{description}</p>
      )}
      <Boards />
    </>
  );
}

function Boards() {
  const { user, workspace, isWorkspaceOwner } = useWorkspace();
  const list = useBoards(user, workspace.id);
  const create = isWorkspaceOwner && (
    <ButtonLink href={`/workspaces/${workspace.id}/boards/new`}>
      <Icon icon={Plus} />
      New board
    </ButtonLink>
  );
  // The empty state holds the button itself, so it waits for the first answer.
  const beside = list.items === undefined ? list.error !== null : list.items.length > 0;
  return (
    <section aria-labelledby="boards" className="flex flex-col gap-4">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-3">
        <h2 id="boards" className="text-title-lg">
          Boards
        </h2>
        {beside && create}
      </div>
      <BoardList
        list={list}
        isOwner={isWorkspaceOwner}
        empty={
          create === false ? (
            <p className="text-muted-foreground">
              {workspace.status === 'PENDING_ACTIVATION'
                ? 'Boards can be created once the workspace is active.'
                : 'There are no boards yet.'}
            </p>
          ) : (
            <div className="flex flex-col items-start gap-4">
              <h3 className="text-display-md">No boards yet</h3>
              <p className="text-body-lg text-muted-foreground">Create one to plan the work.</p>
              {create}
            </div>
          )
        }
      />
    </section>
  );
}

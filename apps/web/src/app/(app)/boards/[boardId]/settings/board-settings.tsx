'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  type Board,
  boardSchema,
  type BoardSummary,
  boardSummarySchema,
  type CurrentUser,
  updateBoardRequestSchema,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { Archive } from 'lucide-react';
import { Scope, ScopeAddress, ScopeHead } from '../../../../../components/scope';
import { StoredForm } from '../../../../../components/stored-form';
import { Alert } from '../../../../../components/ui/alert';
import { request } from '../../../../../lib/api/client';
import { explain } from '../../../../../lib/api/errors';
import { useChange } from '../../../../../lib/session/change';
import { boardKey, ownsBoards } from '../../../workspaces/board-list';
import {
  BOARD_MESSAGES,
  BoardFields,
} from '../../../workspaces/[workspaceId]/boards/new/create-board';
import { workspaceKey } from '../../../workspaces/workspace-list';

const UNKNOWN = 'We could not find out whether your changes were saved.';

export function BoardSettings() {
  return (
    <ScopeAddress param="boardId">
      {(user, id) => (
        // `workspace` also for the board: access to a board is access to its workspace.
        <Scope
          kind="workspace"
          queryKey={boardKey(user, id)}
          path={`/boards/${id}`}
          schema={boardSummarySchema}
        >
          {({ board }, failure) => (
            <Scope
              kind="workspace"
              queryKey={workspaceKey(user, board.workspaceId)}
              path={`/workspaces/${board.workspaceId}`}
              schema={workspaceDetailSchema}
            >
              {(workspace, workspaceFailure) => (
                <>
                  <ScopeHead
                    up={{ href: `/workspaces/${workspace.id}`, text: workspace.name }}
                    title="Board settings"
                  />
                  {failure === false ? workspaceFailure : failure}
                  {board.status === 'ARCHIVED' && (
                    <Alert tone="info" icon={Archive} banner>
                      Archived — read-only
                    </Alert>
                  )}
                  {board.status === 'ACTIVE' && ownsBoards(workspace) ? (
                    <SettingsForm user={user} board={board} />
                  ) : (
                    <SettingsText board={board} />
                  )}
                </>
              )}
            </Scope>
          )}
        </Scope>
      )}
    </ScopeAddress>
  );
}

function SettingsText({ board }: { board: Board }) {
  return (
    <dl className="flex flex-col gap-4">
      <div>
        <dt className="text-label text-muted-foreground">Name</dt>
        <dd className="wrap-anywhere">{board.name}</dd>
      </div>
      <div>
        <dt className="text-label text-muted-foreground">Description</dt>
        <dd className="wrap-anywhere whitespace-pre-line">
          {board.description ?? 'No description.'}
        </dd>
      </div>
    </dl>
  );
}

const textsOf = ({ name, description }: Board) => ({ name, description: description ?? '' });

function SettingsForm({ user, board }: { user: CurrentUser; board: Board }) {
  const cache = useQueryClient();
  const change = useChange(user);
  return (
    <StoredForm
      schema={updateBoardRequestSchema}
      messages={BOARD_MESSAGES}
      source={board}
      textsOf={textsOf}
      save={(body) =>
        change(async () => {
          const answer = await request('PATCH', `/boards/${board.id}`, {
            body,
            schema: boardSchema,
          }).catch(explain({}, UNKNOWN));
          const { name, description } = answer;
          // Not over a refusal that came meanwhile: the board would show again.
          cache.setQueryData<BoardSummary | string>(boardKey(user, board.id), (read) =>
            typeof read === 'object'
              ? { ...read, board: { ...read.board, name, description } }
              : undefined,
          );
          return answer;
        })
      }
    >
      {(errors) => <BoardFields errors={errors} stored={board} />}
    </StoredForm>
  );
}

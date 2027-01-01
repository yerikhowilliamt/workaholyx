'use client';

import {
  boardSchema,
  createBoardRequestSchema,
  type Board,
  type CurrentUser,
} from '@workaholyx/contracts';
import { useRouter } from 'next/navigation';
import { useRef } from 'react';
import { FormError } from '../../../../../../components/form-error';
import { Alert } from '../../../../../../components/ui/alert';
import { Button, ButtonLink } from '../../../../../../components/ui/button';
import { Field } from '../../../../../../components/ui/field';
import { Input } from '../../../../../../components/ui/input';
import { Textarea } from '../../../../../../components/ui/textarea';
import { request } from '../../../../../../lib/api/client';
import { explain } from '../../../../../../lib/api/errors';
import { cn } from '../../../../../../lib/cn';
import { useForm } from '../../../../../../lib/forms/use-form';
import { useCreation } from '../../../../../../lib/session/creation';
import { boardHref, BoardList, GHOST_LINK, useBoards } from '../../../board-list';
import { useWorkspace } from '../../workspace';

export const BOARD_MESSAGES = {
  name: 'Enter a name of at most 100 characters.',
  description: 'Enter a description of at most 1,000 characters.',
};

const UNKNOWN = 'We could not find out whether the board was created.';

export function CreateBoard() {
  const { user, workspace, isWorkspaceOwner } = useWorkspace();
  if (!isWorkspaceOwner) return <p>Only an owner of the workspace can create a board.</p>;
  return <CreateForm user={user} workspaceId={workspace.id} />;
}

function CreateForm({ user, workspaceId }: { user: CurrentUser; workspaceId: string }) {
  const router = useRouter();
  const { unsure, change } = useCreation(user);
  const submit = useRef<HTMLButtonElement>(null);

  const form = useForm(createBoardRequestSchema, BOARD_MESSAGES, async ({ name, description }) => {
    const board = await change(() =>
      request('POST', `/workspaces/${workspaceId}/boards`, {
        // The API takes no null here.
        body: { name, description: description ?? undefined },
        schema: boardSchema,
      }).catch(explain({}, UNKNOWN)),
    );
    // The person has gone to another page and stays there.
    if (submit.current === null) return;
    // Not kept in the history: the back button would offer to create it again.
    router.replace(boardHref(board.id));
  });

  return (
    <>
      <form {...form.props} className="flex flex-col gap-4">
        <FormError error={form.error} />
        {unsure && (
          <Alert tone="warning">
            The result of an earlier request was not shown, so the board may exist already. Look for
            it in the boards below before you create it again. The newest is at the end of the list.
          </Alert>
        )}
        <BoardFields errors={form.errors} />
        <div className="flex gap-2">
          <Button ref={submit} type="submit" loading={form.pending}>
            Create board
          </Button>
          {/* Off while the request is under way: leaving would not take it back. Not removed,
              so the focus that is on it stays. */}
          <ButtonLink
            href={`/workspaces/${workspaceId}`}
            aria-disabled={form.pending || undefined}
            onClick={(event) => {
              if (form.pending) event.preventDefault();
            }}
            className={cn(
              GHOST_LINK,
              'aria-disabled:text-disabled aria-disabled:hover:bg-transparent',
            )}
          >
            Cancel
          </ButtonLink>
        </div>
      </form>
      {unsure && <Existing user={user} workspaceId={workspaceId} />}
    </>
  );
}

function Existing({ user, workspaceId }: { user: CurrentUser; workspaceId: string }) {
  return (
    <section aria-labelledby="existing" className="flex flex-col gap-4">
      <h2 id="existing" className="text-title-lg">
        Boards of this workspace
      </h2>
      <BoardList
        list={useBoards(user, workspaceId)}
        isOwner
        empty={<p className="text-muted-foreground">There are no boards yet.</p>}
      />
    </section>
  );
}

/** What a person can say about a board. */
export function BoardFields({
  errors,
  stored,
}: {
  errors: Partial<Readonly<Record<string, string>>>;
  /** What the fields start with, for a board that exists. */
  stored?: Pick<Board, 'name' | 'description'>;
}) {
  return (
    <>
      <Field label="Name" error={errors.name}>
        {(control) => (
          <Input name="name" autoComplete="off" defaultValue={stored?.name} {...control} />
        )}
      </Field>
      <Field label="Description (optional)" error={errors.description}>
        {(control) => (
          <Textarea name="description" defaultValue={stored?.description ?? ''} {...control} />
        )}
      </Field>
    </>
  );
}

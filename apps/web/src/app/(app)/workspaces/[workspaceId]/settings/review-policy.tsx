'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PAGE_LIMIT,
  type WorkspaceDetail,
  workspaceDetailSchema,
  type WorkspaceMember,
  workspaceMemberSchema,
} from '@workaholyx/contracts';
import { useEffect, useRef } from 'react';
import { FormError } from '../../../../../components/form-error';
import { TextLink } from '../../../../../components/text-link';
import { Alert } from '../../../../../components/ui/alert';
import { Field } from '../../../../../components/ui/field';
import { Spinner } from '../../../../../components/ui/spinner';
import { Switch } from '../../../../../components/ui/switch';
import { request, requestPage } from '../../../../../lib/api/client';
import { errorText, explain } from '../../../../../lib/api/errors';
import { isLeftAt, useAction } from '../../../../../lib/forms/use-form';
import { cacheKey } from '../../../../../lib/query/keys';
import { readFailedAgain } from '../../../../../lib/query/use-list';
import { useChange } from '../../../../../lib/session/change';
import { ReadFailure } from '../../../../../lib/session/require-session';
import { workspaceKey } from '../../workspace-list';
import { useWorkspace } from '../workspace';

const LOCKED = 'This can no longer be changed, because a card has been created in this workspace.';
const UNKNOWN =
  'We could not find out whether this was changed. Check the switch before you try again.';

/** Whether a card needs a review (FR-11): a switch for an owner of the workspace, else text. */
export function ReviewPolicy() {
  const { workspace, isWorkspaceOwner } = useWorkspace();
  return (
    <section aria-labelledby="review" className="flex flex-col gap-4">
      <h2 id="review" className="text-title-lg">
        Review
      </h2>
      {isWorkspaceOwner ? (
        <>
          <ReviewSwitch />
          {workspace.reviewRequired && <Reviewer />}
        </>
      ) : (
        <p>
          {workspace.reviewRequired
            ? 'Required: a card is done only after an eligible reviewer approves it.'
            : 'Not required.'}
        </p>
      )}
    </section>
  );
}

function ReviewSwitch() {
  const { user, workspace } = useWorkspace();
  const cache = useQueryClient();
  const change = useChange(user);
  const field = useRef<HTMLDivElement>(null);
  const save = useAction(async (reviewRequired: boolean) => {
    await change(async () => {
      const answer = await request('PATCH', `/workspaces/${workspace.id}`, {
        body: { reviewRequired },
        schema: workspaceDetailSchema,
      }).catch(explain({ REVIEW_POLICY_LOCKED: `Nothing was changed. ${LOCKED}` }, UNKNOWN));
      // Only the policy: another section can have saved since this was sent.
      cache.setQueryData<WorkspaceDetail | string>(workspaceKey(user, workspace.id), (read) =>
        typeof read === 'object'
          ? {
              ...read,
              reviewRequired: answer.reviewRequired,
              reviewPolicyLocked: answer.reviewPolicyLocked,
            }
          : undefined,
      );
    });
  });
  // The person can have moved on since the click.
  useEffect(() => {
    if (save.failure !== undefined && isLeftAt(field.current)) {
      field.current?.querySelector<HTMLElement>('[data-form-error]')?.focus();
    }
  }, [save.failure]);

  return (
    <div ref={field} className="flex flex-col gap-4">
      <FormError error={save.failure === undefined ? undefined : errorText(save.failure)} />
      <Field
        label="Required review"
        hint={
          workspace.reviewPolicyLocked
            ? // Said in words: a locked switch is pale, and its position is easy to miss.
              `Review is ${workspace.reviewRequired ? 'required' : 'not required'}. ${LOCKED}`
            : 'A card is done only after an eligible reviewer approves it. You can change this until the first card is created.'
        }
      >
        {(control) => (
          <span className="flex items-center gap-3">
            {/* The stored value, also while another one is on its way. */}
            <Switch
              {...control}
              checked={workspace.reviewRequired}
              disabled={workspace.reviewPolicyLocked}
              aria-busy={save.pending}
              onCheckedChange={(checked) => {
                void save.run(checked);
              }}
            />
            {save.pending && <Spinner aria-label="Saving" />}
          </span>
        )}
      </Field>
    </div>
  );
}

/** The three things that make a member able to review (FR-12). */
const isEligible = ({ reviewerEligible, status, organizationStatus }: WorkspaceMember) =>
  reviewerEligible && status === 'ACTIVE' && organizationStatus === 'ACTIVE';

/** Says so while review is required and nobody can give it. */
function Reviewer() {
  const { user, workspace } = useWorkspace();
  const cache = useQueryClient();
  // The API counts no reviewers, so the members are read until one is found.
  const found = useQuery({
    queryKey: cacheKey({ user }, workspace.id, 'eligible-reviewer'),
    queryFn: async ({ signal }) => {
      let after = '';
      for (;;) {
        const page = await requestPage(
          `/workspaces/${workspace.id}/members?limit=${String(PAGE_LIMIT.max)}${after}`,
          { schema: workspaceMemberSchema, signal },
        );
        if (page.data.some(isEligible)) return true;
        if (page.meta.nextCursor === null) return false;
        after = `&cursor=${encodeURIComponent(page.meta.nextCursor)}`;
      }
    },
  });
  if (found.error !== null) {
    return (
      <div className="flex flex-col gap-2">
        <p>We could not check whether this workspace has an eligible reviewer.</p>
        <ReadFailure error={found.error} again={() => readFailedAgain(cache)} variant="secondary" />
      </div>
    );
  }
  if (found.data !== false) return null;
  return (
    <Alert tone="warning">
      <p>This workspace has no eligible reviewer now. New cards need one.</p>
      <TextLink href={`/workspaces/${workspace.id}/members`}>Choose a reviewer in Members</TextLink>
    </Alert>
  );
}

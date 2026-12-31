'use client';

import { useQuery } from '@tanstack/react-query';
import {
  type CurrentUser,
  idParamSchema,
  type Organization,
  organizationSchema,
  type WorkspaceDetail,
  workspaceDetailSchema,
} from '@workaholyx/contracts';
import { ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { organizationKey } from '../app/(app)/organizations/organization-list';
import { canOpen, useWorkspaces, workspaceKey } from '../app/(app)/workspaces/workspace-list';
import { errorText } from '../lib/api/errors';
import { Icon } from './icon';
import { readScope } from './scope';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Spinner } from './ui/spinner';

const MORE = 'More workspaces are listed under All workspaces.';

/**
 * Where the person is, in the navigation bar (design.md 6.6): the workspace of the address, with a
 * menu of the others. It shows only what the page itself has read and was not refused, and sends
 * nothing until the menu is opened.
 */
export function Location({ user }: { user: CurrentUser }) {
  const id = idParamSchema.safeParse(useParams<{ workspaceId?: string }>().workspaceId);
  return id.success ? <Workspace user={user} id={id.data} /> : null;
}

function Workspace({ user, id }: { user: CurrentUser; id: string }) {
  // `enabled: false` only listens. The page's own function still has to be given: the query takes
  // its options from whoever set them last, and reads again with them after a change.
  const { data } = useQuery({
    queryKey: workspaceKey(user, id),
    queryFn: readScope(`/workspaces/${id}`, workspaceDetailSchema),
    enabled: false,
  });
  // A string is a refusal.
  // A new one for each workspace: a button that stayed would take the focus back from the heading of
  // the page, when the menu that led there has closed.
  return typeof data === 'object' ? <Switcher key={id} user={user} workspace={data} /> : null;
}

function Switcher({ user, workspace }: { user: CurrentUser; workspace: WorkspaceDetail }) {
  const { data: organization } = useQuery({
    queryKey: organizationKey(user, workspace.organizationId),
    queryFn: readScope(`/organizations/${workspace.organizationId}`, organizationSchema),
    enabled: false,
  });
  // What is wrong with the list of the open menu, or missing from it. It is told here because a
  // menu may hold nothing but its items, and without `role="alert"`, which `globals.css` takes for
  // the sign-out error.
  const [failure, setFailure] = useState('');
  if (typeof organization !== 'object') return null;
  return (
    <nav aria-label="Location" className="min-w-0 max-md:hidden">
      {/* Not modal: it would take the focus back from the heading of the page it led to. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="max-w-full">
            <span className="truncate font-semibold">{workspace.name}</span>
            <Icon icon={ChevronDown} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-w-sm">
          <Others
            user={user}
            organization={organization}
            current={workspace.id}
            failed={setFailure}
          />
          <DropdownMenuItem asChild>
            <Link href={`/organizations/${organization.id}`}>All workspaces</Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <span aria-live="assertive" className="sr-only">
        {failure}
      </span>
    </nav>
  );
}

/** Mounted with the open menu, so the list is read when it is asked for. */
function Others({
  user,
  organization,
  current,
  failed,
}: {
  user: CurrentUser;
  organization: Organization;
  current: string;
  /** Told why the list is not all there, and '' when that is over. */
  failed: (why: string) => void;
}) {
  const { items, error, hasMore } = useWorkspaces(user, organization.id);
  // The menu holds the first page only, and says so.
  const why = error !== null ? errorText(error) : hasMore ? MORE : '';
  useEffect(() => {
    failed(why);
    return () => {
      failed('');
    };
  }, [why, failed]);
  if (items === undefined && error === null) {
    return (
      <DropdownMenuItem disabled>
        <Spinner aria-label="Loading" />
      </DropdownMenuItem>
    );
  }
  const openable = (items ?? []).filter(
    (workspace) => workspace.id !== current && canOpen(organization, workspace),
  );
  return (
    <>
      {why !== '' && <DropdownMenuLabel>{why}</DropdownMenuLabel>}
      {openable.map(({ id, name }) => (
        <DropdownMenuItem key={id} asChild>
          <Link href={`/workspaces/${id}`} className="wrap-anywhere">
            {name}
          </Link>
        </DropdownMenuItem>
      ))}
      {openable.length > 0 && <DropdownMenuSeparator />}
    </>
  );
}

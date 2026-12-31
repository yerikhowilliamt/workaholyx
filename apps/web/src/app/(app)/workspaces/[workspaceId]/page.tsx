'use client';

import { Alert } from '../../../../components/ui/alert';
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
      <p className="text-muted-foreground">Boards will be added here later.</p>
    </>
  );
}

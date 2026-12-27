'use client';

import { useOrganization } from './organization';

export default function OrganizationOverviewPage() {
  const { description } = useOrganization().organization;
  if (description === null) return <p className="text-muted-foreground">No description.</p>;
  return <p className="text-body-lg wrap-anywhere whitespace-pre-line">{description}</p>;
}

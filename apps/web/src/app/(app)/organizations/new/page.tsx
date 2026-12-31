import type { Metadata } from 'next';
import { PageHeading } from '../../../../components/page-heading';
import { TextLink } from '../../../../components/text-link';
import { CreateOrganization } from './create-organization';

export const metadata: Metadata = { title: 'New organization · Workaholyx' };

export default function NewOrganizationPage() {
  return (
    <>
      <div>
        <TextLink href="/">Organizations</TextLink>
        <PageHeading className="text-display-lg">New organization</PageHeading>
      </div>
      <CreateOrganization />
    </>
  );
}

// A workspace with the three kinds of people who open it, for the browser tests of its pages.
import { verifiedAccount } from './accounts';
import {
  addToOrganization,
  addToWorkspace,
  insertedOrganization,
  insertedWorkspace,
} from './organizations';

/**
 * "Design" of "Acme": Olivia owns the organization and has no role in the workspace, Wanda is the
 * only owner of the workspace, Mia is a member of it.
 */
export async function team() {
  const [olivia, wanda, mia] = [
    await verifiedAccount('Olivia Owner'),
    await verifiedAccount('Wanda Lead'),
    await verifiedAccount('Mia Member'),
  ];
  const organization = await insertedOrganization({ member: olivia, name: 'Acme' });
  await addToOrganization(organization, wanda);
  await addToOrganization(organization, mia);
  const workspace = await insertedWorkspace(organization, wanda, 'Design');
  await addToWorkspace(organization, workspace, mia);
  const address = `/workspaces/${workspace}`;
  return { olivia, wanda, mia, organization, workspace, address };
}

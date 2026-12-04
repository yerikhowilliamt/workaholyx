// Imported through the package entry, so the test also proves every name is exported.
import {
  acceptInvitationRequestSchema,
  administeredMemberSchema,
  administeredWorkspaceMemberSchema,
  createInvitationRequestSchema,
  createOrganizationRequestSchema,
  idParamSchema,
  invitationAcceptanceSchema,
  invitationSchema,
  myInvitationSchema,
  organizationMemberSchema,
  organizationSchema,
  PAGE_LIMIT,
  pageQuerySchema,
  TEXT_LIMITS,
  updateOrganizationRequestSchema,
  workspaceMemberSchema,
} from '../index.js';

const GRINNING_FACE = '\u{1F600}'; // one code point, two UTF-16 code units
const ID = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const TIME = '2026-11-30T15:00:00.000Z';

describe('createOrganizationRequestSchema', () => {
  it('trims the name and the description', () => {
    expect(
      createOrganizationRequestSchema.parse({ name: '  Acme  ', description: '  Builds  ' }),
    ).toEqual({ name: 'Acme', description: 'Builds' });
  });

  it('leaves an absent description absent and turns a blank one into null', () => {
    expect(createOrganizationRequestSchema.parse({ name: 'Acme' })).toEqual({ name: 'Acme' });
    expect(createOrganizationRequestSchema.parse({ name: 'Acme', description: ' \n ' })).toEqual({
      name: 'Acme',
      description: null,
    });
  });

  it('counts the name in code points, after trimming', () => {
    const longest = GRINNING_FACE.repeat(TEXT_LIMITS.organizationName);
    expect(createOrganizationRequestSchema.parse({ name: ` ${longest} ` }).name).toBe(longest);
    expect(
      createOrganizationRequestSchema.safeParse({ name: `${longest}${GRINNING_FACE}` }).success,
    ).toBe(false);
  });

  it('counts the description in code points', () => {
    const longest = GRINNING_FACE.repeat(TEXT_LIMITS.organizationDescription);
    expect(
      createOrganizationRequestSchema.parse({ name: 'Acme', description: longest }).description,
    ).toBe(longest);
    expect(
      createOrganizationRequestSchema.safeParse({ name: 'Acme', description: `${longest}x` })
        .success,
    ).toBe(false);
  });

  it.each([[''], ['   '], [undefined], [null], [7]])('rejects the name %p', (name) => {
    expect(createOrganizationRequestSchema.safeParse({ name }).success).toBe(false);
  });

  it('rejects a null character, which PostgreSQL text cannot store', () => {
    expect(createOrganizationRequestSchema.safeParse({ name: 'A\u0000B' }).success).toBe(false);
    expect(
      createOrganizationRequestSchema.safeParse({ name: 'A', description: 'A\u0000B' }).success,
    ).toBe(false);
  });

  it('rejects null as a description and an unknown key', () => {
    expect(
      createOrganizationRequestSchema.safeParse({ name: 'A', description: null }).success,
    ).toBe(false);
    const result = createOrganizationRequestSchema.safeParse({ name: 'A', organizationId: ID });
    expect(result.error?.issues[0]?.code).toBe('unrecognized_keys');
  });
});

describe('updateOrganizationRequestSchema', () => {
  it('takes either field alone and null to clear the description', () => {
    expect(updateOrganizationRequestSchema.parse({ name: ' New ' })).toEqual({ name: 'New' });
    expect(updateOrganizationRequestSchema.parse({ description: null })).toEqual({
      description: null,
    });
    expect(updateOrganizationRequestSchema.parse({ description: '  ' })).toEqual({
      description: null,
    });
  });

  it('rejects an empty body, a blank or null name and an unknown key', () => {
    expect(updateOrganizationRequestSchema.safeParse({}).success).toBe(false);
    expect(updateOrganizationRequestSchema.safeParse({ name: '  ' }).success).toBe(false);
    expect(updateOrganizationRequestSchema.safeParse({ name: null }).success).toBe(false);
    expect(updateOrganizationRequestSchema.safeParse({ name: 'A', id: ID }).success).toBe(false);
  });
});

describe('pageQuerySchema', () => {
  it('defaults the limit and takes a cursor', () => {
    expect(pageQuerySchema.parse({})).toEqual({ limit: PAGE_LIMIT.default });
    expect(pageQuerySchema.parse({ limit: '1', cursor: ID })).toEqual({ limit: 1, cursor: ID });
    expect(pageQuerySchema.parse({ cursor: ID.toUpperCase() })).toEqual({
      limit: PAGE_LIMIT.default,
      cursor: ID,
    });
    expect(pageQuerySchema.parse({ limit: String(PAGE_LIMIT.max) }).limit).toBe(PAGE_LIMIT.max);
  });

  it.each([
    ['0'],
    [String(PAGE_LIMIT.max + 1)],
    ['-1'],
    ['1.5'],
    [' 5'],
    [''],
    ['1e2'],
    [['1', '2']],
  ])('rejects the limit %p', (limit) => {
    expect(pageQuerySchema.safeParse({ limit }).success).toBe(false);
  });

  it('rejects a malformed cursor and an unknown key', () => {
    expect(pageQuerySchema.safeParse({ cursor: 'abc' }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ page: '2' }).success).toBe(false);
  });
});

describe('idParamSchema', () => {
  it('takes a UUID and rejects anything else', () => {
    expect(idParamSchema.parse(ID)).toBe(ID);
    expect(idParamSchema.parse(ID.toUpperCase())).toBe(ID);
    expect(idParamSchema.safeParse('1').success).toBe(false);
  });
});

describe('organization models', () => {
  const membership = {
    id: ID,
    role: 'OWNER',
    status: 'ACTIVE',
    joinedAt: TIME,
    deactivatedAt: null,
  };
  const organization = {
    id: ID,
    name: 'Acme',
    description: null,
    createdAt: TIME,
    updatedAt: TIME,
    membership,
  };
  const member = {
    id: ID,
    userId: ID,
    name: 'Fake Member',
    email: 'fake.member@example.com',
    role: 'MEMBER',
    status: 'DEACTIVATED',
    joinedAt: TIME,
    deactivatedAt: TIME,
  };

  it('accept the contract fields', () => {
    expect(organizationSchema.parse(organization)).toEqual(organization);
    expect(organizationMemberSchema.parse(member)).toEqual(member);
  });

  it('reject an unknown field, also inside the membership', () => {
    expect(organizationSchema.safeParse({ ...organization, extra: 1 }).success).toBe(false);
    expect(
      organizationSchema.safeParse({ ...organization, membership: { ...membership, userId: ID } })
        .success,
    ).toBe(false);
    expect(organizationMemberSchema.safeParse({ ...member, endReason: null }).success).toBe(false);
  });

  it('reject an ended status and a missing member field', () => {
    expect(organizationMemberSchema.safeParse({ ...member, status: 'ENDED' }).success).toBe(false);
    const withoutEmail: Partial<typeof member> = { ...member };
    delete withoutEmail.email;
    expect(organizationMemberSchema.safeParse(withoutEmail).success).toBe(false);
  });
});

describe('administeredMemberSchema', () => {
  const administered = {
    id: ID,
    userId: ID,
    name: 'Fake Member',
    email: 'fake.member@example.com',
    role: 'OWNER',
    status: 'ENDED',
    joinedAt: TIME,
    deactivatedAt: null,
    endedAt: TIME,
  };

  it('accepts every membership status, ENDED included, with endedAt', () => {
    for (const status of ['ACTIVE', 'DEACTIVATED', 'ENDED']) {
      const member = { ...administered, status, endedAt: status === 'ENDED' ? TIME : null };
      expect(administeredMemberSchema.parse(member)).toEqual(member);
    }
  });

  it('requires endedAt and refuses an unknown field or status', () => {
    const withoutEndedAt: Partial<typeof administered> = { ...administered };
    delete withoutEndedAt.endedAt;
    expect(administeredMemberSchema.safeParse(withoutEndedAt).success).toBe(false);
    expect(
      administeredMemberSchema.safeParse({ ...administered, endReason: 'REMOVED' }).success,
    ).toBe(false);
    expect(administeredMemberSchema.safeParse({ ...administered, status: 'LEFT' }).success).toBe(
      false,
    );
  });
});

describe('workspaceMemberSchema', () => {
  const member = {
    id: ID,
    userId: ID,
    name: 'Fake Member',
    role: 'MEMBER',
    status: 'ACTIVE',
    organizationStatus: 'DEACTIVATED',
    reviewerEligible: true,
    joinedAt: TIME,
    deactivatedAt: null,
  };

  it('accepts a current episode with the status of its organization episode', () => {
    expect(workspaceMemberSchema.parse(member)).toEqual(member);
  });

  it('refuses an email address, an ENDED status and a missing organization status', () => {
    expect(
      workspaceMemberSchema.safeParse({ ...member, email: 'fake.member@example.com' }).success,
    ).toBe(false);
    expect(workspaceMemberSchema.safeParse({ ...member, status: 'ENDED' }).success).toBe(false);
    const withoutOrganizationStatus: Partial<typeof member> = { ...member };
    delete withoutOrganizationStatus.organizationStatus;
    expect(workspaceMemberSchema.safeParse(withoutOrganizationStatus).success).toBe(false);
  });

  it('requires the reviewer flag as a boolean', () => {
    const withoutFlag: Partial<typeof member> = { ...member };
    delete withoutFlag.reviewerEligible;
    expect(workspaceMemberSchema.safeParse(withoutFlag).success).toBe(false);
    expect(workspaceMemberSchema.safeParse({ ...member, reviewerEligible: 'true' }).success).toBe(
      false,
    );
  });
});

describe('administeredWorkspaceMemberSchema', () => {
  const administered = {
    id: ID,
    userId: ID,
    name: 'Fake Member',
    role: 'OWNER',
    status: 'ENDED',
    organizationStatus: 'ACTIVE',
    reviewerEligible: false,
    joinedAt: TIME,
    deactivatedAt: null,
    endedAt: TIME,
  };

  it('accepts every membership status, ENDED included, with endedAt', () => {
    for (const status of ['ACTIVE', 'DEACTIVATED', 'ENDED']) {
      const member = { ...administered, status, endedAt: status === 'ENDED' ? TIME : null };
      expect(administeredWorkspaceMemberSchema.parse(member)).toEqual(member);
    }
  });

  it('requires endedAt, and the organization episode is never ENDED', () => {
    const withoutEndedAt: Partial<typeof administered> = { ...administered };
    delete withoutEndedAt.endedAt;
    expect(administeredWorkspaceMemberSchema.safeParse(withoutEndedAt).success).toBe(false);
    expect(
      administeredWorkspaceMemberSchema.safeParse({ ...administered, organizationStatus: 'ENDED' })
        .success,
    ).toBe(false);
  });
});

describe('createInvitationRequestSchema', () => {
  it('trims and lower-cases the address and keeps the role', () => {
    expect(
      createInvitationRequestSchema.parse({ email: '  Ana@Example.TEST ', role: 'OWNER' }),
    ).toEqual({ email: 'ana@example.test', role: 'OWNER' });
  });

  it('refuses a missing or invalid address, an unknown role and any other key', () => {
    for (const body of [
      { role: 'MEMBER' },
      { email: 'not-an-address', role: 'MEMBER' },
      { email: 'ana@example.test' },
      { email: 'ana@example.test', role: 'ADMIN' },
      { email: 'ana@example.test', role: 'MEMBER', workspaceId: ID },
      { email: 'ana@example.test', role: 'MEMBER', organizationId: ID },
    ]) {
      expect(createInvitationRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('invitationSchema', () => {
  const invitation = {
    id: ID,
    workspace: null,
    email: 'ana@example.test',
    role: 'MEMBER',
    status: 'PENDING',
    inviterUserId: ID,
    expiresAt: TIME,
    createdAt: TIME,
  };

  it('accepts an invitation in every ERD status', () => {
    expect(invitationSchema.parse(invitation)).toEqual(invitation);
    for (const status of ['ACCEPTED', 'CANCELLED', 'SUPERSEDED', 'INVALIDATED', 'EXPIRED']) {
      expect(invitationSchema.safeParse({ ...invitation, status }).success).toBe(true);
    }
    expect(invitationSchema.safeParse({ ...invitation, status: 'OPEN' }).success).toBe(false);
  });

  it('names the workspace of a workspace invitation, and requires the field', () => {
    const scoped = { ...invitation, workspace: { id: ID, name: 'Design' } };
    expect(invitationSchema.parse(scoped)).toEqual(scoped);
    const withoutWorkspace: Partial<typeof invitation> = { ...invitation };
    delete withoutWorkspace.workspace;
    for (const wrong of [
      withoutWorkspace,
      { ...invitation, workspace: { id: ID } },
      { ...invitation, workspace: { id: ID, name: '' } },
      { ...invitation, workspace: { id: ID, name: 'Design', status: 'ACTIVE' } },
    ]) {
      expect(invitationSchema.safeParse(wrong).success).toBe(false);
    }
  });

  it('is strict, so a token or a verifier in a response fails it', () => {
    expect(invitationSchema.safeParse({ ...invitation, token: 'x' }).success).toBe(false);
    expect(invitationSchema.safeParse({ ...invitation, tokenVerifier: 'x' }).success).toBe(false);
  });
});

describe('acceptInvitationRequestSchema', () => {
  const token = 'A'.repeat(42) + '_';

  it('keeps a 43-character base64url token as it is', () => {
    expect(acceptInvitationRequestSchema.parse({ token })).toEqual({ token });
  });

  it('refuses a token of another form, a missing token and any other key', () => {
    for (const body of [
      {},
      { token: token.slice(1) },
      { token: `${token}A` },
      { token: ` ${token.slice(1)}` },
      { token: `${token.slice(1)}=` },
      { token: `${token.slice(1)}+` },
      { token, organizationId: ID },
      { token, workspaceId: ID },
    ]) {
      expect(acceptInvitationRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('invitationAcceptanceSchema', () => {
  const acceptance = { organizationId: ID, workspaceId: null, role: 'OWNER', outcome: 'PROMOTED' };

  it('accepts both outcomes and a workspace or null', () => {
    expect(invitationAcceptanceSchema.parse(acceptance)).toEqual(acceptance);
    expect(invitationAcceptanceSchema.safeParse({ ...acceptance, outcome: 'JOINED' }).success).toBe(
      true,
    );
    expect(invitationAcceptanceSchema.safeParse({ ...acceptance, workspaceId: ID }).success).toBe(
      true,
    );
  });

  it('refuses another outcome and any other field', () => {
    expect(invitationAcceptanceSchema.safeParse({ ...acceptance, outcome: 'OK' }).success).toBe(
      false,
    );
    expect(invitationAcceptanceSchema.safeParse({ ...acceptance, episodeId: ID }).success).toBe(
      false,
    );
  });
});

describe('myInvitationSchema', () => {
  const mine = {
    id: ID,
    organization: { id: ID, name: 'Acme' },
    workspace: null,
    role: 'MEMBER',
    expiresAt: TIME,
    createdAt: TIME,
  };

  it('accepts a pending invitation with its organization, and its workspace if any', () => {
    expect(myInvitationSchema.parse(mine)).toEqual(mine);
    const scoped = { ...mine, workspace: { id: ID, name: 'Design' } };
    expect(myInvitationSchema.parse(scoped)).toEqual(scoped);
    const withoutWorkspace: Partial<typeof mine> = { ...mine };
    delete withoutWorkspace.workspace;
    expect(myInvitationSchema.safeParse(withoutWorkspace).success).toBe(false);
  });

  it('is strict, so a token, an inviter or an address fails it', () => {
    for (const extra of [{ token: 'x' }, { inviterUserId: ID }, { email: 'ana@example.test' }]) {
      expect(myInvitationSchema.safeParse({ ...mine, ...extra }).success).toBe(false);
    }
    expect(
      myInvitationSchema.safeParse({ ...mine, organization: { ...mine.organization, slug: 'a' } })
        .success,
    ).toBe(false);
    expect(
      myInvitationSchema.safeParse({ ...mine, workspace: { id: ID, name: 'Design', slug: 'a' } })
        .success,
    ).toBe(false);
  });
});

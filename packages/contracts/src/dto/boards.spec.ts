// Imported through the package entry, so the test also proves every name is exported.
import {
  boardPreferenceSchema,
  boardSchema,
  boardSummarySchema,
  createBoardRequestSchema,
  TEXT_LIMITS,
  updateBoardPreferenceRequestSchema,
  updateBoardRequestSchema,
} from '../index.js';

const GRINNING_FACE = '\u{1F600}'; // one code point, two UTF-16 code units
const ID = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const TIME = '2026-12-03T06:00:00.000Z';

describe('createBoardRequestSchema', () => {
  it('trims the name and the description', () => {
    expect(createBoardRequestSchema.parse({ name: '  Sprint  ', description: '  Plan  ' })).toEqual(
      { name: 'Sprint', description: 'Plan' },
    );
  });

  it('leaves an absent description absent and turns a blank one into null', () => {
    expect(createBoardRequestSchema.parse({ name: 'Sprint' })).toEqual({ name: 'Sprint' });
    expect(createBoardRequestSchema.parse({ name: 'Sprint', description: ' \n ' })).toEqual({
      name: 'Sprint',
      description: null,
    });
  });

  it('counts the name and the description in code points, after trimming', () => {
    const name = GRINNING_FACE.repeat(TEXT_LIMITS.boardName);
    expect(createBoardRequestSchema.parse({ name: ` ${name} ` }).name).toBe(name);
    expect(createBoardRequestSchema.safeParse({ name: `${name}x` }).success).toBe(false);
    const description = GRINNING_FACE.repeat(TEXT_LIMITS.boardDescription);
    expect(createBoardRequestSchema.parse({ name: 'S', description }).description).toBe(
      description,
    );
    expect(
      createBoardRequestSchema.safeParse({ name: 'S', description: `${description}x` }).success,
    ).toBe(false);
  });

  it.each([[''], ['   '], [undefined], [null], [7]])('rejects the name %p', (name) => {
    expect(createBoardRequestSchema.safeParse({ name }).success).toBe(false);
  });

  it('rejects null as a description and every unknown key', () => {
    for (const body of [
      { name: 'S', description: null },
      { name: 'S', status: 'ARCHIVED' },
      { name: 'S', workspaceId: ID },
      { name: 'S', boardRevision: 3 },
    ]) {
      expect(createBoardRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('updateBoardRequestSchema', () => {
  it('takes either field and trims it', () => {
    expect(updateBoardRequestSchema.parse({ name: '  Sprint  ' })).toEqual({ name: 'Sprint' });
    expect(updateBoardRequestSchema.parse({ description: '  Plan  ' })).toEqual({
      description: 'Plan',
    });
  });

  it('clears the description with null or blank text', () => {
    expect(updateBoardRequestSchema.parse({ description: null })).toEqual({ description: null });
    expect(updateBoardRequestSchema.parse({ description: ' \n ' })).toEqual({
      description: null,
    });
  });

  it('counts the name in code points, after trimming', () => {
    const name = GRINNING_FACE.repeat(TEXT_LIMITS.boardName);
    expect(updateBoardRequestSchema.parse({ name: ` ${name} ` }).name).toBe(name);
    expect(updateBoardRequestSchema.safeParse({ name: `${name}x` }).success).toBe(false);
  });

  it('rejects an empty body, a blank or null name and every unknown key', () => {
    for (const body of [
      {},
      { name: undefined },
      { name: ' ' },
      { name: null },
      { status: 'ARCHIVED' },
      { name: 'S', workspaceId: ID },
      { name: 'S', boardRevision: 1 },
    ]) {
      expect(updateBoardRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('boardSchema', () => {
  const board = {
    id: ID,
    workspaceId: ID,
    name: 'Sprint',
    description: null,
    status: 'ARCHIVED',
    archivedAt: TIME,
    boardRevision: 0,
  };

  it('accepts a board of either status', () => {
    expect(boardSchema.parse(board)).toEqual(board);
    expect(boardSchema.parse({ ...board, status: 'ACTIVE', archivedAt: null })).toMatchObject({
      status: 'ACTIVE',
    });
  });

  it('rejects an unknown field, an unknown status and a negative or fractional revision', () => {
    for (const value of [
      { ...board, createdByUserId: ID },
      { ...board, status: 'DELETED' },
      { ...board, boardRevision: -1 },
      { ...board, boardRevision: 1.5 },
      { ...board, archivedAt: '2026-12-03T06:00:00Z' },
    ]) {
      expect(boardSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('updateBoardPreferenceRequestSchema', () => {
  it('accepts either sort mode', () => {
    for (const sortMode of ['MANUAL', 'AUTOMATIC']) {
      expect(updateBoardPreferenceRequestSchema.parse({ sortMode })).toEqual({ sortMode });
    }
  });

  it('rejects an empty body, an unknown or lower-case mode and every unknown key', () => {
    for (const value of [
      {},
      { sortMode: 'manual' },
      { sortMode: 'PRIORITY' },
      { sortMode: null },
      { sortMode: 'MANUAL', userId: ID },
      { sortMode: 'MANUAL', boardId: ID },
    ]) {
      expect(updateBoardPreferenceRequestSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('boardPreferenceSchema', () => {
  it('accepts the sort mode and rejects an unknown field', () => {
    expect(boardPreferenceSchema.parse({ sortMode: 'AUTOMATIC' })).toEqual({
      sortMode: 'AUTOMATIC',
    });
    expect(boardPreferenceSchema.safeParse({ sortMode: 'MANUAL', boardId: ID }).success).toBe(
      false,
    );
  });
});

describe('boardSummarySchema', () => {
  const person = { id: ID, name: 'Ana' };
  const card = {
    id: ID,
    title: 'Card',
    status: 'IN_REVIEW',
    priority: 'HIGH',
    dueAt: TIME,
    columnPosition: 1,
    revisionRequested: false,
    version: 0,
    contextRef: 'v1.payload.mac',
    createdAt: TIME,
    assignee: person,
    reviewer: null,
    heldRoles: [],
    openCase: null,
    outcome: null,
    deletion: null,
  };
  const summary = {
    board: {
      id: ID,
      workspaceId: ID,
      name: 'Sprint',
      description: null,
      status: 'ACTIVE',
      archivedAt: null,
      boardRevision: 3,
    },
    workspace: { id: ID, name: 'Team', reviewRequired: true, timezone: 'UTC' },
    sortMode: 'MANUAL',
    columns: [{ status: 'IN_REVIEW', label: 'In Review', cards: [card] }],
  };

  it('accepts the deletion of a card in each state, and refuses another state or a missing time', () => {
    const accept = (deletion: unknown) =>
      boardSummarySchema.safeParse({
        ...summary,
        columns: [{ ...summary.columns[0], cards: [{ ...card, deletion }] }],
      }).success;
    for (const state of ['PENDING', 'PURGE_AUTHORIZED']) {
      expect(accept({ state, earliestDeletionAt: TIME })).toBe(true);
    }
    expect(accept({ state: 'REJECTED', earliestDeletionAt: TIME })).toBe(false);
    expect(accept({ state: 'PENDING' })).toBe(false);
    expect(accept({ state: 'PENDING', earliestDeletionAt: TIME, extra: 1 })).toBe(false);
  });

  it('accepts a summary, with or without a reviewer and a due time', () => {
    expect(boardSummarySchema.parse(summary)).toEqual(summary);
    const other = { ...card, reviewer: person, dueAt: null, heldRoles: ['ASSIGNEE', 'REVIEWER'] };
    expect(
      boardSummarySchema.parse({
        ...summary,
        columns: [{ ...summary.columns[0], cards: [other] }],
      }),
    ).toMatchObject({ columns: [{ cards: [other] }] });
  });

  it('rejects an unknown field at every level, and a card value outside the contract', () => {
    const column = summary.columns[0];
    const withCard = (value: object) => ({ ...summary, columns: [{ ...column, cards: [value] }] });
    for (const value of [
      { ...summary, cards: [] },
      { ...summary, board: { ...summary.board, createdByUserId: ID } },
      { ...summary, workspace: { ...summary.workspace, organizationId: ID } },
      { ...summary, columns: [{ ...column, count: 1 }] },
      withCard({ ...card, description: 'Hidden' }),
      withCard({ ...card, assignee: { ...person, email: 'ana@example.test' } }),
      withCard({ ...card, priority: 'URGENT' }),
      withCard({ ...card, version: -1 }),
      withCard({ ...card, createdAt: '2026-12-03T06:00:00Z' }),
      { ...summary, sortMode: 'PRIORITY' },
    ]) {
      expect(boardSummarySchema.safeParse(value).success).toBe(false);
    }
  });
});

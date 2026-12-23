import { operationIdSchema } from '@workaholyx/contracts';
import {
  CARD_COUNT,
  USER_COUNT,
  buildPlan,
  expectedShape,
  fileBytes,
  mulberry32,
  uuidv7,
} from './dataset.ts';

describe('the dataset plan', () => {
  it('same seed builds the same plan', () => {
    expect(buildPlan(1).hash).toBe(buildPlan(1).hash);
    expect(buildPlan(1)).toEqual(buildPlan(1));
    expect(expectedShape(buildPlan(1))).toBe(expectedShape(buildPlan(1)));
  });

  it('another seed builds another plan', () => {
    expect(buildPlan(1).hash).not.toBe(buildPlan(2).hash);
    expect(expectedShape(buildPlan(1))).not.toBe(expectedShape(buildPlan(2)));
  });

  it('plan shape: 15 users, 50 cards, reviewers who are eligible and not the assignee', () => {
    const plan = buildPlan();
    // The numbers of System Design §9.2 V-13, written out so a changed constant is caught.
    expect(plan.users).toHaveLength(15);
    expect(plan.cards).toHaveLength(50);
    expect([USER_COUNT, CARD_COUNT]).toEqual([15, 50]);
    const eligible = new Set(plan.users.filter((user) => user.reviewer).map((user) => user.index));
    const perAssignee = new Map<number, number>();
    for (const card of plan.cards) {
      expect(eligible.has(card.reviewer)).toBe(true);
      expect(card.reviewer).not.toBe(card.assignee);
      perAssignee.set(card.assignee, (perAssignee.get(card.assignee) ?? 0) + 1);
      expect(['TO_DO', 'IN_PROGRESS', 'AWAITING_REVIEW', 'IN_REVIEW']).toContain(card.status);
    }
    expect(perAssignee.size).toBe(USER_COUNT);
    for (const count of perAssignee.values()) expect([3, 4]).toContain(count);
    expect(plan.users.filter((user) => user.owner)).toHaveLength(5);
    expect(plan.cards.flatMap((card) => card.files)).toHaveLength(12);
  });

  it('plan shape: every text is generated from the patterns, none is free text', () => {
    for (const card of buildPlan().cards) {
      expect(card.title).toMatch(/^Load card \d{2} [a-z]+-[a-z]+$/);
    }
  });
});

describe('helpers', () => {
  it('the generator repeats its sequence for a seed', () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it('an operation ID is a UUIDv7 the API accepts', () => {
    expect(operationIdSchema.safeParse(uuidv7()).success).toBe(true);
  });

  it('a file has exactly the planned size and is plain text', () => {
    const bytes = fileBytes('load-file-00.txt', 20_000);
    expect(bytes.length).toBe(20_000);
    expect(bytes.toString('utf8')).toMatch(/^load file /);
  });
});

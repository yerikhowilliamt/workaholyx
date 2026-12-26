import { currentUserSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import { parseAnswer } from './parse';

const user = {
  id: '0190c1de-0000-7000-8000-000000000001',
  name: 'Test User',
  email: 'test@workaholyx.invalid',
  emailVerified: true,
  hasPassword: true,
  googleLinked: false,
};
const envelope = successEnvelopeSchema(currentUserSchema);
const ok = { errors: null, code: 'OK', status: 200 };

describe('parseAnswer', () => {
  it('ignores fields the schema does not know, at every depth', () => {
    const answer = { ...ok, data: { ...user, nickname: 'T', theme: { a: 1 } }, traceId: 'x' };
    expect(parseAnswer(envelope, answer)).toEqual({ success: true, data: { ...ok, data: user } });
  });

  it.each([
    ['a missing field', { ...ok, data: { ...user, name: undefined } }],
    ['a wrong field', { ...ok, data: { ...user, emailVerified: 'yes' } }],
    [
      'a missing field beside an unknown one',
      { ...ok, data: { ...user, id: undefined, extra: 1 } },
    ],
    ['a success that says something else', { ...ok, data: user, code: 'DISPUTE_RECORDED' }],
    ['no JSON', undefined],
  ])('refuses %s', (_name, answer) => {
    expect(parseAnswer(envelope, answer).success).toBe(false);
  });
});

// The rules of a form. What React does with them is tested in test/browser.
import { loginRequestSchema, registerRequestSchema } from '@workaholyx/contracts';
import { ApiError } from '../api/errors';
import { checked, fieldErrors } from './use-form';

const MESSAGES = { email: 'our text for the email', password: 'our text for the password' };

const refusal = (code: 'VALIDATION_ERROR' | 'INVALID_CREDENTIALS', field: string | null) =>
  new ApiError(400, { code, errors: [{ code, field, message: "the API's text" }] });

function thrownBy(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error('Nothing was thrown.');
}

describe('checked', () => {
  it('returns the values as the schema does', () => {
    const values = { email: ' Test@Workaholyx.INVALID ', password: ' as typed ' };
    expect(checked(loginRequestSchema, values)).toEqual({
      email: 'test@workaholyx.invalid',
      password: ' as typed ',
    });
  });

  it('refuses like the API: every failed field by its path', () => {
    const values = { name: ' ', email: 'no address', password: 'too short' };
    const error = thrownBy(() => checked(registerRequestSchema, values));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect((error as ApiError).errors.map(({ field }) => field)).toEqual([
      'body.name',
      'body.email',
      'body.password',
    ]);
  });
});

describe('fieldErrors', () => {
  it("gives our text at the refused field, not the API's", () => {
    expect(fieldErrors(refusal('VALIDATION_ERROR', 'body.email'), MESSAGES)).toEqual({
      email: 'our text for the email',
    });
  });

  it.each([
    ['a field the form does not have', refusal('VALIDATION_ERROR', 'headers.x-client-version')],
    ['no field', refusal('VALIDATION_ERROR', null)],
    // Our text says that the value has the wrong form, which is not what happened.
    ['another refusal that names a field', refusal('INVALID_CREDENTIALS', 'body.password')],
    ['no answer', new ApiError(null)],
    ['any other error', new Error('x')],
    ['no failure', undefined],
  ])('gives nothing for %s', (_name, failure) => {
    expect(fieldErrors(failure, MESSAGES)).toEqual({});
  });
});

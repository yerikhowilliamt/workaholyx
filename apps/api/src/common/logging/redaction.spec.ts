import { type ArgumentsHost, HttpException } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../app.module';
import { HttpExceptionFilter } from '../http/exception.filter';
import { RequestValidationException } from '../validation/zod-validation.pipe';
import {
  ApiLogger,
  apiLogger,
  createJsonLogger,
  LoggerModule,
  StartupError,
} from './logger.module';
import { REDACTED, REDACTED_FIELDS, redactLogLine } from './redaction';

function capture() {
  const chunks: string[] = [];
  const logger = createJsonLogger({
    write: (line: string) => {
      chunks.push(line);
    },
  });
  return {
    logger,
    adapter: new ApiLogger(logger),
    output: () => chunks.join(''),
    records: (): unknown[] => chunks.map((line) => JSON.parse(line) as unknown),
  };
}

function absent(output: string, values: readonly string[]): void {
  for (const value of values) expect(output).not.toContain(value);
}

function filterFixture(adapter: ApiLogger, type = 'http') {
  const response = {};
  const reply = jest.fn<undefined, [unknown, unknown, number]>();
  const adapterHost = { httpAdapter: { reply } } as unknown as HttpAdapterHost;
  const getRequest = jest.fn(() => {
    throw new Error('request must not be read');
  });
  const host = {
    getType: () => type,
    switchToHttp: () => ({ getResponse: () => response, getRequest }),
  } as unknown as ArgumentsHost;
  return {
    filter: new HttpExceptionFilter(adapterHost, adapter),
    host,
    reply,
    response,
    getRequest,
  };
}

describe('structured logging and redaction (real Pino output)', () => {
  it('redacts every sensitive field in real logger output', () => {
    const input = Object.fromEntries(
      REDACTED_FIELDS.map((field) => [field, `fake_${field}_not_secret`]),
    );
    const values = Object.values<string>(input);
    const before = JSON.stringify(input);
    const captured = capture();

    captured.logger.info(
      { ...input, event: 'redaction.proof', code: 'INTERNAL_ERROR', status: 500 },
      'Redaction proof',
    );

    const output = captured.output();
    absent(output, values);
    expect(captured.records()).toHaveLength(1);
    expect(captured.records()[0]).toMatchObject({
      ...Object.fromEntries(REDACTED_FIELDS.map((field) => [field, REDACTED])),
      level: 30,
      service: 'workaholyx-api',
      event: 'redaction.proof',
      code: 'INTERNAL_ERROR',
      status: 500,
      msg: 'Redaction proof',
    });
    expect(JSON.stringify(input)).toBe(before);
    if (process.env.LOG_REDACTION_EVIDENCE === '1') {
      console.info(`REDACTED_LOG: ${output.trim()}`);
      console.info(
        `REDACTION_ASSERTIONS: ${String(values.length)} sensitive values absent from entire output; ${String(REDACTED_FIELDS.length)} replacements verified`,
      );
    }
  });

  it('scrubs arbitrary nesting, arrays, header casing and separator variants without changing input', () => {
    const captured = capture();
    const input = {
      nested: {
        rows: [
          {
            deeper: {
              Authorization: 'fake_auth_not_secret',
              'Set-Cookie': 'fake_cookie_not_secret',
              access_token: 'fake_access_not_secret',
              'card-title': 'fake_title_not_secret',
              commentBody: 'fake_comment_not_secret',
              fileContents: 'fake_file_not_secret',
              attempt: 2,
              active: true,
              optional: null,
            },
          },
        ],
      },
    };
    const before = JSON.stringify(input);

    captured.logger.info(input, 'Nested proof');

    absent(captured.output(), [
      'fake_auth_not_secret',
      'fake_cookie_not_secret',
      'fake_access_not_secret',
      'fake_title_not_secret',
      'fake_comment_not_secret',
      'fake_file_not_secret',
    ]);
    expect(captured.records()[0]).toMatchObject({
      nested: {
        rows: [
          {
            deeper: {
              Authorization: REDACTED,
              'Set-Cookie': REDACTED,
              access_token: REDACTED,
              'card-title': REDACTED,
              commentBody: REDACTED,
              fileContents: REDACTED,
              attempt: 2,
              active: true,
              optional: null,
            },
          },
        ],
      },
    });
    expect(JSON.stringify(input)).toBe(before);
  });

  it('scrubs child and grandchild bindings including duplicate keys in raw output', () => {
    const captured = capture();
    const child = captured.logger.child({
      token: 'fake_parent_not_secret',
      nested: { password: 'fake_child_not_secret' },
    });
    child
      .child({ cookies: 'fake_grandchild_not_secret' })
      .info({ token: 'fake_duplicate_not_secret', attempt: 3 }, 'Child proof');

    absent(captured.output(), [
      'fake_parent_not_secret',
      'fake_child_not_secret',
      'fake_grandchild_not_secret',
      'fake_duplicate_not_secret',
    ]);
    expect(captured.records()[0]).toMatchObject({
      token: REDACTED,
      nested: { password: REDACTED },
      cookies: REDACTED,
      attempt: 3,
    });
  });

  it('scrubs serializer and toJSON output, including Error messages, stacks and causes', () => {
    const captured = capture();
    const err = new Error('fake_exception_not_secret', {
      cause: new Error('fake_cause_not_secret'),
    });
    captured.logger.error(
      { err, payload: { toJSON: () => ({ verificationToken: 'fake_tojson_not_secret' }) } },
      'Serializer proof',
    );

    absent(captured.output(), [
      'fake_exception_not_secret',
      'fake_cause_not_secret',
      'fake_tojson_not_secret',
    ]);
    expect(captured.records()[0]).toMatchObject({
      err: { message: REDACTED, stack: REDACTED },
      payload: { verificationToken: REDACTED },
    });
  });

  it('prevents Pino from promoting error text into msg when no message is supplied', () => {
    const captured = capture();
    const err = new Error('fake_implicit_error_not_secret');
    err.name = 'fake_mutable_error_name_not_secret';
    captured.logger.error(err);
    captured.logger.error({ err: { message: 'fake_implicit_wrapper_not_secret' } });

    absent(captured.output(), [
      'fake_implicit_error_not_secret',
      'fake_mutable_error_name_not_secret',
      'fake_implicit_wrapper_not_secret',
    ]);
    expect(captured.records()).toHaveLength(2);
    expect(captured.records()[0]).toMatchObject({
      err: { type: 'Error', message: REDACTED, stack: REDACTED },
      msg: 'Application error',
    });
    expect(captured.records()[1]).toMatchObject({ msg: 'Application error' });
  });

  it('redacts whole URL, query, header and body values, including invitation and verification query tokens', () => {
    const captured = capture();
    captured.logger.info(
      {
        url: '/accept?invitationToken=fake_invite_not_secret',
        originalUrl: '/verify?token=fake_verify_not_secret',
        query: { token: 'fake_query_not_secret' },
        headers: { 'x-private': 'fake_header_not_secret' },
        body: { unknown: 'fake_body_not_secret' },
        params: { id: 'fake_param_not_secret' },
        code: 'OK',
      },
      'Request data proof',
    );

    absent(captured.output(), [
      'fake_invite_not_secret',
      'fake_verify_not_secret',
      'fake_query_not_secret',
      'fake_header_not_secret',
      'fake_body_not_secret',
      'fake_param_not_secret',
    ]);
    expect(captured.records()[0]).toMatchObject({
      url: REDACTED,
      originalUrl: REDACTED,
      query: REDACTED,
      headers: REDACTED,
      body: REDACTED,
      params: REDACTED,
      code: 'OK',
    });
  });

  it('omits the original entry when final-record parsing fails', () => {
    const output = redactLogLine('{invalid fake_unparseable_not_secret');
    expect(output).not.toContain('fake_unparseable_not_secret');
    expect(JSON.parse(output) as unknown).toEqual({
      level: 50,
      event: 'logging.redaction_failed',
      msg: 'Log entry omitted',
    });
  });

  it('documents that a value concatenated into msg cannot be scrubbed by field name', () => {
    const captured = capture();
    captured.logger.info('Fixed-message policy example: synthetic_unkeyed_value');
    expect(captured.output()).toContain('synthetic_unkeyed_value');
  });

  it('routes Nest messages to JSON and drops unsafe error text, trace arguments and mutable error names', () => {
    const captured = capture();
    const err = new TypeError('fake_framework_error_not_secret');
    err.name = 'fake_error_name_not_secret';
    captured.adapter.log('Starting Nest application...', 'NestFactory');
    captured.adapter.warn({ password: 'fake_framework_password_not_secret' }, 'InstanceLoader');
    captured.adapter.error(
      'fake_framework_string_not_secret',
      'fake_trace_not_secret',
      'ExceptionHandler',
    );
    captured.adapter.error(err, 'fake_context_not_secret');
    captured.adapter.fatal('fake_fatal_not_secret');
    captured.adapter.debug('Debug hidden at info');
    captured.adapter.verbose('Trace hidden at info');

    absent(captured.output(), [
      'fake_framework_error_not_secret',
      'fake_error_name_not_secret',
      'fake_framework_password_not_secret',
      'fake_framework_string_not_secret',
      'fake_trace_not_secret',
      'fake_context_not_secret',
      'fake_fatal_not_secret',
      'Debug hidden at info',
      'Trace hidden at info',
    ]);
    expect(captured.records()).toHaveLength(5);
    expect(captured.records()[0]).toMatchObject({
      level: 30,
      context: 'NestFactory',
      msg: 'Starting Nest application...',
    });
    expect(captured.records()[1]).toMatchObject({ level: 40, details: { password: REDACTED } });
    expect(captured.records()[2]).toMatchObject({
      level: 50,
      context: 'ExceptionHandler',
      error: { type: 'string', message: REDACTED, stack: REDACTED, cause: REDACTED },
      msg: 'nest.error',
    });
    expect(captured.records()[3]).toMatchObject({ error: { type: 'TypeError' } });
    expect(captured.records()[4]).toMatchObject({ level: 60 });
  });

  it('writes the message of a StartupError only, never its stack or cause', () => {
    const captured = capture();
    const text =
      'Invalid environment: EMAILED_TOKEN_KEYS (invalid: entry 1 key is shorter than 32 bytes)';
    const startup = new StartupError(text, { cause: new Error('fake_startup_cause_not_secret') });
    // The same text in a plain Error, and a plain Error that only carries the class's name.
    const plain = new Error(text);
    const impostor = new Error('fake_impostor_text_not_secret');
    impostor.name = 'StartupError';
    captured.adapter.error(startup, 'ExceptionHandler');
    captured.adapter.error(plain, 'ExceptionHandler');
    captured.adapter.error(impostor, 'ExceptionHandler');

    const records = captured.records() as Record<string, unknown>[];
    expect(records).toHaveLength(3);
    expect(records[0]).toEqual({
      level: 50,
      time: expect.any(String) as unknown,
      service: 'workaholyx-api',
      pid: process.pid,
      context: 'ExceptionHandler',
      problem: text,
      msg: 'startup.failed',
    });
    const redacted = { type: 'Error', message: REDACTED, stack: REDACTED, cause: REDACTED };
    expect(records[1]).toMatchObject({ error: redacted, msg: 'nest.error' });
    expect(records[2]).toMatchObject({ error: redacted, msg: 'nest.error' });
    // The text appears once, on the StartupError's line; the stack would repeat it.
    expect(captured.output().split(text)).toHaveLength(2);
    absent(captured.output(), [
      'fake_startup_cause_not_secret',
      'fake_impostor_text_not_secret',
      'redaction.spec',
    ]);
  });

  it('exports the same injectable logger used by API bootstrap and is imported by AppModule', async () => {
    const module = await Test.createTestingModule({ imports: [LoggerModule] }).compile();
    expect(module.get(ApiLogger)).toBe(apiLogger);
    const imports: unknown = Reflect.getMetadata('imports', AppModule);
    expect(imports).toContain(LoggerModule);
    await module.close();
  });

  it('logs generic 500 diagnostics while preserving the exact reply and never reading request data', () => {
    const captured = capture();
    const fixture = filterFixture(captured.adapter);
    const err = new Error('fake_filter_error_not_secret', {
      cause: 'fake_filter_cause_not_secret',
    });
    fixture.filter.catch(err, fixture.host);

    absent(captured.output(), ['fake_filter_error_not_secret', 'fake_filter_cause_not_secret']);
    expect(captured.records()[0]).toMatchObject({
      level: 50,
      event: 'http.exception',
      code: 'INTERNAL_ERROR',
      status: 500,
      error: { type: 'Error', message: REDACTED, stack: REDACTED, cause: REDACTED },
    });
    expect(fixture.reply).toHaveBeenCalledTimes(1);
    expect(fixture.reply).toHaveBeenCalledWith(
      fixture.response,
      {
        data: null,
        errors: [{ code: 'INTERNAL_ERROR', field: null, message: 'Internal server error' }],
        code: 'INTERNAL_ERROR',
        status: 500,
      },
      500,
    );
    expect(JSON.stringify(fixture.reply.mock.calls[0]?.[1])).toBe(
      '{"data":null,"errors":[{"code":"INTERNAL_ERROR","field":null,"message":"Internal server error"}],"code":"INTERNAL_ERROR","status":500}',
    );
    expect(fixture.getRequest).not.toHaveBeenCalled();
  });

  it('preserves validation details only in the HTTP reply and logs the safe outcome at warn', () => {
    const captured = capture();
    const fixture = filterFixture(captured.adapter);
    const errors = [
      {
        code: 'VALIDATION_ERROR' as const,
        field: 'body.label',
        message: 'fake_validation_detail_not_secret',
      },
    ];
    fixture.filter.catch(new RequestValidationException(errors), fixture.host);

    absent(captured.output(), ['fake_validation_detail_not_secret']);
    expect(captured.records()[0]).toMatchObject({
      level: 40,
      code: 'VALIDATION_ERROR',
      status: 400,
      error: { type: 'HttpException' },
    });
    expect(fixture.reply).toHaveBeenCalledWith(
      fixture.response,
      { data: null, errors, code: 'VALIDATION_ERROR', status: 400 },
      400,
    );
  });

  it('keeps unsupported HTTP statuses generic and rethrows non-HTTP exceptions without logging', () => {
    const captured = capture();
    const http = filterFixture(captured.adapter);
    http.filter.catch(new HttpException('fake_unsupported_not_secret', 503), http.host);
    expect(captured.records()[0]).toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
    absent(captured.output(), ['fake_unsupported_not_secret']);

    const before = captured.output();
    const ws = filterFixture(captured.adapter, 'ws');
    const err = new Error('synthetic ws failure');
    expect(() => {
      ws.filter.catch(err, ws.host);
    }).toThrow(err);
    expect(captured.output()).toBe(before);
    expect(ws.reply).not.toHaveBeenCalled();
  });
});

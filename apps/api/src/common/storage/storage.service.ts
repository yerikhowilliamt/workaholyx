// The storage adapter (System Design §5.2, §8.2): the object operations the attachment routes and
// the cleanup jobs need, over the process's one S3 client, each with its own time limit. It holds
// no business rule and never chooses a key: callers pass the keys of System Design §5.4.1.
//
//   await storage.put(`uploads/cards/${cardId}/${attemptId}`, bytes, 'application/pdf');
//   await storage.copy(temporaryKey, `attachments/cards/${cardId}/${attachmentId}`);
//
// Every failure, a time limit included, is one StorageUnavailable, which answers 503
// STORAGE_UNAVAILABLE, and one storage.failed line (System Design §7.4) naming the operation, the
// reason, the provider's HTTP status and error code, and the time taken, so an operator can tell
// a refused permission from an unreachable endpoint. A provider's message or response, a key and
// a credential never reach a client or a log line.
import type { Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig } from '../config/config.module';
import { ApiException } from '../http/exception.filter';
import { ApiLogger } from '../logging/logger.module';

export const STORAGE_TIME_LIMITS = Symbol('STORAGE_TIME_LIMITS');

/**
 * Milliseconds each call may take; for a get, until the first byte (the response headers). A head
 * is a get without a body, so it takes the get's limit.
 */
export interface StorageTimeLimits {
  readonly putMs: number;
  readonly copyMs: number;
  readonly getFirstByteMs: number;
  readonly deleteMs: number;
}

// Security settings, not System Design §6.2 values and not environment variables. Only tests
// replace them, through the STORAGE_TIME_LIMITS provider. A put carries at most 10 MB.
export const DEFAULT_STORAGE_TIME_LIMITS: StorageTimeLimits = Object.freeze({
  putMs: 10_000,
  copyMs: 10_000,
  getFirstByteMs: 5_000,
  deleteMs: 5_000,
});

/** 503 STORAGE_UNAVAILABLE: the call failed or reached its time limit; nothing is known stored. */
export class StorageUnavailable extends ApiException {
  constructor(readonly reason: 'TIMEOUT' | 'FAILED') {
    super('STORAGE_UNAVAILABLE');
  }
}

type Operation = 'put' | 'copy' | 'get' | 'head' | 'delete';

/** An S3 error code is a short identifier (`AccessDenied`); anything else is not logged. */
const PROVIDER_CODE = /^[A-Za-z][A-Za-z0-9.]{0,63}$/;

/** An object's bytes, or the one range asked for. */
export interface StoredObject {
  readonly body: Readable;
  readonly contentLength: number;
  readonly contentType: string | undefined;
  /** Set for a ranged get, as S3 sends it (`bytes a-b/size`). */
  readonly contentRange: string | undefined;
}

@Injectable()
export class StorageService {
  private readonly bucket: string;

  constructor(
    private readonly s3: S3Client,
    config: AppConfig,
    @Inject(STORAGE_TIME_LIMITS) private readonly limits: StorageTimeLimits,
    private readonly logger: ApiLogger,
  ) {
    this.bucket = config.env.s3.bucket;
  }

  /** Writes `body` at `key` with its exact length and the given content type. */
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.call('put', this.limits.putMs, (abortSignal) =>
      this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: contentType,
        }),
        { abortSignal },
      ),
    );
  }

  /** Copies the object at `from` to `to` in the same bucket; a retry writes the same key again. */
  async copy(from: string, to: string): Promise<void> {
    await this.call('copy', this.limits.copyMs, (abortSignal) =>
      this.s3.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          CopySource: `${this.bucket}/${from}`,
          Key: to,
        }),
        { abortSignal },
      ),
    );
  }

  /**
   * The object at `key`, or its bytes `range.start` to `range.end` inclusive. The time limit
   * covers the first byte only: once the headers arrived, the body streams for as long as the
   * reader takes, and the caller owns the stream.
   */
  async get(key: string, range?: { start: number; end: number }): Promise<StoredObject> {
    const output = await this.call('get', this.limits.getFirstByteMs, async (abortSignal) => {
      const answer = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Range:
            range === undefined ? undefined : `bytes=${String(range.start)}-${String(range.end)}`,
        }),
        { abortSignal },
      );
      if (answer.Body === undefined || answer.ContentLength === undefined) {
        // An object without a length cannot be served; its stream is closed, not left open. The
        // provider did answer, so its status is logged.
        (answer.Body as Readable | undefined)?.destroy();
        throw Object.assign(new Error('incomplete response'), {
          name: 'IncompleteResponse',
          $metadata: answer.$metadata,
        });
      }
      return { ...answer, Body: answer.Body, ContentLength: answer.ContentLength };
    });
    return {
      body: output.Body as Readable,
      contentLength: output.ContentLength,
      contentType: output.ContentType,
      contentRange: output.ContentRange,
    };
  }

  /** The length and the content type of the object at `key`; a missing object is a failure. */
  async head(key: string): Promise<{ contentLength: number; contentType: string | undefined }> {
    const output = await this.call('head', this.limits.getFirstByteMs, async (abortSignal) => {
      const answer = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal,
      });
      if (answer.ContentLength === undefined) {
        throw Object.assign(new Error('incomplete response'), {
          name: 'IncompleteResponse',
          $metadata: answer.$metadata,
        });
      }
      return { ...answer, ContentLength: answer.ContentLength };
    });
    return { contentLength: output.ContentLength, contentType: output.ContentType };
  }

  /** Deletes the object at `key`; deleting a key that holds no object succeeds. */
  async delete(key: string): Promise<void> {
    await this.call('delete', this.limits.deleteMs, (abortSignal) =>
      this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal }),
    );
  }

  /**
   * Logs a get whose body failed after its headers arrived (`startedAt` is the get's start, from
   * Date.now()). The caller has already answered, so it can only abort the response.
   */
  bodyFailed(startedAt: number): void {
    this.logFailure('get', 'BODY_FAILED', null, null, startedAt);
  }

  // The timer is cleared when the call settles, so a get's body is never aborted by it later.
  private async call<T>(
    operation: Operation,
    limitMs: number,
    send: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const started = Date.now();
    const timer = setTimeout(() => {
      controller.abort();
    }, limitMs);
    try {
      return await send(controller.signal);
    } catch (error: unknown) {
      const reason = controller.signal.aborted ? 'TIMEOUT' : 'FAILED';
      const { name, $metadata } = (error ?? {}) as {
        name?: unknown;
        $metadata?: { httpStatusCode?: unknown };
      };
      const status = $metadata?.httpStatusCode;
      this.logFailure(
        operation,
        reason,
        typeof status === 'number' ? status : null,
        typeof name === 'string' && PROVIDER_CODE.test(name) ? name : null,
        started,
      );
      throw new StorageUnavailable(reason);
    } finally {
      clearTimeout(timer);
    }
  }

  private logFailure(
    operation: Operation,
    reason: 'TIMEOUT' | 'FAILED' | 'BODY_FAILED',
    providerStatus: number | null,
    providerCode: string | null,
    startedAt: number,
  ): void {
    this.logger.write(
      'error',
      {
        event: 'storage.failed',
        operation,
        reason,
        providerStatus,
        providerCode,
        durationMs: Date.now() - startedAt,
      },
      'Storage call failed',
    );
  }
}

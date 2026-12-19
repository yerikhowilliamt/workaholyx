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
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  type ObjectLockMode,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { ApiException } from '../http/exception.filter';
import { ApiLogger } from '../logging/logger.module';

export const STORAGE_TIME_LIMITS = Symbol('STORAGE_TIME_LIMITS');

/** S3's own maximum for the keys one list call answers. */
const MAX_LIST_PAGE = 1000;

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

type Operation = 'put' | 'copy' | 'get' | 'head' | 'delete' | 'list';

/**
 * A list page marked truncated with nothing to continue from: asking again would repeat the page
 * for ever, and stopping would hand the caller part of the listing. The provider did answer, so
 * its status is logged, as for a get without a length.
 */
function incompletePage(metadata: unknown): Error {
  return Object.assign(new Error('incomplete response'), {
    name: 'IncompleteResponse',
    $metadata: metadata,
  });
}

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

/** One version of an object, or a delete marker, as a versioned bucket lists it. */
export interface ObjectVersion {
  readonly key: string;
  readonly versionId: string;
  readonly isDeleteMarker: boolean;
}

export class StorageService {
  constructor(
    private readonly s3: S3Client,
    private readonly bucket: string,
    private readonly limits: StorageTimeLimits,
    private readonly logger: ApiLogger,
  ) {}

  /**
   * Writes `body` at `key` with its exact length and the given content type. With `lock` the
   * stored version is locked in that Object Lock mode until `retainUntil`: in governance mode,
   * nobody without the bypass permission can delete that version before then. The bucket must
   * have Object Lock enabled, or the provider refuses the put. `limitMs` replaces the put's time
   * limit for this call only.
   */
  async put(
    key: string,
    body: Buffer,
    contentType: string,
    options: {
      readonly lock?: { readonly mode: ObjectLockMode; readonly retainUntil: Date };
      readonly limitMs?: number;
    } = {},
  ): Promise<void> {
    const { lock } = options;
    await this.call('put', options.limitMs ?? this.limits.putMs, (abortSignal) =>
      this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: contentType,
          ObjectLockMode: lock?.mode,
          ObjectLockRetainUntilDate: lock?.retainUntil,
        }),
        { abortSignal },
      ),
    );
  }

  /**
   * Every key that starts with `prefix`, across all pages, in S3's order. `pageSize` is S3's
   * page limit (at most 1000); a smaller one only makes a listing of a few keys span pages.
   * A failure on any page, and a page that says there is more but names no token to ask for it,
   * is a StorageUnavailable: a partial listing is never returned, because a caller that checks
   * "the prefix is empty" must not read a failed page as empty.
   */
  async list(prefix: string, pageSize: number = MAX_LIST_PAGE): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.call('list', this.limits.getFirstByteMs, async (abortSignal) => {
        const answer = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            MaxKeys: Math.min(pageSize, MAX_LIST_PAGE),
            ContinuationToken: token,
          }),
          { abortSignal },
        );
        if (answer.IsTruncated === true && answer.NextContinuationToken === undefined) {
          throw incompletePage(answer.$metadata);
        }
        return answer;
      });
      for (const object of page.Contents ?? []) {
        if (object.Key !== undefined) keys.push(object.Key);
      }
      token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    return keys;
  }

  /**
   * Every version and delete marker under `prefix`, across all pages. In a bucket that is not
   * versioned each key answers one entry with the version ID `null`. Same failure rule as `list`.
   */
  async listVersions(prefix: string, pageSize: number = MAX_LIST_PAGE): Promise<ObjectVersion[]> {
    const found: ObjectVersion[] = [];
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    for (;;) {
      const page = await this.call('list', this.limits.getFirstByteMs, async (abortSignal) => {
        const answer = await this.s3.send(
          new ListObjectVersionsCommand({
            Bucket: this.bucket,
            Prefix: prefix,
            MaxKeys: Math.min(pageSize, MAX_LIST_PAGE),
            KeyMarker: keyMarker,
            VersionIdMarker: versionIdMarker,
          }),
          { abortSignal },
        );
        if (answer.IsTruncated === true && answer.NextKeyMarker === undefined) {
          throw incompletePage(answer.$metadata);
        }
        return answer;
      });
      for (const version of page.Versions ?? []) {
        if (version.Key !== undefined) {
          found.push({
            key: version.Key,
            versionId: version.VersionId ?? 'null',
            isDeleteMarker: false,
          });
        }
      }
      for (const marker of page.DeleteMarkers ?? []) {
        if (marker.Key !== undefined) {
          found.push({
            key: marker.Key,
            versionId: marker.VersionId ?? 'null',
            isDeleteMarker: true,
          });
        }
      }
      if (page.IsTruncated !== true) return found;
      keyMarker = page.NextKeyMarker;
      versionIdMarker = page.NextVersionIdMarker;
    }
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

  /**
   * Whether a 403 to a head means a missing key. S3 answers 403 for a missing key to a caller
   * without list permission, which is how the worker reads the operations bucket (System Design
   * §5.4.1); the application may list the attachments bucket, so there a 403 is a real refusal.
   */
  protected readonly forbiddenIsMissing: boolean = false;

  /**
   * Whether an object is stored at `key`, by a head. A 404 is `false`; a 403 is `false` only in
   * the operations bucket (`forbiddenIsMissing`), where a permission mistake reads as missing too.
   * Any other failure is a StorageUnavailable.
   */
  async exists(key: string): Promise<boolean> {
    return this.call('head', this.limits.getFirstByteMs, async (abortSignal) => {
      try {
        await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
          abortSignal,
        });
        return true;
      } catch (error: unknown) {
        const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
          ?.httpStatusCode;
        if (status === 404 || (status === 403 && this.forbiddenIsMissing)) return false;
        throw error;
      }
    });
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

/**
 * The storage adapter over the operations bucket (deletion and security journals, backups). A
 * class of its own, so a consumer asks for it by type and can never receive the attachments
 * adapter by mistake.
 */
export class OperationsStorage extends StorageService {
  protected override readonly forbiddenIsMissing: boolean = true;
}

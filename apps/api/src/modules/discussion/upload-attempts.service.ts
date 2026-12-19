import type { IncomingMessage, ServerResponse } from 'node:http';
import { Injectable } from '@nestjs/common';
import type { AttachmentContentType, UploadAttemptResult } from '@workaholyx/contracts';
import { AppConfig } from '../../common/config/config.module';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { uuidv7 } from '../../common/ids/uuidv7';
import { ApiLogger } from '../../common/logging/logger.module';
import { StorageService } from '../../common/storage/storage.service';
import { RequestValidationException } from '../../common/validation/zod-validation.pipe';
import { findCardScope } from '../cards/card-policy';
import { requireNotBeingDeleted } from '../disputes/case-intake';
import { requireWorkspaceMember } from '../organizations/access';
import { inReadOnlySnapshot } from '../workspaces/board-summary.service';
import {
  readAttachableCard,
  requireAttachable,
  requireCommenter,
  requireFreeSlot,
} from './discussion-policy';
import { detectFormat } from './file-format';

// The upload attempt (FR-22, System Design §5.2): the bytes travel through the API, which checks
// them before anything is stored. In this order: the length and the headers; the card and the
// uploader, read without a lock (finalization checks all of it again under the card lock); the
// body, read into memory up to its declared length; its format; then the temporary object and,
// after it, the attempt row. A refused format leaves a REJECTED row and no object. No operation
// receipt: a retry is a new attempt. No filename or byte of the file reaches a log line.

/**
 * shortcut: every body is held whole in memory, at most this many per API process (4 x 10 MB of
 * the 384 MiB container), and one slow client keeps its slot until Node's request timeout
 * (300 s); a further body answers 503 UPLOAD_CAPACITY_REACHED. Upgrade to a stream into S3 with
 * its own read deadline if the measurement at V-13 shows the cap refuses real uploads.
 */
export const UPLOAD_BODY_SLOTS = 4;

/** `Content-Length`: digits only; a sign, a fraction or a list is not a length. */
const DECIMAL_LENGTH = /^\d+$/;

/**
 * Route middleware of the upload attempt: every answer closes the connection until the service
 * has read the body, so a refusal from a guard, an interceptor or a pipe, which never reaches the
 * handler, does not make Node receive the unread body only to discard it.
 */
export function closeUntilBodyRead(
  _req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
): void {
  res.setHeader('Connection', 'close');
  next();
}

/** One VALIDATION_ERROR about a request header, which the route's schemas do not cover. */
function invalidHeader(name: string, message: string): RequestValidationException {
  return new RequestValidationException([
    { code: 'VALIDATION_ERROR', field: `headers.${name}`, message },
  ]);
}

@Injectable()
export class UploadAttemptsService {
  private inFlight = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly storage: StorageService,
    private readonly logger: ApiLogger,
  ) {}

  /** Upload bodies this process holds now: read, detected or being stored. */
  get bodiesInFlight(): number {
    return this.inFlight;
  }

  /**
   * Stores the request's body as a temporary object of a new attempt by `userId` on the card, and
   * answers the attempt to finalize. The connection stays marked to close (closeUntilBodyRead)
   * until the body is read.
   */
  async attempt(
    userId: string,
    cardId: string,
    filename: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<UploadAttemptResult> {
    const sizeBytes = this.declaredLength(req);
    await inReadOnlySnapshot(this.prisma, async (tx) => {
      const scope = await findCardScope(tx, cardId);
      await requireWorkspaceMember(tx, scope.workspace, userId);
      const card = await readAttachableCard(tx, cardId);
      await requireCommenter(tx, scope.workspace.id, card, userId);
      await requireAttachable(tx, scope.workspace.id, card);
      // The purge drains the card's attempts, then deletes their objects (System Design §5.4.2
      // steps 3 and 4): an attempt after the authorization could write behind that drain. Read
      // in this snapshot without the card's lock, so an upload that passed just before the
      // authorization still stores; the purge's drain covers it (UPLOAD_DRAIN_MARGIN_SECONDS). A
      // pending request does not refuse here; finalization holds it.
      await requireNotBeingDeleted(tx, cardId);
      requireFreeSlot(card, this.config.values.attachments.maxActiveFilesPerCard);
    });
    if (this.inFlight >= UPLOAD_BODY_SLOTS) throw new ApiException('UPLOAD_CAPACITY_REACHED');
    this.inFlight += 1;
    try {
      const body = await readBody(req, sizeBytes);
      res.removeHeader('Connection');
      const contentType = detectFormat(body, filename);
      const uploadAttemptId = uuidv7();
      const key = `uploads/cards/${cardId}/${uploadAttemptId}`;
      if (contentType !== null) await this.storage.put(key, body, contentType);
      const [row] = await this.prisma.$queryRaw<{ expiresAt: Date }[]>`
        INSERT INTO upload_attempts
               (id, card_id, actor_user_id, temp_object_key, declared_filename, status, expires_at)
        VALUES (${uploadAttemptId}::uuid, ${cardId}::uuid, ${userId}::uuid, ${key},
                ${filename.toWellFormed()},
                ${contentType === null ? 'REJECTED' : 'STORED'}::upload_attempt_status,
                now() + make_interval(secs => ${this.config.values.uploadAttemptSeconds}))
        RETURNING expires_at AS "expiresAt"`;
      if (row === undefined) throw new Error('The upload attempt was not written.');
      this.log(userId, cardId, uploadAttemptId, contentType, sizeBytes);
      if (contentType === null) throw new ApiException('FILE_TYPE_NOT_SUPPORTED');
      return { uploadAttemptId, expiresAt: row.expiresAt.toISOString(), sizeBytes, contentType };
    } finally {
      this.inFlight -= 1;
    }
  }

  /**
   * The body's declared length (System Design §6.2, attachment size): required, 1 to the maximum,
   * else 400 or 413 FILE_TOO_LARGE before any byte is read. A body with a content coding is
   * refused: its bytes are not the file, and decoding could outgrow the declared length. A JSON or
   * form body was already consumed by the global parsers, so it cannot be read here.
   */
  private declaredLength(req: IncomingMessage): number {
    const { minSizeBytes, maxSizeBytes } = this.config.values.attachments;
    const header = req.headers['content-length'];
    if (header === undefined || !DECIMAL_LENGTH.test(header)) {
      throw invalidHeader('content-length', 'A Content-Length of the file is required');
    }
    // Any length above the maximum, however many digits, is too large; below it, Number is exact.
    const length = Number(header);
    if (length > maxSizeBytes) throw new ApiException('FILE_TOO_LARGE');
    if (length < minSizeBytes) {
      throw invalidHeader('content-length', 'The file must not be empty');
    }
    const coding = req.headers['content-encoding']?.trim().toLowerCase();
    if (coding !== undefined && coding !== '' && coding !== 'identity') {
      throw invalidHeader('content-encoding', 'The file must be sent without a content coding');
    }
    if (req.readableEnded) {
      throw invalidHeader('content-type', 'The file must be sent as application/octet-stream');
    }
    return length;
  }

  private log(
    userId: string,
    cardId: string,
    uploadAttemptId: string,
    contentType: AttachmentContentType | null,
    sizeBytes: number,
  ): void {
    const status = contentType === null ? 'REJECTED' : 'STORED';
    this.logger.write(
      status === 'STORED' ? 'info' : 'warn',
      {
        event: 'attachment.upload',
        cardId,
        uploadAttemptId,
        userId,
        status,
        contentType,
        sizeBytes,
      },
      'Upload attempt',
    );
  }
}

/**
 * The whole body, exactly `length` bytes. Node's parser ends a body at its Content-Length and
 * reads what follows as the next request, so no byte past it becomes part of the file; a shorter
 * body, from a client that went away, is refused and nothing is stored. A slow body is bounded
 * only by Node's request timeout (300 s), which holds its slot that long.
 */
async function readBody(req: IncomingMessage, length: number): Promise<Buffer> {
  const body = Buffer.alloc(length);
  let received = 0;
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      if (received + chunk.length > length) break;
      chunk.copy(body, received);
      received += chunk.length;
    }
  } catch {
    // The connection ended before the body did; the length check below answers it.
  }
  if (received !== length) {
    throw invalidHeader('content-length', 'The body ended before its Content-Length');
  }
  return body;
}

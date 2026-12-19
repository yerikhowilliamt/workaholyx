// File download (FR-10, FR-22, System Design §5.2, §8.2): the API streams the private object, so
// every request, a range request included, checks the caller's read access to the card at that
// moment (D-13); a presigned URL would outlive a revocation. An active file and a removed one kept
// for retention download alike (AC-45); a purged file is gone.
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/database/prisma.service';
import { ApiException } from '../../common/http/exception.filter';
import { StorageService } from '../../common/storage/storage.service';
import { requireNotBeingDeleted } from '../disputes/case-intake';
import { requireWorkspaceMember } from '../organizations/access';
import { inReadOnlySnapshot } from '../workspaces/board-summary.service';
import { findAttachmentScope } from './discussion-policy';

interface FileRow {
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly objectKey: string;
}

/** Bytes `start` to `end` inclusive, both inside the file. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

const BYTES_UNIT = /^\s*([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=(.*)$/;
const RANGE_SPEC = /^\s*(\d*)-(\d*)\s*$/;

/**
 * The one byte range a Range header asks of a file of `size` bytes (RFC 9110 §14.1.2): `a-b`,
 * `a-` or the suffix `-n`, the end cut to the file. No header, or another unit than bytes, asks
 * for the whole file (RFC 9110 §14.2: an unknown unit is ignored). Several ranges, a malformed
 * one, or one that starts past the end are UNSATISFIABLE: only one range is served.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | undefined | 'UNSATISFIABLE' {
  if (header === undefined) return undefined;
  const unit = BYTES_UNIT.exec(header);
  if (unit === null || unit[1]?.toLowerCase() !== 'bytes') return undefined;
  const specs = (unit[2] ?? '').split(',');
  const spec = specs.length === 1 ? RANGE_SPEC.exec(specs[0] ?? '') : null;
  if (spec === null) return 'UNSATISFIABLE';
  const [, first = '', last = ''] = spec;
  if (first === '') {
    const suffix = Number(last);
    if (last === '' || suffix === 0 || size === 0) return 'UNSATISFIABLE';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size || (last !== '' && Number(last) < start)) return 'UNSATISFIABLE';
  return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

/**
 * `attachment` with the RFC 6266 `filename*` in UTF-8, and a plain `filename` for clients that
 * read no other: only printable ASCII, with a quote, a backslash and a percent sign (which some
 * clients decode) replaced.
 */
export function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

@Injectable()
export class AttachmentDownloadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Streams the file, or the range asked for, to `res`. Before the first byte every refusal
   * throws and answers the error envelope: 404 NOT_FOUND for an unknown or purged file, the
   * answers of requireWorkspaceMember for a caller who cannot read the card, 409
   * CARD_BEING_DELETED once the card's purge is authorized, 416
   * RANGE_NOT_SATISFIABLE, 503 STORAGE_UNAVAILABLE. After it, a storage failure aborts the
   * response and is logged; a client that leaves closes the storage stream, and is not logged.
   */
  async send(
    userId: string,
    attachmentId: string,
    rangeHeader: string | undefined,
    res: ServerResponse,
  ): Promise<void> {
    const file = await inReadOnlySnapshot(this.prisma, async (tx) => {
      const { workspace, cardId } = await findAttachmentScope(tx, attachmentId);
      await requireWorkspaceMember(tx, workspace, userId);
      // After the read rule, so a caller who may not read the card never learns of its purge. The
      // purge deletes the objects before the rows, so from its authorization on a file is refused
      // rather than half served (System Design §5.4.2).
      await requireNotBeingDeleted(tx, cardId);
      const [row] = await tx.$queryRaw<FileRow[]>`
        SELECT original_filename AS filename, content_type AS "contentType",
               size_bytes::integer AS "sizeBytes", object_key AS "objectKey"
          FROM attachments WHERE id = ${attachmentId}::uuid AND state <> 'PURGED'`;
      if (row === undefined) throw new ApiException('NOT_FOUND');
      return row;
    });
    const range = parseRange(rangeHeader, file.sizeBytes);
    if (range === 'UNSATISFIABLE') {
      res.setHeader('Content-Range', `bytes */${String(file.sizeBytes)}`);
      throw new ApiException('RANGE_NOT_SATISFIABLE');
    }
    const startedAt = Date.now();
    const object = await this.storage.get(file.objectKey, range);
    res.statusCode = range === undefined ? 200 : 206;
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(object.contentLength));
    if (range !== undefined) {
      res.setHeader(
        'Content-Range',
        `bytes ${String(range.start)}-${String(range.end)}/${String(file.sizeBytes)}`,
      );
    }
    res.setHeader('Content-Disposition', contentDisposition(file.filename));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    // Whichever ends first names the cause: pipeline destroys the other stream with an error of
    // its own, so the later event says nothing.
    let cause: 'storage' | 'client' | undefined;
    object.body.once('error', () => {
      cause ??= 'storage';
    });
    res.once('close', () => {
      if (!res.writableFinished) cause ??= 'client';
    });
    // shortcut: nothing bounds the downloads running at once, per account or per process, and the
    // response has no idle timeout, so a client that reads slowly holds one of the process's S3
    // sockets (50 by the SDK default), shared with upload, finalization and readiness. Upgrade
    // before the API routes are reachable from outside: a limit on simultaneous downloads, an idle
    // timeout, or a separate client for downloads.
    pipeline(object.body, res, (error) => {
      if (error && cause === 'storage') this.storage.bodyFailed(startedAt);
    });
  }
}

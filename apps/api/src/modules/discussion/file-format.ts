// File format detection (FR-22, System Design §5.2): the format is read from the bytes, then the
// filename's extension must name that format. The client's Content-Type is never read. Formats:
// PDF, PNG, JPEG and WEBP by their signature; DOCX, XLSX and PPTX as a ZIP whose central
// directory lists `[Content_Types].xml` and the format's main part; TXT and CSV as UTF-8 text,
// which only the extension tells apart.
import type { AttachmentContentType } from '@workaholyx/contracts';

const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_CENTRAL_HEADER = 0x02014b50;
const ZIP_END_OF_DIRECTORY = 0x06054b50;
/** The end record is 22 bytes and may be followed by a comment of at most 65,535 bytes. */
const ZIP_END_SEARCH = 22 + 0xffff;

const OOXML_MAIN_PARTS = {
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'word/document.xml',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xl/workbook.xml',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    'ppt/presentation.xml',
} as const;

const TYPE_OF_EXTENSION: Readonly<Record<string, AttachmentContentType>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
/** A control character (Unicode Cc: C0, DEL and C1) other than tab, LF and CR. */
const FORBIDDEN_TEXT_CHARACTER = /[^\P{Cc}\t\n\r]/u;

/**
 * The format of `bytes` when the extension of `filename` names a format the bytes are, else null.
 * The result is what the server stores as the file's content type.
 */
export function detectFormat(bytes: Buffer, filename: string): AttachmentContentType | null {
  const dot = filename.lastIndexOf('.');
  const declared = dot < 0 ? undefined : TYPE_OF_EXTENSION[filename.slice(dot + 1).toLowerCase()];
  if (declared === undefined) return null;
  return formatsOf(bytes).includes(declared) ? declared : null;
}

/** Every format the bytes are: one signature, the OOXML parts a ZIP holds, or both texts. */
function formatsOf(bytes: Buffer): readonly AttachmentContentType[] {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return ['application/pdf'];
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return ['image/png'];
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return ['image/jpeg'];
  }
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return ['image/webp'];
  }
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === ZIP_LOCAL_HEADER) {
    const entries = zipEntryNames(bytes);
    if (!entries?.has('[Content_Types].xml')) return [];
    return Object.entries(OOXML_MAIN_PARTS)
      .filter(([, part]) => entries.has(part))
      .map(([type]) => type as AttachmentContentType);
  }
  return isText(bytes) ? ['text/plain', 'text/csv'] : [];
}

/**
 * The entry names of a ZIP's central directory, or null when the end record or a directory entry
 * is missing or points outside the bytes. ZIP64 is not read: an OOXML file under 10 MB does not
 * need it, and its end record says 0xFFFF entries, which reads as a broken directory here.
 */
function zipEntryNames(bytes: Buffer): Set<string> | null {
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - ZIP_END_SEARCH); at -= 1) {
    if (bytes.readUInt32LE(at) === ZIP_END_OF_DIRECTORY) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const names = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== ZIP_CENTRAL_HEADER) return null;
    const nameLength = bytes.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    if (next > end) return null;
    names.add(bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8'));
    at = next;
  }
  return names;
}

/** Valid UTF-8, an optional BOM, and no control character other than tab, LF and CR. */
function isText(bytes: Buffer): boolean {
  const body = bytes.subarray(0, 3).equals(UTF8_BOM) ? bytes.subarray(3) : bytes;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return false;
  }
  return !FORBIDDEN_TEXT_CHARACTER.test(text);
}

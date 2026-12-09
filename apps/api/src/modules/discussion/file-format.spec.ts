// The format and extension rules of FR-22 and System Design §5.2 on bytes built here: a few bytes
// of each signature, a minimal ZIP with the entries given, UTF-8 text. No file is read from disk.
import { detectFormat } from './file-format';

/** A stored ZIP of empty entries with these names: local headers, central directory, end record. */
function zip(names: readonly string[], { comment = '' } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([...locals, directory, end, Buffer.from(comment)]);
}

const bytes = (...values: number[]): Buffer => Buffer.from(values);
const ascii = (text: string): Buffer => Buffer.from(text, 'latin1');

const PDF = ascii('%PDF-1.7\n%âã\n1 0 obj\n');
const PNG = Buffer.concat([
  bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  bytes(0, 0, 0, 13),
]);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46);
const WEBP = Buffer.concat([ascii('RIFF'), bytes(0x24, 0, 0, 0), ascii('WEBPVP8 ')]);
const DOCX = zip(['[Content_Types].xml', '_rels/.rels', 'word/document.xml']);
const XLSX = zip(['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
const PPTX = zip(['[Content_Types].xml', 'ppt/presentation.xml']);
const TEXT = Buffer.from('Notes\tline one\r\nline two é中\n', 'utf8');
const CSV = Buffer.from('a,b\n1,2\n', 'utf8');

describe('detectFormat accepts each format with its extension (FR-22)', () => {
  it.each([
    ['report.pdf', PDF, 'application/pdf'],
    ['image.png', PNG, 'image/png'],
    ['photo.jpg', JPEG, 'image/jpeg'],
    ['photo.jpeg', JPEG, 'image/jpeg'],
    ['photo.webp', WEBP, 'image/webp'],
    [
      'letter.docx',
      DOCX,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ],
    ['sheet.xlsx', XLSX, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    [
      'slides.pptx',
      PPTX,
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ],
    ['notes.txt', TEXT, 'text/plain'],
    ['table.csv', CSV, 'text/csv'],
  ])('%s', (filename, content, type) => {
    expect(detectFormat(content, filename)).toBe(type);
  });

  it('reads the extension in any case and after the last dot only', () => {
    expect(detectFormat(PDF, 'Report.Final.PDF')).toBe('application/pdf');
    expect(detectFormat(JPEG, 'IMG.JPeG')).toBe('image/jpeg');
  });

  it('accepts text with a UTF-8 BOM, and tells TXT from CSV by the extension only', () => {
    const withBom = Buffer.concat([bytes(0xef, 0xbb, 0xbf), CSV]);
    expect(detectFormat(withBom, 'table.csv')).toBe('text/csv');
    expect(detectFormat(withBom, 'table.txt')).toBe('text/plain');
  });

  it('finds the ZIP directory behind an archive comment', () => {
    const docx = zip(['[Content_Types].xml', 'word/document.xml'], { comment: 'PK comment' });
    expect(detectFormat(docx, 'letter.docx')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
  });
});

describe('detectFormat refuses (FR-22, System Design §5.2)', () => {
  it.each([
    ['a PNG named .pdf', PNG, 'image.pdf'],
    ['a PDF named .png', PDF, 'report.png'],
    ['a JPEG named .webp', JPEG, 'photo.webp'],
    ['a DOCX named .xlsx', DOCX, 'letter.xlsx'],
    ['an XLSX named .pptx', XLSX, 'sheet.pptx'],
    ['a PDF named .txt: the signature decides before the text', PDF, 'report.txt'],
    ['text named .pdf', TEXT, 'notes.pdf'],
    ['a supported file with no extension', PDF, 'report'],
    ['a supported file with an unsupported extension', DOCX, 'letter.zip'],
    ['a name that ends in a dot', PDF, 'report.'],
  ])('a mismatched extension: %s', (_case, content, filename) => {
    expect(detectFormat(content, filename)).toBeNull();
  });

  it('an unknown signature', () => {
    expect(
      detectFormat(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x01), 'image.png'),
    ).toBeNull();
    expect(detectFormat(ascii('RIFF\u0000\u0000\u0000\u0000WAVE'), 'sound.webp')).toBeNull();
    expect(detectFormat(ascii('%PDF'), 'report.pdf')).toBeNull();
    expect(detectFormat(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a), 'image.png')).toBeNull();
    expect(detectFormat(bytes(0xff, 0xd8), 'photo.jpg')).toBeNull();
  });

  it('a ZIP without the OOXML entries', () => {
    expect(detectFormat(zip(['word/document.xml']), 'letter.docx')).toBeNull();
    expect(detectFormat(zip(['[Content_Types].xml']), 'letter.docx')).toBeNull();
    expect(
      detectFormat(zip(['[Content_Types].xml', 'word/document.xml']), 'sheet.xlsx'),
    ).toBeNull();
    expect(detectFormat(zip(['readme.txt']), 'letter.docx')).toBeNull();
  });

  it('a ZIP whose directory is missing or points outside the bytes', () => {
    expect(detectFormat(DOCX.subarray(0, DOCX.length - 22), 'letter.docx')).toBeNull();
    const broken = Buffer.from(DOCX);
    broken.writeUInt32LE(DOCX.length + 100, DOCX.length - 6);
    expect(detectFormat(broken, 'letter.docx')).toBeNull();
    const overlong = Buffer.from(DOCX);
    overlong.writeUInt16LE(50, DOCX.length - 12);
    expect(detectFormat(overlong, 'letter.docx')).toBeNull();
  });

  it('a legacy .doc (an OLE compound file), under any of the supported names', () => {
    const doc = Buffer.concat([
      bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1),
      Buffer.alloc(64),
    ]);
    for (const name of ['letter.doc', 'letter.docx', 'letter.txt']) {
      expect(detectFormat(doc, name)).toBeNull();
    }
  });

  it.each([
    ['NUL', '\u0000'],
    ['a C0 control', '\u0007'],
    ['vertical tab', '\u000b'],
    ['form feed', '\u000c'],
    ['escape', '\u001b'],
    ['DEL', '\u007f'],
    ['a C1 control', '\u0085'],
  ])('text with %s', (_case, character) => {
    const text = Buffer.from(`line one${character}line two\n`, 'utf8');
    expect(detectFormat(text, 'notes.txt')).toBeNull();
    expect(detectFormat(text, 'table.csv')).toBeNull();
  });

  it.each([
    ['a lone continuation byte', bytes(0x61, 0x80, 0x62)],
    ['a truncated sequence', bytes(0x61, 0xe4, 0xb8)],
    ['an overlong encoding', bytes(0xc0, 0xaf)],
    ['an encoded surrogate', bytes(0xed, 0xa0, 0x80)],
    ['Latin-1 text', Buffer.from('café', 'latin1')],
  ])('invalid UTF-8: %s', (_case, content) => {
    expect(detectFormat(content, 'notes.txt')).toBeNull();
  });
});

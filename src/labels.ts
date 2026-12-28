import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

export type LabelFormat = 'PDF' | 'PNG' | 'ZPL';

/** A 4 by 6 inch label that opens and prints like a real one, but says that it is a test. */
export function makeLabel(format: LabelFormat, lines: string[], trackingId: string): Buffer {
  const text = ['TEST LABEL - NOT FOR SHIPPING', ...lines, `Tracking: ${trackingId}`].map((line) => line.replace(/[^\x20-\x7e]/g, '?'));
  if (format === 'PNG') return png(trackingId);
  return Buffer.from(format === 'PDF' ? pdf(text) : zpl(text, trackingId), 'latin1');
}

function zpl(lines: string[], trackingId: string): string {
  const field = (line: string) => line.replace(/[\^~]/g, ' ');
  const rows = lines.map((line, index) => `^FO40,${40 + index * 50}^A0N,30,30^FD${field(line)}^FS`);
  return ['^XA', ...rows, `^FO40,900^BCN,200^FD${field(trackingId)}^FS`, '^XZ'].join('\n');
}

function pdf(lines: string[]): string {
  const rows = lines.map((line) => `(${line.replace(/[\\()]/g, '\\$&')}) Tj T*`).join('\n');
  const content = `BT /F1 11 Tf 18 390 Td 18 TL\n${rows}\nET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 288 432] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let text = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const start = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
  return `${text}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
}

/** Drawing text would need a font, so the picture is a bar pattern that differs for each parcel. */
function png(trackingId: string): Buffer {
  const [width, height] = [812, 1218];
  const pattern = createHash('sha256').update(trackingId).digest();
  const rowBytes = Math.ceil(width / 8);
  const blank = Buffer.alloc(rowBytes + 1, 0xff);
  blank[0] = 0;
  const bars = Buffer.from(blank);
  for (let i = 0; i < 80; i++) bars[11 + i] = pattern[i % pattern.length]!;
  const pixels = Buffer.concat(Array.from({ length: height }, (_, y) => (y > 400 && y < 800 ? bars : blank)));
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([1, 0, 0, 0, 0], 8);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

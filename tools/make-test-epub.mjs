#!/usr/bin/env node
// Writes a small, valid EPUB 3 for device tests that upload a book (11-author, the author journey):
//   node tools/make-test-epub.mjs out.epub
// Original placeholder text, three chapters of about 2,000 words, so the verification Worker's word
// counts and chapter checks have something real to work on. No third-party book is ever bundled.
import { writeFileSync } from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';

const out = process.argv[2] ?? 'maestro-book.epub';
const sentences = [
  'The harmattan came early that year and covered the market roofs in a fine red dust.',
  'Adaeze counted the jars twice before she opened the shop, because her mother always had.',
  'Down the road a radio played highlife, and the bus conductors called out their routes.',
  'She kept a small notebook for every customer who promised to pay on Friday.',
  'By noon the street smelled of roasted corn, diesel and the first rain clouds.',
  'Her brother wrote from Kano that the new school had a library with a blue door.',
  'Every evening she read one chapter aloud to the children who waited by the counter.',
  'Nobody in the family remembered who had planted the mango tree behind the house.',
];
const paragraph = (seed) =>
  Array.from({ length: 12 }, (_, i) => sentences[(seed + i) % sentences.length]).join(' ');
const chapter = (n) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
<head><title>Chapter ${n}</title></head>
<body><section epub:type="chapter"><h1>Chapter ${n}</h1>
${Array.from({ length: 14 }, (_, i) => `<p>${paragraph(n * 7 + i)}</p>`).join('\n')}
</section></body></html>`;

const chapters = [1, 2, 3];
const files = [
  ['mimetype', 'application/epub+zip'],
  [
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
  ],
  [
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">urn:uuid:4f1c2a7e-9b3d-4e61-8a2f-0c5d7e9b1a34</dc:identifier>
<dc:title>The Mango Tree on Ojo Road</dc:title><dc:creator>Test Author</dc:creator><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-12-01T00:00:00Z</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${chapters.map((n) => `<item id="c${n}" href="c${n}.xhtml" media-type="application/xhtml+xml"/>`).join('\n')}
</manifest>
<spine>${chapters.map((n) => `<itemref idref="c${n}"/>`).join('')}</spine>
</package>`,
  ],
  [
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
<head><title>Contents</title></head><body><nav epub:type="toc"><ol>
${chapters.map((n) => `<li><a href="c${n}.xhtml">Chapter ${n}</a></li>`).join('\n')}
</ol></nav></body></html>`,
  ],
  ...chapters.map((n) => [`OEBPS/c${n}.xhtml`, chapter(n)]),
];

// A minimal zip writer: "mimetype" first and stored, the rest deflated (the EPUB container rule).
const local = [];
const central = [];
let offset = 0;
for (const [name, text] of files) {
  const data = Buffer.from(text, 'utf8');
  const stored = name === 'mimetype';
  const body = stored ? data : deflateRawSync(data);
  const nameBuf = Buffer.from(name, 'utf8');
  const crc = crc32(data);
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  head.writeUInt16LE(20, 4);
  head.writeUInt16LE(0, 6);
  head.writeUInt16LE(stored ? 0 : 8, 8);
  head.writeUInt32LE(0, 10);
  head.writeUInt32LE(crc, 14);
  head.writeUInt32LE(body.length, 18);
  head.writeUInt32LE(data.length, 22);
  head.writeUInt16LE(nameBuf.length, 26);
  head.writeUInt16LE(0, 28);
  local.push(head, nameBuf, body);
  const dir = Buffer.alloc(46);
  dir.writeUInt32LE(0x02014b50, 0);
  dir.writeUInt16LE(20, 4);
  dir.writeUInt16LE(20, 6);
  dir.writeUInt16LE(0, 8);
  dir.writeUInt16LE(stored ? 0 : 8, 10);
  dir.writeUInt32LE(0, 12);
  dir.writeUInt32LE(crc, 16);
  dir.writeUInt32LE(body.length, 20);
  dir.writeUInt32LE(data.length, 24);
  dir.writeUInt16LE(nameBuf.length, 28);
  dir.writeUInt32LE(offset, 42);
  central.push(dir, nameBuf);
  offset += head.length + nameBuf.length + body.length;
}
const dirBuf = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(dirBuf.length, 12);
end.writeUInt32LE(offset, 16);
writeFileSync(out, Buffer.concat([...local, dirBuf, end]));
console.log(`wrote ${out} (${chapters.length} chapters)`);

// Classic ZIP for our small, regular-file-only release tree. No host timestamps or extras.
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';

export function zipBytes(entries) {
  assert(entries.size > 0 && entries.size < 0xffff);
  const bodies = [], directory = [], seen = new Set();
  let offset = 0;
  for (const key of [...entries.keys()].sort()) {
    assert(/^[\w.-]+(?:\/[\w.-]+)*$/u.test(key) && !key.split('/').some(p => /^\.\.?$/u.test(p)));
    assert(!seen.has(key.toLowerCase()), 'duplicate ZIP path');
    seen.add(key.toLowerCase());
    const name = Buffer.from(key);
    const data = Buffer.from(entries.get(key));
    assert(name.length <= 65535 && data.length < 0xffffffff);
    const packed = deflateRawSync(data, { level: 9 });
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6); // UTF-8
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(33, 12); // DOS 1980-01-01 00:00:00
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4);
    record.writeUInt16LE(0o100644, 40);
    record.writeUInt32LE(offset, 42);
    bodies.push(header, name, packed);
    directory.push(record, name);
    offset += header.length + name.length + packed.length;
    assert(offset < 0xffffffff);
  }
  const index = Buffer.concat(directory);
  assert(index.length + offset + 22 < 0xffffffff);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, index, end]);
}

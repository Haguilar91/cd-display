// A small zip writer (deflate), enough for the webapp bundle.
import { crc32, deflateRawSync } from 'node:zlib';

/** files: [{name, data}] */
export function zip(files) {
    const parts = [];
    const directory = [];
    let offset = 0;
    for (const { name, data } of files) {
        const label = Buffer.from(name);
        const packed = deflateRawSync(data, { level: 9 });
        const fields = Buffer.alloc(26);
        fields.writeUInt16LE(20, 0); // version needed
        fields.writeUInt16LE(0x800, 2); // UTF-8 names
        fields.writeUInt16LE(8, 4); // deflate
        fields.writeUInt32LE(0x00210000, 6); // 1980-01-01, so the same input gives the same file
        fields.writeUInt32LE(crc32(data), 10);
        fields.writeUInt32LE(packed.length, 14);
        fields.writeUInt32LE(data.length, 18);
        fields.writeUInt16LE(label.length, 22);
        const local = Buffer.alloc(4);
        local.writeUInt32LE(0x04034b50);
        parts.push(local, fields, label, packed);
        const central = Buffer.alloc(6);
        central.writeUInt32LE(0x02014b50);
        central.writeUInt16LE(20, 4);
        const tail = Buffer.alloc(14);
        tail.writeUInt32LE(offset, 10);
        directory.push(Buffer.concat([central, fields, tail, label]));
        offset += 30 + label.length + packed.length;
    }
    const list = Buffer.concat(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(list.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, list, end]);
}

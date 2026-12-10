const MAX_PACKET = 9_000;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const mdnsServices = ['_thingino._tcp', '_rtsp._tcp', '_rtsps._tcp', '_https._tcp'] as const;
export type MdnsService = (typeof mdnsServices)[number];

export const dnsType = { a: 1, ptr: 12, txt: 16, srv: 33 } as const;

export interface MdnsQuestion {
  name: string[];
  type: (typeof dnsType)[keyof typeof dnsType];
}

export type MdnsRecord =
  { name: string[] } & (
    { type: typeof dnsType.a; address: string } |
    { type: typeof dnsType.ptr; target: string[] } |
    { type: typeof dnsType.txt; values: string[] } |
    { type: typeof dnsType.srv; target: string[]; port: number }
  );

export function mdnsQuery(questions: MdnsQuestion[], id: number) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(questions.length, 4);
  const parts = [header];
  for (const { name, type } of questions) {
    for (const label of name) {
      const bytes = Buffer.from(label);
      parts.push(Buffer.from([bytes.length]), bytes);
    }
    parts.push(Buffer.from([0, 0, type, 0, 1]));
  }
  return Buffer.concat(parts);
}

function readName(packet: Buffer, start: number, end = packet.length) {
  const labels: string[] = [];
  let offset = start;
  let next: number | undefined;
  let length = 1;
  for (;;) {
    if (offset >= end) throw new Error();
    const size = packet[offset];
    if (size === 0) return { labels, next: next ?? offset + 1 };
    if ((size & 0xc0) === 0xc0) {
      if (offset + 2 > end) throw new Error();
      const pointer = packet.readUInt16BE(offset) & 0x3fff;
      if (pointer < 12 || pointer >= offset) throw new Error();
      next ??= offset + 2;
      end = offset;
      offset = pointer;
      continue;
    }
    length += size + 1;
    if (size > 63 || length > 255 || offset + size + 1 > end) throw new Error();
    labels.push(utf8.decode(packet.subarray(offset + 1, offset + size + 1)));
    offset += size + 1;
  }
}

function readTxt(packet: Buffer, start: number, end: number) {
  const values: string[] = [];
  let offset = start;
  while (offset < end) {
    const next = offset + 1 + packet[offset];
    if (next > end) throw new Error();
    try { values.push(utf8.decode(packet.subarray(offset + 1, next))); }
    catch { /* Ignore non-text TXT entries. */ }
    offset = next;
  }
  return values;
}

export function parseMdnsPacket(packet: Buffer, id = 0): MdnsRecord[] {
  if (packet.length < 12 || packet.length > MAX_PACKET || packet.readUInt16BE(0) !== id ||
      (packet.readUInt16BE(2) & 0xf80f) !== 0x8000) return [];
  const questions = packet.readUInt16BE(4);
  const answers = packet.readUInt16BE(6);
  const authorities = packet.readUInt16BE(8);
  const count = answers + authorities + packet.readUInt16BE(10);
  const records: MdnsRecord[] = [];
  try {
    let offset = 12;
    for (let index = 0; index < questions; index++) {
      offset = readName(packet, offset).next + 4;
      if (offset > packet.length) throw new Error();
    }
    for (let index = 0; index < count; index++) {
      const { labels: name, next } = readName(packet, offset);
      if (next + 10 > packet.length) throw new Error();
      const type = packet.readUInt16BE(next);
      const recordClass = packet.readUInt16BE(next + 2) & 0x7fff;
      const ttl = packet.readUInt32BE(next + 4);
      const length = packet.readUInt16BE(next + 8);
      const start = next + 10;
      offset = start + length;
      if (offset > packet.length) throw new Error();
      if (recordClass !== 1 || !ttl || (index >= answers && index < answers + authorities)) continue;
      if (type === dnsType.ptr || type === dnsType.srv) {
        const startName = start + (type === dnsType.srv ? 6 : 0);
        const target = readName(packet, startName, offset);
        if (target.next !== offset) throw new Error();
        if (type === dnsType.ptr) records.push({ name, type, target: target.labels });
        else records.push({ name, type, target: target.labels, port: packet.readUInt16BE(start + 4) });
      } else if (type === dnsType.txt) {
        records.push({ name, type, values: readTxt(packet, start, offset) });
      } else if (type === dnsType.a && length === 4) {
        records.push({ name, type, address: packet.subarray(start, offset).join('.') });
      }
    }
    return records;
  } catch {
    return [];
  }
}

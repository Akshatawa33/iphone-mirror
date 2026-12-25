// Minimal Apple binary plist reader/writer. Whole-number values are Numbers, or BigInt when too large.
'use strict';

function parse(buf) {
  if (buf.length < 40 || buf.toString('latin1', 0, 6) !== 'bplist') throw new Error('not a binary plist');
  const end = buf.length - 32, offSize = buf[end + 6], refSize = buf[end + 7];
  const count = Number(buf.readBigUInt64BE(end + 8)), top = Number(buf.readBigUInt64BE(end + 16)), table = Number(buf.readBigUInt64BE(end + 24));
  const uint = (at, size) => {
    if (size < 1 || at + size > buf.length) throw new Error('bad plist');
    let v = 0n;
    for (let i = 0; i < size; i++) v = (v << 8n) | BigInt(buf[at + i]);
    if (size >= 8) v = BigInt.asIntN(64, v);
    return v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER ? Number(v) : v;
  };
  const read = (index, depth) => {
    if (index >= count || depth > 16) throw new Error('bad plist');
    let at = uint(table + index * offSize, offSize);
    const type = buf[at] >> 4;
    let n = buf[at++] & 15;
    if (type === 0) return n === 9 ? true : n === 8 ? false : null;
    if (type === 1) return uint(at, 1 << n);
    if (type === 2) return n === 2 ? buf.readFloatBE(at) : buf.readDoubleBE(at);
    if (type === 3) return buf.readDoubleBE(at);
    if (n === 15) { const size = 1 << (buf[at++] & 15); n = uint(at, size); at += size; }
    if (n > buf.length) throw new Error('bad plist');
    if (type === 4) return buf.subarray(at, at + n);
    if (type === 5) return buf.toString('latin1', at, at + n);
    if (type === 6) return Buffer.from(buf.subarray(at, at + 2 * n)).swap16().toString('utf16le');
    if (type === 10) return Array.from({ length: n }, (_, i) => read(uint(at + i * refSize, refSize), depth + 1));
    if (type === 13) {
      const out = Object.create(null);
      for (let i = 0; i < n; i++) out[read(uint(at + i * refSize, refSize), depth + 1)] = read(uint(at + (n + i) * refSize, refSize), depth + 1);
      return out;
    }
    return null;
  };
  return read(top, 0);
}

class Real { constructor(value) { this.value = value; } }

function write(root) {
  const objects = [];
  const int = v => { const b = Buffer.alloc(9); b[0] = 0x13; b.writeBigInt64BE(BigInt.asIntN(64, BigInt(v)), 1); return b; };
  const head = (type, n) => n < 15 ? Buffer.of(type << 4 | n) : Buffer.concat([Buffer.of(type << 4 | 15), int(n)]);
  const refs = list => { const b = Buffer.alloc(list.length * 2); list.forEach((r, i) => b.writeUInt16BE(r, i * 2)); return b; };
  const add = v => {
    const id = objects.push(null) - 1;
    let b;
    if (typeof v === 'boolean') b = Buffer.of(v ? 9 : 8);
    else if (typeof v === 'number' || typeof v === 'bigint') b = int(v);
    else if (v instanceof Real) { b = Buffer.alloc(9); b[0] = 0x23; b.writeDoubleBE(v.value, 1); }
    else if (Buffer.isBuffer(v)) b = Buffer.concat([head(4, v.length), v]);
    else if (typeof v === 'string') b = /^[\x00-\x7f]*$/.test(v) ? Buffer.concat([head(5, v.length), Buffer.from(v, 'latin1')])
      : Buffer.concat([head(6, v.length), Buffer.from(v, 'utf16le').swap16()]);
    else if (Array.isArray(v)) b = Buffer.concat([head(10, v.length), refs(v.map(add))]);
    else { const k = Object.keys(v); b = Buffer.concat([head(13, k.length), refs(k.map(add)), refs(k.map(x => add(v[x])))]); }
    objects[id] = b;
    return id;
  };
  add(root);
  let at = 8;
  const table = Buffer.alloc(objects.length * 4);
  objects.forEach((o, i) => { table.writeUInt32BE(at, i * 4); at += o.length; });
  const trailer = Buffer.alloc(32);
  trailer[6] = 4; trailer[7] = 2;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(at), 24);
  return Buffer.concat([Buffer.from('bplist00'), ...objects, table, trailer]);
}

module.exports = { parse, write, Real };

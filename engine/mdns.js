// Announces the AirPlay receiver on one network adapter only: the iPhone's USB link.
'use strict';
const dgram = require('dgram');
const GROUP = '224.0.0.251', PORT = 5353, PTR = 12, TXT = 16, SRV = 33, A = 1, ANY = 255;

// Labels are passed as arrays because service names may contain dots.
const nameBytes = labels => Buffer.concat([...labels.map(l => { const b = Buffer.from(l).subarray(0, 63); return Buffer.concat([Buffer.of(b.length), b]); }), Buffer.of(0)]);
const key = labels => labels.join('\0').toLowerCase();

function record(labels, type, ttl, data) {
  const h = Buffer.alloc(10);
  h.writeUInt16BE(type, 0); h.writeUInt16BE(type === PTR ? 1 : 0x8001, 2); h.writeUInt32BE(ttl, 4); h.writeUInt16BE(data.length, 8);
  return Buffer.concat([nameBytes(labels), h, data]);
}

function questions(msg) {
  const out = [];
  if (msg.length < 12 || msg[2] & 0x80) return out;
  let at = 12;
  for (let q = msg.readUInt16BE(4); q > 0; q--) {
    const labels = [];
    let p = at, jumped = false;
    for (let hops = 0; ;) {
      if (p >= msg.length) return out;
      const n = msg[p];
      if (n === 0) { if (!jumped) at = p + 1; break; }
      if (n >= 192) {
        if (p + 1 >= msg.length || ++hops > 10) return out;
        if (!jumped) at = p + 2;
        jumped = true; p = (n & 63) << 8 | msg[p + 1];
      } else { labels.push(msg.toString('utf8', p + 1, p + 1 + n)); p += n + 1; }
    }
    if (at + 4 > msg.length) return out;
    out.push({ name: key(labels), type: msg.readUInt16BE(at), unicast: !!(msg.readUInt16BE(at + 2) & 0x8000) });
    at += 4;
  }
  return out;
}

function advertise({ ip, host, services, log }) {
  const hostName = [host, 'local'];
  const packet = ttl => {
    const rr = [];
    for (const s of services) {
      const type = [s.type, '_tcp', 'local'], full = [s.name, ...type];
      const srv = Buffer.alloc(6); srv.writeUInt16BE(s.port, 4);
      const txt = Buffer.concat(Object.entries(s.txt).map(([k, v]) => { const b = Buffer.from(`${k}=${v}`); return Buffer.concat([Buffer.of(b.length), b]); }));
      rr.push(record(['_services', '_dns-sd', '_udp', 'local'], PTR, ttl, nameBytes(type)), record(type, PTR, ttl, nameBytes(full)),
        record(full, SRV, ttl && 120, Buffer.concat([srv, nameBytes(hostName)])), record(full, TXT, ttl, txt));
    }
    rr.push(record(hostName, A, ttl && 120, Buffer.from(ip.split('.').map(Number))));
    const h = Buffer.alloc(12); h.writeUInt16BE(0x8400, 2); h.writeUInt16BE(rr.length, 6);
    return Buffer.concat([h, ...rr]);
  };
  const names = new Map([[key(['_services', '_dns-sd', '_udp', 'local']), [PTR]], [key(hostName), [A]]]);
  for (const s of services) { names.set(key([s.type, '_tcp', 'local']), [PTR]); names.set(key([s.name, s.type, '_tcp', 'local']), [SRV, TXT]); }

  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const send = (ttl, port = PORT, to = GROUP, done) => socket.send(packet(ttl), port, to, done || (e => { if (e) log(`discovery: ${e.message}`); }));
  socket.on('error', e => log(`ERROR discovery: ${e.message}`));
  socket.on('message', (msg, from) => {
    const hits = questions(msg).filter(q => names.has(q.name) && (q.type === ANY || names.get(q.name).includes(q.type)));
    if (!hits.length) return;
    send(4500);
    if (from.port !== PORT || hits.some(q => q.unicast)) send(4500, from.port, from.address);
  });
  socket.bind(PORT, () => {
    socket.addMembership(GROUP, ip); socket.setMulticastInterface(ip); socket.setMulticastTTL(255);
    for (const ms of [0, 1000, 3000]) setTimeout(() => send(4500), ms).unref();
  });
  return { goodbye: done => send(0, PORT, GROUP, done) };
}

module.exports = { advertise, questions };

// Self-check: a simulated iPhone pairs, encrypts and streams video and sound to the real server.
// Run: node engine/test.js
'use strict';
const assert = require('assert'), crypto = require('crypto'), dgram = require('dgram'), net = require('net'), os = require('os'), path = require('path'), fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const plist = require('./bplist'), fairplay = require('./playfair'), { questions } = require('./mdns');
const sha512 = (...p) => { const h = crypto.createHash('sha512'); p.forEach(x => h.update(x)); return h.digest(); };
const IP = '127.0.0.1';

// Handshake recorded from a real device (serezhka/java-airplay-lib test data).
const FP1 = Buffer.from('46504c590301010000000004020000bb', 'hex');
const FP2 = Buffer.from(Int8Array.from([70,80,76,89,3,1,3,0,0,0,0,-104,0,-113,26,-100,-40,-92,-10,52,109,20,120,6,-62,-67,-118,75,-47,-71,-109,-45,-61,106,-95,1,36,-104,-7,78,-1,-13,70,123,-49,27,49,-104,98,92,-94,69,-114,62,-48,30,-35,53,-25,41,53,125,-7,75,-128,-51,10,-50,35,84,-42,-116,-29,127,94,24,-16,-49,-46,109,65,103,21,63,-64,-76,54,35,22,111,8,-58,111,-45,1,56,14,-80,-98,-97,-115,-24,59,-46,-82,-57,-92,1,-15,-5,-67,-13,46,10,-43,81,-24,121,63,-25,-63,25,35,51,-103,-91,53,76,-59,67,7,30,-68,-50,-32,-84,-123,34,-82,27,-85,51,-44,65,-60,120,-11,99,-50,-3,66,117,-5,85,90,58,-29,58,-40,-71,-7,-108,-7,-75]).buffer);
const EKEY = Buffer.from(Int8Array.from([70,80,76,89,1,2,1,0,0,0,0,60,0,0,0,0,63,121,70,-69,3,-8,117,-13,83,72,105,-51,-11,-43,-1,17,0,0,0,16,24,-109,13,105,-32,-125,-73,-128,21,29,-31,72,-41,112,-36,-75,57,110,71,-72,-25,-59,102,22,19,-43,35,74,-20,86,15,16,126,5,15,-45]).buffer);

// One AAC-ELD stereo frame holding a steady tone near 1 kHz.
function toneFrame() {
  const ch = '10111110' + '0000' + '00101' + '0001' + '00001' + '0' + '0' + '10000';
  const bits = ('000110' + '00' + ch + ch).padEnd(160, '0');
  return Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
}

function testVideo(seconds, size = '590x1280', hevc = false) {
  const h264 = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30:duration=${seconds}`, '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '9999',
    ...(hevc ? ['-c:v', 'libx265', '-x265-params', 'log-level=error:slices=1:info=0', '-f', 'hevc'] : ['-c:v', 'libx264', '-x264-params', 'slices=1:sliced-threads=0:aud=0', '-f', 'h264']), '-'], { maxBuffer: 1e9 });
  const nals = [];
  for (let at = h264.indexOf('\0\0\x01', 0, 'latin1'); at >= 0;) {
    const next = h264.indexOf('\0\0\x01', at + 3, 'latin1');
    let end = next < 0 ? h264.length : next;
    while (next >= 0 && h264[end - 1] === 0) end--;
    nals.push(h264.subarray(at + 3, end)); at = next;
  }
  const type = n => hevc ? n[0] >> 1 & 63 : n[0] & 31, first = t => nals.find(n => type(n) === t);
  return { hevc, params: (hevc ? [32, 33, 34] : [7, 8]).map(first), frames: nals.filter(n => hevc ? type(n) < 32 : [1, 5].includes(type(n))) };
}

// The unencrypted packet in which the iPhone describes its video.
function videoConfig({ hevc, params }) {
  const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  if (!hevc) return Buffer.concat([Buffer.of(1, 100, 0, 40, 255, 225), u16(params[0].length), params[0], Buffer.of(1), u16(params[1].length), params[1]]);
  const entry = Buffer.alloc(114); entry.write('hvc1', 4, 'latin1'); entry.write('colr', 90, 'latin1'); entry.write('hvcC', 110, 'latin1'); // another box may come first
  return Buffer.concat([entry, Buffer.from('0101600000009000000000009900000000000000000003', 'hex'), ...params.flatMap((p, i) => [Buffer.of(0xa0 + i, 0, 1), u16(p.length), p])]);
}

async function phone(port, { video, onStep = () => {} }) {
  const socket = net.connect(port, IP); await new Promise(r => socket.once('connect', r));
  let cseq = 0, buf = Buffer.alloc(0), waiting;
  const parse = () => {
    const end = buf.indexOf('\r\n\r\n'); if (end < 0) return;
    const head = buf.toString('latin1', 0, end), size = Number(/content-length: (\d+)/i.exec(head)[1]);
    if (buf.length < end + 4 + size) return;
    const body = Buffer.from(buf.subarray(end + 4, end + 4 + size)); buf = buf.subarray(end + 4 + size); waiting({ head, body });
  };
  socket.on('data', d => { buf = Buffer.concat([buf, d]); parse(); }).on('error', () => {});
  const ask = async (method, url, body = Buffer.alloc(0), type = 'application/octet-stream') => {
    const reply = new Promise(r => { waiting = r; });
    socket.write(Buffer.concat([Buffer.from(`${method} ${url} RTSP/1.0\r\nCSeq: ${cseq++}\r\n${body.length ? `Content-Type: ${type}\r\nContent-Length: ${body.length}\r\n` : ''}\r\n`), body]));
    const r = await reply; assert.match(r.head, /^RTSP\/1.0 200 OK/, `${method} ${url}: ${r.head}`); return r.body;
  };
  const askPlist = async (method, url, o) => plist.parse(await ask(method, url, plist.write(o), 'application/x-apple-binary-plist'));

  assert((await askPlist('GET', '/info', { qualifier: ['txtAirPlay'] })).txtAirPlay.length > 50);
  const info = plist.parse(await ask('GET', '/info')); assert.equal(info.name, 'iPhone Mirror'); assert([0x5A7FFEE6, 0x4005A7FFEE6][+(info.displays[0].width > 1920)] === info.features, 'H.265 is offered only above 1080p');

  const jwk = k => Buffer.from(k.export({ format: 'jwk' }).x, 'base64url'), pub = (crv, x) => crypto.createPublicKey({ key: { kty: 'OKP', crv, x: x.toString('base64url') }, format: 'jwk' });
  const ed = crypto.generateKeyPairSync('ed25519'), x = crypto.generateKeyPairSync('x25519'), xPub = jwk(x.publicKey);
  const serverEd = await ask('POST', '/pair-setup', jwk(ed.publicKey));
  const v1 = await ask('POST', '/pair-verify', Buffer.concat([Buffer.of(1, 0, 0, 0), xPub, jwk(ed.publicKey)]));
  const serverX = v1.subarray(0, 32), secret = crypto.diffieHellman({ privateKey: x.privateKey, publicKey: pub('X25519', serverX) });
  const c = crypto.createCipheriv('aes-128-ctr', sha512('Pair-Verify-AES-Key', secret).subarray(0, 16), sha512('Pair-Verify-AES-IV', secret).subarray(0, 16));
  assert(crypto.verify(null, Buffer.concat([serverX, xPub]), pub('Ed25519', serverEd), c.update(v1.subarray(32))), 'server signature');
  await ask('POST', '/pair-verify', Buffer.concat([Buffer.of(0, 0, 0, 0), c.update(crypto.sign(null, Buffer.concat([xPub, serverX]), ed.privateKey))]));
  assert.equal((await ask('POST', '/fp-setup', FP1)).length, 142); assert.equal((await ask('POST', '/fp-setup', FP2)).length, 32);
  onStep('paired');

  const boot = 5000, t0 = performance.now(), now = () => boot + (performance.now() - t0) / 1000;
  const key = sha512(fairplay.decryptKey(FP2, EKEY), secret).subarray(0, 16), iv = crypto.randomBytes(16);
  const timing = dgram.createSocket('udp4'); await new Promise(r => timing.bind(0, IP, r));
  let asked = 0; timing.on('message', () => asked++);
  const s1 = await askPlist('SETUP', 'rtsp://x/1', { ekey: EKEY, eiv: iv, timingProtocol: 'NTP', timingPort: timing.address().port, model: 'iPhone0,0', name: 'Test' });
  assert(s1.timingPort > 0);
  const id = 14539175628808929506n; // needs the full unsigned 64-bit range
  const s2 = await askPlist('SETUP', 'rtsp://x/1', { streams: [{ type: 110, streamConnectionID: id }] });
  const s3 = await askPlist('SETUP', 'rtsp://x/1', { streams: [{ type: 96, ct: 8, spf: 480, audioFormat: 0x1000000, controlPort: 1 }] });
  await ask('RECORD', 'rtsp://x/1'); await ask('SET_PARAMETER', 'rtsp://x/1', Buffer.from('volume: -6.0\r\n'), 'text/parameters');
  onStep('streaming');

  const vs = net.connect(s2.streams[0].dataPort, IP); await new Promise(r => vs.once('connect', r)); vs.on('error', () => {});
  const cv = crypto.createCipheriv('aes-128-ctr', sha512(`AirPlayStreamKey${id}`, key).subarray(0, 16), sha512(`AirPlayStreamIV${id}`, key).subarray(0, 16));
  const send = (type, ts, body) => { const h = Buffer.alloc(128); h.writeUInt32LE(body.length); h[4] = type; h.writeUInt32LE(Math.floor(ts % 1 * 2 ** 32), 8); h.writeUInt32LE(Math.floor(ts), 12); vs.write(Buffer.concat([h, body])); };
  const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }, u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
  send(1, now(), videoConfig(video));

  const as = dgram.createSocket('udp4'), a = s3.streams[0], rtp0 = 4294967000; // wraps during the test
  as.bind(0, IP);
  const tone = toneFrame(), start = now(), sync = Buffer.alloc(20); sync.set([0x90, 0xd4, 0, 4]);
  sync.writeUInt32BE(rtp0, 4); sync.writeUInt32BE(Math.floor(start) + 2208988800, 8); sync.writeUInt32BE(Math.floor(start % 1 * 2 ** 32), 12);
  as.send(sync, a.controlPort, IP);
  const packet = n => {
    const e = crypto.createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false), whole = tone.length & ~15;
    return Buffer.concat([Buffer.of(0x80, 0x60), u16((65500 + n) & 0xffff), u32(rtp0 + 480 * n), u32(0), e.update(tone.subarray(0, whole)), tone.subarray(whole)]);
  };
  let sentA = 0, sentV = 0;
  await new Promise(done => {
    const tick = setInterval(() => {
      const t = now() - start;
      for (; sentA < t * 44100 / 480; sentA++) for (const back of [2, 1, 0]) if (sentA >= back && !(back === 0 && sentA % 50 === 7)) as.send(packet(sentA - back), a.dataPort, IP); // drop some; repeats must cover them
      for (; sentV < video.frames.length && sentV < t * 30; sentV++) send(0, start + sentV / 30, cv.update(Buffer.concat([u32(video.frames[sentV].length), video.frames[sentV]])));
      if (sentV === video.frames.length) { clearInterval(tick); done(); }
    }, 8);
  });
  assert(asked > 0, 'server asked for the time');
  return { sentA, sentV, async stop() { await ask('TEARDOWN', 'rtsp://x/1'); socket.destroy(); as.close(); timing.close(); } };
}

function startServer(extra = []) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'iphone-mirror-test-'));
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), '--ip', IP, '--data', data, '--no-discovery', '--no-window', ...extra]);
  const server = { child, data, lines: [] };
  server.until = re => new Promise((ok, fail) => {
    const look = () => { const m = server.lines.map(l => re.exec(l)).find(Boolean); if (m) { clearInterval(t); clearTimeout(limit); ok(m); } };
    const t = setInterval(look, 20), limit = setTimeout(() => { clearInterval(t); fail(new Error(`no ${re} in:\n${server.lines.join('\n')}`)); }, 10000);
  });
  for (const s of [child.stdout, child.stderr]) s.on('data', d => server.lines.push(...String(d).split(/\r?\n/).filter(Boolean)));
  return server;
}

async function main(hevc) {
  // discovery parser survives junk and understands compressed names
  assert.deepEqual(questions(Buffer.from('000000000001000000000000085f616972706c6179045f746370056c6f63616c00000c8001', 'hex')), [{ name: '_airplay\0_tcp\0local', type: 12, unicast: true }]);
  assert.deepEqual(questions(Buffer.from('000000000001000000000000c00c000c0001', 'hex')), []);

  const video = testVideo(4, '590x1280', hevc), server = startServer(hevc ? ['--size', '2560x1440'] : []);
  const port = Number((await server.until(/^Ready on [\d.]+:(\d+)/))[1]), url = (await server.until(/^Player (\S+)/))[1];
  assert.equal((await fetch(new URL('/', url))).status, 404, 'player needs its secret address');
  let bytes = Buffer.alloc(0), closed;
  const run = await phone(port, { video, onStep: step => { if (step === 'streaming') closed = (async () => { for await (const c of (await fetch(url + 'stream')).body) bytes = Buffer.concat([bytes, c]); })(); } });
  await new Promise(r => setTimeout(r, 400));
  await run.stop(); await closed;

  const got = { 1: [], 2: [], 3: [], 4: [], 5: [] };
  for (let at = 0; at < bytes.length;) { const n = bytes.readUInt32LE(at); got[bytes[at + 4]].push({ ts: bytes.readDoubleLE(at + 5), data: bytes.subarray(at + 13, at + 4 + n) }); at += 4 + n; }
  const S = Buffer.of(0, 0, 0, 1), frames = [...got[2], ...got[1]];
  assert.equal(got[2].length, 1); assert.equal(frames.length, video.frames.length, 'every video frame arrives');
  frames.forEach((f, i) => assert(f.data.equals(i ? Buffer.concat([S, video.frames[i]]) : Buffer.concat([...[...video.params, video.frames[0]].flatMap(n => [S, n])])), `video frame ${i} is intact`));
  assert.match(JSON.parse(got[3][0].data).codec, hevc ? /^hev1\.1\.6\.L153\.90$/ : /^avc1\.[0-9a-f]{6}$/);
  assert(Math.abs(got[5][0].ts - 0.501) < 0.01, 'volume');
  const pcm = Buffer.concat(got[4].map(m => m.data)), samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length)), frames480 = pcm.length / 1920;
  const peak = samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert(peak > 5000, `sound is audible (peak ${peak})`); assert(frames480 > run.sentA - 12, `sound is complete (${frames480} of ${run.sentA})`);
  assert(got[4].every((m, i, all) => m.ts > 4990 && m.ts < 5100 && (!i || m.ts > all[i - 1].ts)), 'sound timestamps');
  await server.until(/^Open connections: 0/);
  server.child.stdin.end();
  assert.equal(await new Promise(r => server.child.on('exit', r)), 0, 'stops cleanly');
  assert(!server.lines.some(l => /ERROR/.test(l)), server.lines.join('\n'));
  fs.rmSync(server.data, { recursive: true });
  console.log(`OK ${hevc ? 'H.265' : 'H.264'}: ${frames.length} video frames intact, ${frames480} of ${run.sentA} sound frames decoded, peak ${peak}`);
}

module.exports = { videoConfig, phone, startServer, testVideo };
if (require.main === module) Promise.all([main(false), main(true)]).catch(e => { console.error(e); process.exit(1); });

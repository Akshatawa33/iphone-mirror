// AirPlay screen mirroring receiver for one iPhone on its USB network link. GPL-3.0 (protocol ported from UxPlay).
// Usage: node server.js --ip 172.20.10.2 [--size 1920x1080] [--fps 60] [--mute] [--fast] [--fullscreen] [--data dir]
'use strict';
const crypto = require('crypto'), dgram = require('dgram'), fs = require('fs'), http = require('http'), net = require('net'), path = require('path');
const { spawn } = require('child_process');
const { parseArgs } = require('util');
const plist = require('./bplist'), fairplay = require('./playfair'), { Audio } = require('./audio'), { advertise } = require('./mdns');

const { values: opt } = parseArgs({ options: {
  ip: { type: 'string' }, size: { type: 'string', default: '1920x1080' }, fps: { type: 'string', default: '60' }, data: { type: 'string', default: path.join(__dirname, '..', 'data') },
  mute: { type: 'boolean' }, fast: { type: 'boolean' }, fullscreen: { type: 'boolean' }, 'no-window': { type: 'boolean' }, 'no-discovery': { type: 'boolean' } } });
if (!net.isIPv4(opt.ip || '')) { console.error('--ip must be the IPv4 address of the iPhone USB link'); process.exit(2); }
const BROWSER = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
  .flatMap(exe => [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].map(d => path.join(d || '', exe))).find(fs.existsSync);
// Above 1080p the iPhone sends only H.265, which Edge cannot play.
const HEVC = Number(opt.size.split('x')[1]) > 1080 && /chrome/i.test(BROWSER || '');
const [WIDTH, HEIGHT] = HEVC ? opt.size.split('x').map(Number) : [1920, 1080], FPS = Number(opt.fps);
const NAME = 'iPhone Mirror', MODEL = 'AppleTV3,2', VERSION = '220.68', FEATURES = 0x5A7FFEE6, FEATURES_HIGH = HEVC ? 0x400 : 0; // bit 42: accepts H.265
const log = text => console.log(text);
if (opt.size.endsWith('x1440') && !HEVC) log('Sharp quality needs Google Chrome; using 1080p');

// ---- identity, kept between runs so the iPhone recognises this receiver
fs.mkdirSync(opt.data, { recursive: true });
const idFile = path.join(opt.data, 'airplay-identity.json');
let identity;
try { identity = JSON.parse(fs.readFileSync(idFile, 'utf8')); } catch {
  const mac = crypto.randomBytes(6); mac[0] = mac[0] & 0xfc | 2;
  identity = { mac: mac.toString('hex').toUpperCase(), key: crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) };
  fs.writeFileSync(idFile, JSON.stringify(identity));
}
const signKey = crypto.createPrivateKey({ key: identity.key, format: 'jwk' }), publicKey = Buffer.from(identity.key.x, 'base64url');
const deviceId = identity.mac.match(/../g).join(':');
const PI = '2e388006-13ba-4041-9a67-25dd4a43d536', features = `0x${FEATURES.toString(16).toUpperCase()},0x${FEATURES_HIGH.toString(16).toUpperCase()}`, pk = publicKey.toString('hex');
const airplayTxt = { deviceid: deviceId, features, pw: 'false', flags: '0x4', model: MODEL, pk, pi: PI, srcvers: VERSION, vv: '2' };
const raopTxt = { ch: '2', cn: '0,1,2,3', da: 'true', et: '0,3,5', vv: '2', ft: features, am: MODEL, md: '0,1,2', rhd: '5.6.0.0', pw: 'false', sr: '44100', ss: '16', sv: 'false', tp: 'UDP', txtvers: '1', sf: '0x4', vs: VERSION, vn: '65537', pk };
const txtBytes = t => Buffer.concat(Object.entries(t).map(([k, v]) => { const b = Buffer.from(`${k}=${v}`); return Buffer.concat([Buffer.of(b.length), b]); }));

const sha512 = (...parts) => { const h = crypto.createHash('sha512'); parts.forEach(p => h.update(p)); return h.digest(); };
const rawKey = (crv, x) => crypto.createPublicKey({ key: { kty: 'OKP', crv, x: x.toString('base64url') }, format: 'jwk' });

function info(req) {
  if (/binary-plist/.test(req.headers['content-type'] || '')) {
    const wanted = plist.parse(req.body).qualifier?.[0];
    return wanted === 'txtAirPlay' ? { txtAirPlay: txtBytes(airplayTxt) } : wanted === 'txtRAOP' ? { txtRAOP: txtBytes(raopTxt) } : {};
  }
  const formats = type => ({ type, audioInputFormats: 0x3fffffc, audioOutputFormats: 0x3fffffc });
  const latency = type => ({ type, audioType: 'default', inputLatencyMicros: 0, outputLatencyMicros: false });
  return {
    deviceID: deviceId, macAddress: deviceId, pk: publicKey, features: FEATURES + FEATURES_HIGH * 2 ** 32, name: NAME, pi: PI, vv: 2, statusFlags: 68, keepAliveLowPower: true,
    sourceVersion: VERSION, keepAliveSendStatsAsBody: true, model: MODEL, initialVolume: new plist.Real(0),
    audioLatencies: [latency(100), latency(101)], audioFormats: [formats(100), formats(101)],
    displays: [{ uuid: 'e0ff8a27-6738-3d56-8a16-cc53aacee925', widthPhysical: 0, heightPhysical: 0, width: WIDTH, height: HEIGHT, widthPixels: WIDTH, heightPixels: HEIGHT,
      rotation: false, refreshRate: new plist.Real(1 / 60), maxFPS: FPS, overscanned: false, features: 14 }],
  };
}

// ---- player window: Chrome (or Edge, which cannot play H.265) shows one local page and reads a single stream of messages
const token = crypto.randomBytes(16).toString('hex');
let session = null;

const web = http.createServer((req, res) => {
  if (req.url === `/${token}/`) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(__dirname, 'player.html')).pipe(res);
  }
  if (req.url === `/${token}/stream` && session && !session.viewer) return session.attach(res);
  if (req.url === `/${token}/log` && req.method === 'POST') {
    let text = '';
    req.on('data', d => { if (text.length < 2000) text += d; }).on('end', () => { log(`player: ${text.slice(0, 2000)}`); res.end(); });
    return;
  }
  res.writeHead(404).end();
});

const VIDEO = 1, KEY = 2, CONFIG = 3, PCM = 4, VOLUME = 5;
const EPOCH_1900 = 2208988800;
const START = Buffer.of(0, 0, 0, 1);

// Codec string and parameter sets from the H.265 sample description (an 'hvc1' entry; its 'hvcC' box may follow others).
function hevcConfig(p) {
  const box = p.indexOf('hvcC', 0, 'latin1'), c = p.subarray(box + 4);
  if (box < 0 || c.length < 23) return null;
  let flags = 0;
  for (let i = 0; i < 32; i++) flags = (flags << 1 | c.readUInt32BE(2) >>> i & 1) >>> 0;
  const limits = [...c.subarray(6, 12)];
  while (limits.length && !limits.at(-1)) limits.pop();
  const codec = ['hev1', c[1] & 31, flags.toString(16), (c[1] & 32 ? 'H' : 'L') + c[12], ...limits.map(b => b.toString(16))].join('.');
  // Keep every complete parameter set; without any, the key frames must carry their own.
  const params = [];
  for (let arrays = c[22], at = 23; arrays > 0 && at + 3 <= c.length; arrays--) {
    let n = c.readUInt16BE(at + 1);
    for (at += 3; n > 0 && at + 2 <= c.length; n--) {
      const end = at + 2 + c.readUInt16BE(at);
      if (end > c.length) break;
      if (end > at + 2) params.push(START, c.subarray(at + 2, end));
      at = end;
    }
  }
  return { codec, params: Buffer.concat(params) };
}

function h264Config(p) {
  if (p.length < 11) return null;
  const spsEnd = 8 + p.readUInt16BE(6);
  if (spsEnd + 3 > p.length || spsEnd < 12) return null;
  const ppsEnd = spsEnd + 3 + p.readUInt16BE(spsEnd + 1);
  if (ppsEnd > p.length) return null;
  const sps = p.subarray(8, spsEnd);
  return { codec: 'avc1.' + sps.toString('hex', 1, 4), params: Buffer.concat([START, sps, START, p.subarray(spsEnd + 3, ppsEnd)]) };
}

class Session {
  constructor(remote, timingPort, key, iv) {
    Object.assign(this, { remote, key, iv, queue: [], last: {}, servers: [] });
    this.timer = setInterval(() => this.askTime(), 3000);
    this.timing = this.udp(p => { if (p.length >= 32) { this.clientRef = Buffer.from(p.subarray(24, 32)); this.received = this.now(); this.lastSeen = Date.now(); } });
    this.timingPort = timingPort;
    this.lastSeen = Date.now();
  }

  udp(onMessage) {
    const s = dgram.createSocket('udp4');
    s.on('message', (p, from) => { if (from.address === this.remote) onMessage(p); });
    s.on('error', e => log(`network: ${e.message}`));
    this.servers.push(s);
    return s;
  }
  bind(s) { return new Promise((ok, fail) => { s.once('error', fail); s.bind(0, opt.ip, () => ok(s.address().port)); }); }

  now() {
    const b = Buffer.alloc(8), t = Date.now() / 1000 + EPOCH_1900;
    b.writeUInt32BE(Math.floor(t) >>> 0, 0); b.writeUInt32BE(Math.floor(t % 1 * 2 ** 32) >>> 0, 4);
    return b;
  }
  // The iPhone expects its receiver to keep asking for the time.
  askTime() {
    if (Date.now() - this.lastSeen > 20000) return this.end('the iPhone stopped responding');
    const p = Buffer.alloc(32); p.set([0x80, 0xd2, 0, 7]);
    if (this.clientRef) { this.clientRef.copy(p, 8); this.received.copy(p, 16); }
    this.now().copy(p, 24);
    if (this.timingPort) this.timing.send(p, this.timingPort, this.remote, () => {});
  }

  async startVideo(connectionId) {
    this.videoServer?.close(); this.videoSocket?.destroy();
    const id = BigInt.asUintN(64, BigInt(connectionId));
    const cipher = crypto.createDecipheriv('aes-128-ctr', sha512(`AirPlayStreamKey${id}`, this.key).subarray(0, 16), sha512(`AirPlayStreamIV${id}`, this.key).subarray(0, 16));
    const server = this.videoServer = net.createServer(socket => {
      if (socket.remoteAddress !== this.remote || this.videoSocket) return socket.destroy();
      this.videoSocket = socket;
      socket.setNoDelay(true);
      socket.on('error', () => {});
      socket.on('close', () => { if (this.videoSocket === socket) this.videoSocket = null; });
      let chunks = [], have = 0, need = 128, header = null;
      socket.on('data', d => {
        chunks.push(d); have += d.length;
        while (have >= need) {
          const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks), part = all.subarray(0, need);
          chunks = [all.subarray(need)]; have -= need;
          if (!header) {
            const size = part.readUInt32LE(0);
            if (size > 32e6) return this.end('invalid video data');
            header = Buffer.from(part); need = size;
          } else { this.video(header, part, cipher); header = null; need = 128; }
        }
      });
    });
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, opt.ip, ok); });
    log('Open connections: 1');
    openWindow();
    return server.address().port;
  }

  video(header, payload, cipher) {
    const ts = header.readUInt32LE(12) + header.readUInt32LE(8) / 2 ** 32;
    if (header[4] === 1) {
      const hevc = payload.toString('latin1', 4, 8) === 'hvc1', config = hevc ? hevcConfig(payload) : h264Config(payload);
      if (!config?.params.length) log(`video description (${payload.length} bytes): ${payload.toString('hex', 0, 600)}`);
      if (!config) return log('ERROR unreadable video format from the iPhone');
      log(`Video format ${config.codec}`);
      this.hevc = hevc;
      this.params = config.params;
      this.send(CONFIG, 0, Buffer.from(JSON.stringify({ codec: config.codec, fast: !!opt.fast || !!opt.mute })));
    } else if (header[4] === 0 && payload.length) {
      const data = cipher.update(payload);
      let key = false;
      for (let at = 0; at < data.length;) {
        const n = at + 4 <= data.length ? data.readUInt32BE(at) : -1;
        if (n <= 0 || at + 4 + n > data.length || data[at + 4] & 0x80) {
          if (!this.warned) log('ERROR video could not be decrypted');
          this.warned = true;
          return;
        }
        const type = this.hevc ? data[at + 4] >> 1 & 63 : data[at + 4] & 31;
        key ||= this.hevc ? type >= 16 && type <= 21 : type === 5;
        START.copy(data, at);
        at += 4 + n;
      }
      if (!this.frames) log('First video frame received');
      this.frames = (this.frames || 0) + 1;
      this.send(key ? KEY : VIDEO, ts, this.params && key ? Buffer.concat([this.params, data]) : data);
    }
  }

  async startAudio(stream) {
    this.stopAudio();
    if (stream.ct !== 8) log(`ERROR unsupported audio format ${stream.ct}; use Screen Mirroring, not audio-only AirPlay`);
    const audio = this.audio = !opt.mute && stream.ct === 8 ? new Audio({ key: this.key, iv: this.iv, log, onPcm: (pcm, ts) => {
      if (!this.heard) log('First audio received');
      this.heard = true;
      this.send(PCM, ts > EPOCH_1900 ? ts - EPOCH_1900 : ts, pcm);
    } }) : null;
    const data = this.udp(p => audio?.packet(p)), control = this.udp(p => audio?.control(p));
    this.audioSockets = [data, control];
    return { type: 96, dataPort: await this.bind(data), controlPort: await this.bind(control) };
  }
  stopAudio() {
    this.audio?.stop(); this.audio = null;
    for (const s of this.audioSockets || []) { this.servers.splice(this.servers.indexOf(s), 1); s.close(); }
    this.audioSockets = [];
  }

  // The iPhone may send only one key frame, so everything is kept until the window is ready.
  send(type, ts, payload) {
    const h = Buffer.alloc(13); h.writeUInt32LE(payload.length + 9, 0); h[4] = type; h.writeDoubleLE(ts, 5);
    const message = Buffer.concat([h, payload]);
    this.last[type] = message;
    if (!this.viewer) {
      if (type === PCM) return;
      if (type === KEY) this.queue = [this.last[CONFIG], this.last[VOLUME]].filter(Boolean);
      this.queue.push(message);
      if (this.queue.length > 3600) this.end('the player window did not open');
    } else if (this.viewer.writableLength > 64e6) this.end('the player window is not responding');
    else this.viewer.write(message);
  }
  attach(res) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.socket.setNoDelay(true);
    this.viewer = res;
    this.queue.forEach(m => res.write(m)); this.queue = [];
    res.on('close', () => this.end('the player window was closed'));
  }

  end(reason) {
    if (this.ended) return;
    this.ended = true;
    if (session === this) session = null;
    clearInterval(this.timer);
    this.stopAudio();
    this.viewer?.end();
    this.videoSocket?.destroy(); this.videoServer?.close();
    this.servers.forEach(s => s.close());
    this.rtsp?.end();
    log(`Session ended: ${reason}`);
    log('Open connections: 0');
  }
}

function openWindow() {
  if (session?.viewer || opt['no-window']) return;
  if (!BROWSER) return log('ERROR neither Google Chrome nor Microsoft Edge was found');
  const args = [`--app=http://127.0.0.1:${web.address().port}/${token}/`, `--user-data-dir=${path.join(opt.data, `player-${path.basename(BROWSER, '.exe')}`)}`, '--no-first-run', '--no-default-browser-check',
    '--disable-sync', '--disable-background-mode', '--autoplay-policy=no-user-gesture-required', '--window-size=470,960'];
  if (opt.fullscreen) args.push('--start-fullscreen');
  spawn(BROWSER, args, { stdio: 'ignore' }).on('error', e => log(`ERROR could not open the player window: ${e.message}`));
}

// ---- RTSP control connection
class Connection {
  constructor(socket) { this.socket = socket; this.remote = socket.remoteAddress; }

  verify(body) {
    if (body[0] === 1 && body.length === 68) {
      const theirs = body.subarray(4, 36);
      const pair = crypto.generateKeyPairSync('x25519'), ours = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url');
      this.secret = crypto.diffieHellman({ privateKey: pair.privateKey, publicKey: rawKey('X25519', theirs) });
      this.pairing = { theirs: Buffer.from(theirs), ours, signer: rawKey('Ed25519', body.subarray(36, 68)) };
      const c = this.pairing.cipher = crypto.createCipheriv('aes-128-ctr', sha512('Pair-Verify-AES-Key', this.secret).subarray(0, 16), sha512('Pair-Verify-AES-IV', this.secret).subarray(0, 16));
      return Buffer.concat([ours, c.update(crypto.sign(null, Buffer.concat([ours, theirs]), signKey))]);
    }
    if (body[0] === 0 && body.length === 68 && this.pairing) {
      const { theirs, ours, signer, cipher } = this.pairing;
      this.verified = crypto.verify(null, Buffer.concat([theirs, ours]), signer, cipher.update(body.subarray(4)));
      if (this.verified) return Buffer.alloc(0);
    }
    throw new Error('pairing check failed');
  }

  async setup(body) {
    const req = plist.parse(body), res = {};
    if (req.ekey && req.eiv) {
      if (!this.handshake || req.ekey.length !== 72 || req.eiv.length !== 16) throw new Error('missing encryption keys');
      if (req.timingProtocol && req.timingProtocol !== 'NTP') log(`Unexpected timing protocol ${req.timingProtocol}`);
      let key = fairplay.decryptKey(this.handshake, req.ekey);
      if (this.verified) key = sha512(key, this.secret).subarray(0, 16);
      session?.end('replaced by a new connection');
      const s = session = this.session = new Session(this.remote, req.timingPort || 0, key, Buffer.from(req.eiv));
      s.rtsp = this.socket;
      res.eventPort = 0;
      res.timingPort = await s.bind(s.timing);
      s.askTime();
      log(`iPhone connected (${req.model || 'unknown model'})`);
    }
    if (Array.isArray(req.streams)) {
      if (!this.session || this.session.ended) throw new Error('no session');
      res.streams = [];
      for (const s of req.streams) {
        if (s.type === 110) res.streams.push({ type: 110, dataPort: await this.session.startVideo(s.streamConnectionID ?? 0) });
        else if (s.type === 96) res.streams.push(await this.session.startAudio(s));
        else throw new Error(`unknown stream type ${s.type}`);
      }
    }
    return res;
  }

  // Returns { body, type, headers } or a plain object to send as a binary plist.
  async handle(req) {
    const url = req.url.split('?')[0], raw = body => ({ body, type: 'application/octet-stream' }), none = { body: Buffer.alloc(0) };
    if (this.session) this.session.lastSeen = Date.now();
    switch (req.method + (req.method === 'POST' || req.method === 'GET' ? ' ' + url : '')) {
      case 'GET /info': return info(req);
      case 'POST /pair-setup': if (req.body.length !== 32) throw new Error('bad pair-setup'); return raw(publicKey);
      case 'POST /pair-verify': return raw(this.verify(req.body));
      case 'POST /fp-setup': {
        const reply = fairplay.setupReply(req.body);
        if (!reply) throw new Error(`unsupported FairPlay version ${req.body[4]}`);
        if (req.body.length === 164) this.handshake = Buffer.from(req.body);
        return raw(reply);
      }
      case 'POST /feedback': case 'POST /audioMode': return none;
      case 'OPTIONS': return { ...none, headers: { Public: 'SETUP, RECORD, FLUSH, TEARDOWN, OPTIONS, GET_PARAMETER, SET_PARAMETER' } };
      case 'SETUP': return this.setup(req.body);
      case 'RECORD': return { ...none, headers: { 'Audio-Latency': '11025', 'Audio-Jack-Status': 'connected; type=analog' } };
      case 'GET_PARAMETER': return /^volume/m.test(req.body.toString('latin1')) ? { body: Buffer.from('volume: 0.000000\r\n'), type: 'text/parameters' } : none;
      case 'SET_PARAMETER': {
        const db = parseFloat(/^volume: (\S+)/.exec(req.body.toString('latin1', 0, 64))?.[1]);
        if (!Number.isNaN(db) && this.session && !this.session.ended) this.session.send(VOLUME, db <= -30 ? 0 : Math.min(1, 10 ** (db / 20)), Buffer.alloc(0));
        return none;
      }
      case 'FLUSH': this.session?.audio?.flush(); return none;
      case 'TEARDOWN': {
        const types = req.body.length ? (plist.parse(req.body).streams || []).map(s => s.type) : [];
        if (types.includes(96)) this.session?.stopAudio();
        if (!types.length || types.includes(110)) setImmediate(() => this.session?.end('mirroring was stopped on the iPhone'));
        return { ...none, headers: { Connection: 'close' } };
      }
      default: return { ...none, status: '501 Not Implemented' };
    }
  }

  async respond(req) {
    let out;
    try { out = await this.handle(req); } catch (e) {
      log(`ERROR ${req.method} ${req.url}: ${e.message}`);
      out = { body: Buffer.alloc(0), status: '400 Bad Request' };
    }
    if (!Buffer.isBuffer(out.body)) out = { body: plist.write(out), type: 'application/x-apple-binary-plist' };
    const headers = { 'Audio-Jack-Status': 'connected; type=digital', ...out.headers, Server: `AirTunes/${VERSION}` };
    if (/^\d+$/.test(req.headers.cseq || '')) headers.CSeq = req.headers.cseq;
    if (out.type) headers['Content-Type'] = out.type;
    headers['Content-Length'] = out.body.length;
    const head = `${req.protocol} ${out.status || '200 OK'}\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n';
    if (this.socket.writable) this.socket.write(Buffer.concat([Buffer.from(head), out.body]));
  }
}

const rtsp = net.createServer(socket => {
  const c = new Connection(socket);
  let buf = Buffer.alloc(0), busy = Promise.resolve();
  socket.setNoDelay(true);
  socket.on('error', () => {});
  socket.on('close', () => c.session?.end('the iPhone disconnected'));
  socket.on('data', d => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 32768) socket.destroy(); return; }
      const [first, ...lines] = buf.toString('latin1', 0, end).split('\r\n');
      const [method, url, protocol] = first.split(' ');
      const headers = Object.fromEntries(lines.map(l => { const i = l.indexOf(':'); return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()]; }));
      const size = Number(headers['content-length'] || 0);
      if (!/^(RTSP|HTTP)\/1\.[01]$/.test(protocol || '') || !(size >= 0 && size <= 4e6)) return socket.destroy();
      if (buf.length < end + 4 + size) return;
      const req = { method, url, protocol, headers, body: Buffer.from(buf.subarray(end + 4, end + 4 + size)) };
      buf = buf.subarray(end + 4 + size);
      busy = busy.then(() => c.respond(req));
    }
  });
});

const fatal = what => e => { log(`ERROR ${what}: ${e.message}`); process.exit(1); };
rtsp.on('error', fatal('AirPlay port')); web.on('error', fatal('player port'));
let discovery;
web.listen(0, '127.0.0.1', () => rtsp.listen(0, opt.ip, () => {
  const port = rtsp.address().port;
  if (!opt['no-discovery']) discovery = advertise({ ip: opt.ip, host: `iPhoneMirror-${identity.mac.slice(-6)}`, log, services: [
    { type: '_airplay', name: NAME, port, txt: airplayTxt }, { type: '_raop', name: `${identity.mac}@${NAME}`, port, txt: raopTxt }] });
  log(`Ready on ${opt.ip}:${port}`);
  if (opt['no-window']) log(`Player http://127.0.0.1:${web.address().port}/${token}/`);
}));

// The app closes our input to stop us; that also covers the app itself crashing.
function quit() {
  session?.end('the app was stopped');
  if (discovery) discovery.goodbye(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
}
process.stdin.on('end', quit).on('error', quit).resume();
process.on('SIGINT', quit);

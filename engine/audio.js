// Receives the iPhone's encrypted AAC-ELD audio and turns it into PCM with FFmpeg.
'use strict';
const crypto = require('crypto');
const { spawn } = require('child_process');

// FFmpeg cannot read bare AAC-ELD, and its LATM reader rejects this variant, so frames travel as FLV audio tags.
const FLV_HEADER = Buffer.from('464c5601040000000900000000', 'hex');
const ELD_CONFIG = Buffer.from('f8e85000', 'hex'); // AAC-ELD, 44.1 kHz stereo, 480 samples per frame
function flvTag(kind, body, ms) {
  const b = Buffer.alloc(body.length + 17);
  b[0] = 8; b.writeUIntBE(body.length + 2, 1, 3); b.writeUIntBE(ms & 0xffffff, 4, 3); b[7] = ms >>> 24;
  b[11] = 0xaf; b[12] = kind; body.copy(b, 13);
  b.writeUInt32BE(body.length + 13, body.length + 13);
  return b;
}

const FRAME_BYTES = 480 * 4;

class Audio {
  constructor({ key, iv, onPcm, log }) {
    Object.assign(this, { key, iv, log });
    this.pending = new Map();
    this.times = [];
    let rest = Buffer.alloc(0);
    this.ffmpeg = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32',
      '-analyzeduration', '0', '-f', 'flv', '-i', 'pipe:0', '-f', 's16le', '-ac', '2', '-ar', '44100', '-flush_packets', '1', 'pipe:1'], { windowsHide: true });
    this.ffmpeg.on('error', e => log(`ERROR audio: could not start FFmpeg (${e.message})`));
    this.ffmpeg.stdin.on('error', () => {});
    this.ffmpeg.stdin.write(Buffer.concat([FLV_HEADER, flvTag(0, ELD_CONFIG, 0)]));
    this.count = 0;
    this.ffmpeg.stderr.on('data', d => log(`audio: ${String(d).trim()}`));
    this.ffmpeg.stdout.on('data', d => {
      rest = Buffer.concat([rest, d]);
      const frames = Math.floor(rest.length / FRAME_BYTES);
      if (!frames) return;
      const ts = this.times.splice(0, frames)[0];
      onPcm(rest.subarray(0, frames * FRAME_BYTES), ts ?? NaN);
      rest = rest.subarray(frames * FRAME_BYTES);
    });
  }

  // Sync packets tie the audio sample counter to the iPhone's clock.
  control(p) {
    if (p.length >= 20 && (p[1] & 0x7f) === 0x54) this.sync = { rtp: p.readUInt32BE(4), at: p.readUInt32BE(8) + p.readUInt32BE(12) / 2 ** 32 };
  }

  // Every packet arrives up to three times; play each once, in order.
  // shortcut: lost packets are skipped, not re-requested; add resend requests if this is ever used over Wi-Fi.
  packet(p) {
    if (p.length <= 16) return;
    const seq = p.readUInt16BE(2);
    this.next ??= seq;
    if (((seq - this.next) & 0xffff) > 0x7fff) return;
    if (!this.pending.has(seq)) this.pending.set(seq, Buffer.from(p));
    while (this.pending.size) {
      const now = this.pending.get(this.next);
      if (!now && this.pending.size < 8) return;
      this.pending.delete(this.next);
      this.next = (this.next + 1) & 0xffff;
      if (now) this.decode(now);
    }
  }

  decode(p) {
    const body = p.subarray(12), whole = body.length & ~15;
    const d = crypto.createDecipheriv('aes-128-cbc', this.key, this.iv).setAutoPadding(false);
    const frame = Buffer.concat([d.update(body.subarray(0, whole)), body.subarray(whole)]);
    this.times.push(this.sync ? this.sync.at + ((p.readUInt32BE(4) - this.sync.rtp) | 0) / 44100 : NaN);
    this.ffmpeg.stdin.write(flvTag(1, frame, Math.round(this.count++ * 480 / 44.1)));
  }

  flush() { this.next = undefined; this.pending.clear(); }
  stop() { this.ffmpeg.stdin.end(); this.ffmpeg.kill(); }
}

module.exports = { Audio };

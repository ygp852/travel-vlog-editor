import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SfxCue } from '../../shared/schema.js';
import { getFfmpegBin } from './media.js';

const execFileAsync = promisify(execFile);

function buildPcmWav(samples: Float32Array, sampleRate: number): Buffer {
  const dataBytes = samples.length * 4; // stereo 16-bit
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-0.95, Math.min(0.95, samples[i]!));
    const s16 = Math.round(v * 32767);
    buf.writeInt16LE(s16, 44 + i * 4);
    buf.writeInt16LE(s16, 44 + i * 4 + 2);
  }
  return buf;
}

/**
 * Synthesizes subtle, film-grade SFX (soft air whoosh / documentary glass chime / crisp shutter)
 * locally with zero external dependencies and caches them under <DATA_DIR>/sfx/.
 */
export async function ensureSfxFile(dataDir: string, cue: Exclude<SfxCue, 'none'>): Promise<string> {
  const sfxDir = path.join(dataDir, 'sfx');
  fs.mkdirSync(sfxDir, { recursive: true });
  const targetPath = path.join(sfxDir, `sfx_${cue}_v1.mp3`);
  if (fs.existsSync(targetPath) && fs.statSync(targetPath).size > 500) {
    return targetPath;
  }

  const sr = 44100;
  let durSec = 0.55;
  if (cue === 'chime') durSec = 0.75;
  else if (cue === 'shutter') durSec = 0.22;

  const n = Math.floor(sr * durSec);
  const samples = new Float32Array(n);
  let seed = 424242;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 1073741823.5) - 1;
  };

  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (cue === 'whoosh') {
      // Smooth air sweep: bell envelope + sweeping low-pass filter on noise
      const env = Math.sin(Math.PI * (t / durSec)) ** 1.6;
      const alpha = 0.04 + 0.22 * Math.sin(Math.PI * (t / durSec));
      lp = lp + alpha * (rand() - lp);
      samples[i] = lp * env * 0.55;
    } else if (cue === 'chime') {
      // Delicate warm glass documentary ping (A5 + E6 + subtle shimmer)
      const env = Math.exp(-t * 5.2) * (1 - Math.exp(-t * 240));
      const v =
        Math.sin(2 * Math.PI * 880 * t) * 0.55 +
        Math.sin(2 * Math.PI * 1318.5 * t) * 0.30 +
        Math.sin(2 * Math.PI * 1760 * t) * 0.12;
      samples[i] = v * env * 0.42;
    } else {
      // Crisp mechanical camera shutter double-click
      const c1 = Math.exp(-t * 95) * (rand() * 0.7 + Math.sin(2 * Math.PI * 1800 * t) * 0.3);
      const t2 = Math.max(0, t - 0.065);
      const c2 = t > 0.065 ? Math.exp(-t2 * 110) * (rand() * 0.6 + Math.sin(2 * Math.PI * 2200 * t2) * 0.4) * 0.75 : 0;
      samples[i] = (c1 + c2) * 0.6;
    }
  }

  const tmpWav = path.join(sfxDir, `sfx_${cue}.tmp.wav`);
  fs.writeFileSync(tmpWav, buildPcmWav(samples, sr));
  try {
    await execFileAsync(
      getFfmpegBin(),
      ['-y', '-i', tmpWav, '-c:a', 'libmp3lame', '-b:a', '128k', targetPath],
      { timeout: 15000 },
    );
  } finally {
    try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav); } catch { /* ignore */ }
  }
  return targetPath;
}

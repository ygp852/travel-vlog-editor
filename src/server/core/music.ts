import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MusicTrack } from '../../shared/schema.js';
import { getFfmpegBin } from './media.js';

const execFileAsync = promisify(execFile);

export const BUILTIN_TRACKS: MusicTrack[] = [
  { id: 'warm-plateau', title: '高原午后', mood: '温暖', bpm: 92, filename: 'warm-plateau-v3.mp3' },
  { id: 'easy-alley', title: '巷口漫步', mood: '轻松', bpm: 108, filename: 'easy-alley-v3.mp3' },
  { id: 'heal-sunset', title: '日落海风', mood: '治愈', bpm: 80, filename: 'heal-sunset-v3.mp3' },
  { id: 'upbeat-road', title: '出发在路上', mood: '燃动', bpm: 122, filename: 'upbeat-road-v3.mp3' },
  { id: 'warm-coffee', title: '街角咖啡香', mood: '温暖', bpm: 94, filename: 'warm-coffee-v3.mp3' },
  { id: 'easy-breeze', title: '微风骑行', mood: '轻松', bpm: 112, filename: 'easy-breeze-v3.mp3' },
  { id: 'heal-mountain', title: '雪山云开', mood: '治愈', bpm: 78, filename: 'heal-mountain-v3.mp3' },
  { id: 'upbeat-night', title: '夜市烟火', mood: '燃动', bpm: 120, filename: 'upbeat-night-v3.mp3' },
];

const LEGACY_BUILTIN_FILES = new Set([
  ...BUILTIN_TRACKS.map((t) => `${t.id}.mp3`),
  ...BUILTIN_TRACKS.map((t) => `${t.id}-v2.mp3`),
]);

interface TrackRecipe {
  /** 4-bar chord progression: each bar is [bassHz, chord1Hz, chord2Hz, chord3Hz] */
  bars: Array<[number, number, number, number]>;
  /** 8-step melody note indices into [chord1, chord2, chord3, chord1*2, chord2*2] */
  melodyPattern: number[];
  hasDrum: boolean;
}

const TRACK_RECIPES: Record<string, TrackRecipe> = {
  'warm-plateau': {
    bars: [
      [130.81, 261.63, 329.63, 392.0], // C
      [98.0, 246.94, 293.66, 392.0],   // G
      [110.0, 220.0, 261.63, 329.63],  // Am
      [87.31, 220.0, 261.63, 349.23],  // F
    ],
    melodyPattern: [0, 2, 3, 2, 1, 2, 4, 3],
    hasDrum: true,
  },
  'easy-alley': {
    bars: [
      [146.83, 293.66, 369.99, 440.0], // D
      [110.0, 277.18, 329.63, 440.0],  // A
      [123.47, 246.94, 293.66, 369.99],// Bm
      [98.0, 246.94, 293.66, 392.0],   // G
    ],
    melodyPattern: [0, 1, 2, 3, 2, 1, 3, 2],
    hasDrum: true,
  },
  'heal-sunset': {
    bars: [
      [130.81, 261.63, 329.63, 392.0],
      [110.0, 220.0, 261.63, 329.63],
      [87.31, 220.0, 261.63, 349.23],
      [98.0, 246.94, 293.66, 392.0],
    ],
    melodyPattern: [0, 2, 1, 3, 2, 0, 2, 1],
    hasDrum: false,
  },
  'upbeat-road': {
    bars: [
      [164.81, 329.63, 415.3, 493.88], // E
      [123.47, 293.66, 369.99, 493.88],// B
      [138.59, 277.18, 329.63, 415.3], // C#m
      [110.0, 277.18, 329.63, 440.0],  // A
    ],
    melodyPattern: [0, 2, 3, 4, 3, 2, 3, 1],
    hasDrum: true,
  },
  'warm-coffee': {
    bars: [
      [174.61, 261.63, 349.23, 440.0], // F
      [130.81, 261.63, 329.63, 392.0], // C
      [146.83, 261.63, 349.23, 440.0], // Dm7
      [116.54, 233.08, 293.66, 349.23],// Bb
    ],
    melodyPattern: [1, 2, 3, 2, 0, 2, 3, 1],
    hasDrum: true,
  },
  'easy-breeze': {
    bars: [
      [196.0, 293.66, 392.0, 493.88],  // G
      [146.83, 293.66, 369.99, 440.0], // D
      [164.81, 293.66, 392.0, 493.88], // Em7
      [130.81, 261.63, 329.63, 392.0], // C
    ],
    melodyPattern: [0, 2, 1, 3, 4, 2, 3, 2],
    hasDrum: true,
  },
  'heal-mountain': {
    bars: [
      [110.0, 220.0, 261.63, 329.63],
      [87.31, 220.0, 261.63, 349.23],
      [130.81, 261.63, 329.63, 392.0],
      [98.0, 246.94, 293.66, 392.0],
    ],
    melodyPattern: [0, 1, 2, 1, 3, 2, 1, 0],
    hasDrum: false,
  },
  'upbeat-night': {
    bars: [
      [174.61, 349.23, 440.0, 523.25], // F
      [130.81, 329.63, 392.0, 523.25], // C
      [146.83, 293.66, 349.23, 440.0], // Dm
      [116.54, 293.66, 349.23, 466.16],// Bb
    ],
    melodyPattern: [0, 3, 2, 4, 3, 1, 3, 2],
    hasDrum: true,
  },
};

export function listAllMusicTracks(dataDir: string): MusicTrack[] {
  const tracks = [...BUILTIN_TRACKS];
  const musicDir = path.join(dataDir, 'music');
  if (fs.existsSync(musicDir)) {
    const builtinFiles = new Set(BUILTIN_TRACKS.map((t) => t.filename));
    for (const f of fs.readdirSync(musicDir)) {
      if (f.toLowerCase().endsWith('.mp3') && !builtinFiles.has(f) && !LEGACY_BUILTIN_FILES.has(f)) {
        const base = path.basename(f, path.extname(f));
        tracks.push({
          id: `custom-${base}`,
          title: `${base}（自添加）`,
          mood: '温暖',
          bpm: 100,
          filename: f,
        });
      }
    }
  }
  return tracks;
}

function synthesizeMelodicWav(recipe: TrackRecipe, bpm: number): Buffer {
  const sampleRate = 44100;
  const beatSec = 60 / bpm;
  const barSec = beatSec * 4;
  const totalSec = barSec * recipe.bars.length * 2; // 8 bars (~16-24s loop)
  const totalSamples = Math.floor(totalSec * sampleRate);
  const dataBytes = totalSamples * 4; // 16-bit stereo
  const buf = Buffer.alloc(44 + dataBytes);

  // Standard PCM WAV header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  let noiseSeed = 1234567;
  const nextNoise = (): number => {
    noiseSeed = (noiseSeed * 16807) % 2147483647;
    return (noiseSeed / 1073741823.5) - 1;
  };

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const barIdx = Math.floor(t / barSec) % recipe.bars.length;
    const barTime = t % barSec;
    const beatIdx = Math.floor(barTime / beatSec);
    const beatTime = barTime % beatSec;
    const halfBeatTime = barTime % (beatSec / 2);
    const stepIdx = Math.floor(barTime / (beatSec / 2)) % 8;

    const [bassHz, c1, c2, c3] = recipe.bars[barIdx]!;
    const notePool = [c1, c2, c3, c1 * 2, c2 * 2];
    const melHz = notePool[recipe.melodyPattern[stepIdx] ?? 0]!;

    // 1. Warm plucked kalimba/piano melody (fundamental + 2nd + 3rd harmonics)
    const melEnv = Math.exp(-halfBeatTime * 5.8) * (1 - Math.exp(-halfBeatTime * 180));
    const mel = (
      Math.sin(2 * Math.PI * melHz * t) * 0.65 +
      Math.sin(4 * Math.PI * melHz * t) * 0.25 +
      Math.sin(6 * Math.PI * melHz * t) * 0.10
    ) * melEnv * 0.36;

    // 2. Soft chord pad (subtle stereo spread)
    const padEnv = Math.sin(Math.PI * Math.min(1, barTime / barSec)) * 0.55 + 0.45;
    const padL = (
      Math.sin(2 * Math.PI * c1 * t) +
      Math.sin(2 * Math.PI * c2 * t) * 0.8 +
      Math.sin(2 * Math.PI * c3 * t) * 0.6
    ) * padEnv * 0.085;
    const padR = (
      Math.sin(2 * Math.PI * c1 * t + 0.4) +
      Math.sin(2 * Math.PI * c2 * t + 0.7) * 0.8 +
      Math.sin(2 * Math.PI * c3 * t + 1.1) * 0.6
    ) * padEnv * 0.085;

    // 3. Warm bass note on beats 0 & 2
    const bassTime = barTime % (beatSec * 2);
    const bassEnv = Math.exp(-bassTime * 2.2) * (1 - Math.exp(-bassTime * 120));
    const bass = (
      Math.sin(2 * Math.PI * bassHz * t) * 0.75 +
      Math.sin(4 * Math.PI * bassHz * t) * 0.25
    ) * bassEnv * 0.28;

    // 4. Gentle acoustic drum pulse (kick on 1/3, soft shaker/hat on off-beats)
    let drum = 0;
    if (recipe.hasDrum) {
      if (beatIdx === 0 || beatIdx === 2) {
        const kickFreq = 52 + 88 * Math.exp(-beatTime * 32);
        const kickEnv = Math.exp(-beatTime * 16);
        drum += Math.sin(2 * Math.PI * kickFreq * beatTime) * kickEnv * 0.32;
      }
      if (beatIdx === 1 || beatIdx === 3) {
        const rimEnv = Math.exp(-beatTime * 28);
        drum += (nextNoise() * 0.6 + Math.sin(2 * Math.PI * 340 * beatTime) * 0.4) * rimEnv * 0.14;
      }
      const hatEnv = Math.exp(-halfBeatTime * 42);
      drum += nextNoise() * hatEnv * 0.045;
    }

    // Smooth loop boundary fade (0.15s in/out)
    let fade = 1;
    if (t < 0.15) fade = t / 0.15;
    else if (t > totalSec - 0.2) fade = Math.max(0, (totalSec - t) / 0.2);

    const sampleL = Math.max(-0.95, Math.min(0.95, (mel + padL + bass + drum) * fade));
    const sampleR = Math.max(-0.95, Math.min(0.95, (mel * 0.92 + padR + bass + drum) * fade));
    const off = 44 + i * 4;
    buf.writeInt16LE(Math.round(sampleL * 32767), off);
    buf.writeInt16LE(Math.round(sampleR * 32767), off + 2);
  }
  return buf;
}

/**
 * Ensures the requested built-in royalty-free melodic track exists in <DATA_DIR>/music/.
 */
export async function ensureTrackFile(dataDir: string, trackId: string): Promise<string> {
  const all = listAllMusicTracks(dataDir);
  const track = all.find((t) => t.id === trackId) ?? BUILTIN_TRACKS[0]!;
  const musicDir = path.join(dataDir, 'music');
  fs.mkdirSync(musicDir, { recursive: true });
  const filePath = path.join(musicDir, track.filename);
  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 1000) {
    return filePath;
  }

  const recipe = TRACK_RECIPES[track.id] ?? TRACK_RECIPES['warm-plateau']!;
  const wavBuf = synthesizeMelodicWav(recipe, track.bpm);
  const tmpWav = path.join(musicDir, `${track.id}.tmp.wav`);
  fs.writeFileSync(tmpWav, wavBuf);
  try {
    await execFileAsync(
      getFfmpegBin(),
      [
        '-y',
        '-i', tmpWav,
        '-af', 'loudnorm=I=-15:TP=-1.5:LRA=9',
        '-c:a', 'libmp3lame',
        '-b:a', '128k',
        filePath,
      ],
      { timeout: 30000 },
    );
  } finally {
    try {
      if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav);
    } catch {
      // ignore
    }
  }
  return filePath;
}

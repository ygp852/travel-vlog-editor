import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MusicTrack } from '../../shared/schema.js';
import { getFfmpegBin } from './media.js';

const execFileAsync = promisify(execFile);

export const BUILTIN_TRACKS: MusicTrack[] = [
  { id: 'warm-plateau', title: '高原午后', mood: '温暖', bpm: 88, filename: 'warm-plateau-v2.mp3' },
  { id: 'easy-alley', title: '巷口漫步', mood: '轻松', bpm: 108, filename: 'easy-alley-v2.mp3' },
  { id: 'heal-sunset', title: '日落海风', mood: '治愈', bpm: 78, filename: 'heal-sunset-v2.mp3' },
  { id: 'upbeat-road', title: '出发在路上', mood: '燃动', bpm: 124, filename: 'upbeat-road-v2.mp3' },
  { id: 'warm-coffee', title: '街角咖啡香', mood: '温暖', bpm: 92, filename: 'warm-coffee-v2.mp3' },
  { id: 'easy-breeze', title: '微风骑行', mood: '轻松', bpm: 112, filename: 'easy-breeze-v2.mp3' },
  { id: 'heal-mountain', title: '雪山云开', mood: '治愈', bpm: 74, filename: 'heal-mountain-v2.mp3' },
  { id: 'upbeat-night', title: '夜市烟火', mood: '燃动', bpm: 120, filename: 'upbeat-night-v2.mp3' },
];

const LEGACY_BUILTIN_FILES = new Set(BUILTIN_TRACKS.map((t) => `${t.id}.mp3`));

const TRACK_CHORDS: Record<string, [number, number, number]> = {
  'warm-plateau': [261.63, 329.63, 392.0],
  'easy-alley': [293.66, 369.99, 440.0],
  'heal-sunset': [220.0, 277.18, 329.63],
  'upbeat-road': [329.63, 415.3, 493.88],
  'warm-coffee': [246.94, 311.13, 369.99],
  'easy-breeze': [261.63, 329.63, 440.0],
  'heal-mountain': [196.0, 246.94, 293.66],
  'upbeat-night': [349.23, 440.0, 523.25],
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

/**
 * Ensures the requested built-in royalty-free ambient track exists in <DATA_DIR>/music/.
 * Synthesizes a clean soft ambient chord pad via ffmpeg-static if not yet present on disk.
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
  const [f1, f2, f3] = TRACK_CHORDS[track.id] ?? [261.63, 329.63, 392.0];
  const beatHz = Number((track.bpm / 60).toFixed(2));
  const halfBeatHz = Number((beatHz / 2).toFixed(2));
  // Synthesize a warm, rhythmic royalty-free ambient track (gentle pulse + melody harmonics) at healthy volume
  const expr =
    `0.28*sin(2*PI*${f1}*t)*(0.65+0.35*sin(2*PI*${halfBeatHz}*t))` +
    `+0.20*sin(2*PI*${f2}*t)*(0.55+0.45*sin(2*PI*${beatHz}*t))` +
    `+0.15*sin(2*PI*${f3}*t)*(0.5+0.5*cos(2*PI*${beatHz}*t))` +
    `+0.18*sin(2*PI*${(f1 / 2).toFixed(2)}*t)*pow(0.5+0.5*sin(2*PI*${beatHz}*t),4)`;
  await execFileAsync(
    getFfmpegBin(),
    [
      '-y',
      '-f', 'lavfi',
      '-i', `aevalsrc='${expr}':s=44100:d=16:c=stereo`,
      '-af', 'lowpass=f=2400,volume=0.85,afade=t=in:st=0:d=1.0,afade=t=out:st=15.0:d=1.0',
      '-c:a', 'libmp3lame',
      '-b:a', '128k',
      filePath,
    ],
    { timeout: 30000 },
  );
  return filePath;
}

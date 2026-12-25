import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MusicTrack } from '../../shared/schema.js';
import { getFfmpegBin } from './media.js';

const execFileAsync = promisify(execFile);

export const BUILTIN_TRACKS: MusicTrack[] = [
  { id: 'warm-plateau', title: '高原午后', mood: '温暖', bpm: 88, filename: 'warm-plateau.mp3' },
  { id: 'easy-alley', title: '巷口漫步', mood: '轻松', bpm: 108, filename: 'easy-alley.mp3' },
  { id: 'heal-sunset', title: '日落海风', mood: '治愈', bpm: 78, filename: 'heal-sunset.mp3' },
  { id: 'upbeat-road', title: '出发在路上', mood: '燃动', bpm: 124, filename: 'upbeat-road.mp3' },
  { id: 'warm-coffee', title: '街角咖啡香', mood: '温暖', bpm: 92, filename: 'warm-coffee.mp3' },
  { id: 'easy-breeze', title: '微风骑行', mood: '轻松', bpm: 112, filename: 'easy-breeze.mp3' },
  { id: 'heal-mountain', title: '雪山云开', mood: '治愈', bpm: 74, filename: 'heal-mountain.mp3' },
  { id: 'upbeat-night', title: '夜市烟火', mood: '燃动', bpm: 120, filename: 'upbeat-night.mp3' },
];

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
      if (f.toLowerCase().endsWith('.mp3') && !builtinFiles.has(f)) {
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
  await execFileAsync(
    getFfmpegBin(),
    [
      '-y',
      '-f', 'lavfi',
      '-i', `sine=frequency=${f1}:duration=15`,
      '-f', 'lavfi',
      '-i', `sine=frequency=${f2}:duration=15`,
      '-f', 'lavfi',
      '-i', `sine=frequency=${f3}:duration=15`,
      '-filter_complex', '[0:a][1:a][2:a]amix=inputs=3:duration=longest,volume=0.22,afade=t=in:st=0:d=1.5,afade=t=out:st=13.5:d=1.5',
      '-c:a', 'libmp3lame',
      '-b:a', '128k',
      filePath,
    ],
    { timeout: 30000 },
  );
  return filePath;
}

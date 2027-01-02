import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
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

// ---- Online Royalty-Free Music Search & Safe Download (Openverse/Jamendo + Incompetech CC-BY) ----

export interface FreeMusicSearchItem {
  id: string;
  title: string;
  artist: string;
  durationSec: number;
  source: 'incompetech' | 'openverse';
  licenseLabel: string;
  audioUrl: string;
  tags: string;
}

const ALLOWED_MUSIC_HOSTS = new Set([
  'incompetech.com',
  'www.incompetech.com',
  'prod-1.storage.jamendo.com',
  'mp3d.jamendo.com',
  'mp3l.jamendo.com',
  'cdn.freesound.org',
]);

export function isAllowedMusicUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (ALLOWED_MUSIC_HOSTS.has(host)) return true;
    if (host.endsWith('.storage.jamendo.com')) return true;
    return false;
  } catch {
    return false;
  }
}

const CN_TO_EN_MUSIC_TERMS: Array<[RegExp, string]> = [
  [/非洲|肯尼亚|草原|野生|部落|原始/, 'african drums'],
  [/鼓点|打击乐|节奏强|动感/, 'drums percussion'],
  [/史诗|大片|壮阔|震撼|电影|交响/, 'epic cinematic'],
  [/吉他|民谣|木吉他|清新/, 'acoustic guitar'],
  [/钢琴|治愈|温柔|抒情|安静/, 'piano calm'],
  [/爵士|咖啡|慵懒|复古|蓝调/, 'jazz lounge'],
  [/轻松|欢快|旅拍|开心|阳光|俏皮/, 'happy acoustic'],
  [/海边|日落|微风|自然|森林|雪山/, 'ambient nature'],
  [/电子|赛博|酷|节奏|夜市|街拍/, 'electronic groove'],
  [/中国风|古风|东方|笛子|古筝/, 'oriental flute'],
  [/摇滚|燃|热血|公路|自驾/, 'rock driving'],
  [/悬疑|紧张|侦探/, 'suspense'],
];

export function translateMusicQueryToEnglish(query: string): string {
  const q = query.trim();
  if (!q) return 'acoustic travel';
  // If mostly ASCII/English already, keep up to 3 words
  if (/^[\x20-\x7E]+$/.test(q)) return q.split(/\s+/).slice(0, 3).join(' ');
  for (const [re, en] of CN_TO_EN_MUSIC_TERMS) {
    if (re.test(q)) return en;
  }
  return 'cinematic travel';
}

async function fetchExternalBytes(url: string, timeoutMs: number, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  const hasProxy = Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
  if (!hasProxy) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'travel-vlog-editor/1.0' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.url && !isAllowedMusicUrl(res.url) && !res.url.startsWith('https://api.openverse.org/')) {
        throw new Error('跳转后的地址不在允许的无版权曲库域名内');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('文件体积超过 25MB 上限');
      return buf;
    } catch {
      // Fall through to curl fallback (handles macOS/system proxies & TLS cleanly)
    }
  }
  const { stdout } = await execFileAsync(
    'curl',
    [
      '-fsSL',
      '--proto', '=https',
      '--max-time', String(Math.max(5, Math.ceil(timeoutMs / 1000))),
      '--max-filesize', String(maxBytes),
      '-A', 'travel-vlog-editor/1.0',
      url,
    ],
    { encoding: 'buffer', maxBuffer: maxBytes + 1024 * 1024, timeout: timeoutMs + 3000 },
  );
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

interface IncompetechPiece {
  title?: string;
  filename?: string;
  length?: string;
  instruments?: string;
  description?: string;
  feel?: string;
}

let cachedIncompetech: { fetchedAt: number; items: IncompetechPiece[] } | null = null;

function parseHmsToSec(hms: string | undefined): number {
  if (!hms) return 0;
  const parts = hms.split(':').map((n) => Number(n));
  if (parts.length === 3) return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
  if (parts.length === 2) return (parts[0] || 0) * 60 + (parts[1] || 0);
  return 0;
}

async function searchIncompetech(enQuery: string, limit: number): Promise<FreeMusicSearchItem[]> {
  try {
    const now = Date.now();
    if (!cachedIncompetech || now - cachedIncompetech.fetchedAt > 24 * 60 * 60 * 1000) {
      const rawBuf = await fetchExternalBytes('https://incompetech.com/music/royalty-free/pieces.json', 12000, 10 * 1024 * 1024);
      const arr = JSON.parse(rawBuf.toString('utf8')) as IncompetechPiece[];
      cachedIncompetech = { fetchedAt: now, items: Array.isArray(arr) ? arr : [] };
    }

    const tokens = enQuery.toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
    const scored: Array<{ score: number; piece: IncompetechPiece }> = [];
    for (const p of cachedIncompetech.items) {
      if (!p.filename || !p.filename.toLowerCase().endsWith('.mp3')) continue;
      const hay = `${p.title ?? ''} ${p.feel ?? ''} ${p.instruments ?? ''} ${p.description ?? ''}`.toLowerCase();
      let score = 0;
      for (const tk of tokens) {
        if (hay.includes(tk)) score += 2;
      }
      if (score > 0) scored.push({ score, piece: p });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map(({ piece }) => ({
      id: `incomp-${crypto.createHash('md5').update(piece.filename!).digest('hex').slice(0, 10)}`,
      title: String(piece.title || piece.filename!.replace(/\.mp3$/i, '')),
      artist: 'Kevin MacLeod',
      durationSec: parseHmsToSec(piece.length),
      source: 'incompetech' as const,
      licenseLabel: 'CC-BY 4.0 免费商用',
      audioUrl: `https://incompetech.com/music/royalty-free/mp3-royaltyfree/${encodeURIComponent(piece.filename!)}`,
      tags: String(piece.feel || piece.instruments || '免版权配乐').slice(0, 48),
    }));
  } catch {
    return [];
  }
}

async function searchOpenverse(enQuery: string, limit: number): Promise<FreeMusicSearchItem[]> {
  try {
    const url = `https://api.openverse.org/v1/audio/?q=${encodeURIComponent(enQuery)}&category=music&page_size=${limit}`;
    const rawBuf = await fetchExternalBytes(url, 12000, 2 * 1024 * 1024);
    const data = JSON.parse(rawBuf.toString('utf8')) as {
      results?: Array<{
        id?: string;
        title?: string;
        creator?: string;
        duration?: number;
        license?: string;
        url?: string;
        genres?: string[];
      }>;
    };
    const out: FreeMusicSearchItem[] = [];
    for (const r of data.results ?? []) {
      if (!r.url || !isAllowedMusicUrl(r.url)) continue;
      out.push({
        id: `ov-${String(r.id || crypto.randomBytes(4).toString('hex')).slice(0, 12)}`,
        title: String(r.title || 'Untitled Track'),
        artist: String(r.creator || 'Jamendo Artist'),
        durationSec: Math.round(Number(r.duration ?? 0) / 1000),
        source: 'openverse',
        licenseLabel: `CC ${String(r.license || 'by').toUpperCase()}`,
        audioUrl: r.url,
        tags: (r.genres ?? []).slice(0, 3).join(' · ') || 'Jamendo 免费音乐',
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function searchFreeMusicCatalog(rawQuery: string): Promise<{
  query: string;
  translatedQuery: string;
  items: FreeMusicSearchItem[];
}> {
  const translatedQuery = translateMusicQueryToEnglish(rawQuery);
  const [ov, inc] = await Promise.all([
    searchOpenverse(translatedQuery, 8),
    searchIncompetech(translatedQuery, 8),
  ]);
  // Interleave both sources so user gets variety from Jamendo + Incompetech
  const items: FreeMusicSearchItem[] = [];
  const maxLen = Math.max(ov.length, inc.length);
  for (let i = 0; i < maxLen; i++) {
    if (ov[i]) items.push(ov[i]!);
    if (inc[i]) items.push(inc[i]!);
  }
  return { query: rawQuery, translatedQuery, items: items.slice(0, 12) };
}

function sanitizeTrackSlug(title: string): string {
  const cleaned = title
    .replace(/\.[^.]+$/, '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  return cleaned || `track_${Date.now()}`;
}

export async function downloadAllowedFreeTrack(
  dataDir: string,
  opts: { audioUrl: string; title: string },
): Promise<MusicTrack> {
  if (!isAllowedMusicUrl(opts.audioUrl)) {
    throw new Error('不支持的音乐下载来源，仅允许内置无版权曲库地址');
  }
  const musicDir = path.join(dataDir, 'music');
  fs.mkdirSync(musicDir, { recursive: true });

  const slug = sanitizeTrackSlug(opts.title);
  const filename = `${slug}.mp3`;
  const targetPath = path.join(musicDir, filename);

  const buf = await fetchExternalBytes(opts.audioUrl, 30000, 25 * 1024 * 1024);
  if (buf.length < 2000) {
    throw new Error('下载到的音频文件为空，请换一首重试');
  }
  fs.writeFileSync(targetPath, buf);

  return {
    id: `custom-${slug}`,
    title: `${slug}（自添加）`,
    mood: '温暖',
    bpm: 100,
    filename,
  };
}

export async function saveUploadedAudioTrack(
  dataDir: string,
  originalFilename: string,
  fileBuf: Buffer,
): Promise<MusicTrack> {
  if (fileBuf.length < 1000) {
    throw new Error('上传的音频文件无效或为空');
  }
  if (fileBuf.length > 25 * 1024 * 1024) {
    throw new Error('上传的音频文件不能超过 25MB');
  }
  const musicDir = path.join(dataDir, 'music');
  fs.mkdirSync(musicDir, { recursive: true });

  const ext = path.extname(originalFilename).toLowerCase() || '.mp3';
  const slug = sanitizeTrackSlug(originalFilename);
  const targetFilename = `${slug}.mp3`;
  const targetPath = path.join(musicDir, targetFilename);

  if (ext === '.mp3') {
    fs.writeFileSync(targetPath, fileBuf);
  } else {
    const tmpIn = path.join(musicDir, `${slug}.upload${ext}`);
    fs.writeFileSync(tmpIn, fileBuf);
    try {
      await execFileAsync(
        getFfmpegBin(),
        ['-y', '-i', tmpIn, '-vn', '-c:a', 'libmp3lame', '-b:a', '160k', targetPath],
        { timeout: 60000 },
      );
    } finally {
      try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch { /* ignore */ }
    }
  }

  return {
    id: `custom-${slug}`,
    title: `${slug}（自添加）`,
    mood: '温暖',
    bpm: 100,
    filename: targetFilename,
  };
}

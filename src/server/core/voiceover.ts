import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NarratorVoice } from '../../shared/schema.js';
import type { StoredSecrets } from '../config.js';
import { getFfmpegBin, probeVideo } from './media.js';

const execFileAsync = promisify(execFile);

export const NARRATOR_VOICES: Array<{ id: NarratorVoice; label: string; desc: string }> = [
  { id: 'Ethan', label: '沉稳纪实男声 (Ethan)', desc: '适合人文纪录片、旅拍深情旁白' },
  { id: 'Serena', label: '娓娓道来女声 (Serena)', desc: '温和知性，贴近「蕾儿乔什」叙事质感' },
  { id: 'Cherry', label: '自然故事女声 (Cherry)', desc: '亲切清晰，适合轻松科普与日常 Vlog' },
  { id: 'Chelsie', label: '轻快活力女声 (Chelsie)', desc: '明快灵动，适合短平快旅拍打卡' },
];

export function deriveDashScopeTtsUrl(multimodalBaseUrl: string): string {
  const trimmed = (multimodalBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/compatible-mode/v1')) {
    return `${trimmed.slice(0, -'/compatible-mode/v1'.length)}/api/v1/services/aigc/multimodal-generation/generation`;
  }
  if (trimmed.endsWith('/api/v1')) {
    return `${trimmed}/services/aigc/multimodal-generation/generation`;
  }
  try {
    const u = new URL(trimmed);
    return `${u.origin}/api/v1/services/aigc/multimodal-generation/generation`;
  } catch {
    return 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
  }
}

export async function synthesizeBailianVoiceover(opts: {
  text: string;
  voice: NarratorVoice;
  secrets: StoredSecrets;
  dataDir: string;
  albumId: string;
  clipId: string;
}): Promise<{ voiceoverRelPath: string; durationMs: number }> {
  const cleanText = opts.text.trim();
  if (!cleanText) {
    throw new Error('旁白文案为空，无法生成配音');
  }
  if (!opts.secrets.multimodalApiKey) {
    throw new Error('请先在「连接与目录设置」配置阿里云百炼 API Key 后再生成 AI 旁白');
  }

  const endpoint = deriveDashScopeTtsUrl(opts.secrets.multimodalBaseUrl);
  const voiceDir = path.join(opts.dataDir, 'voiceovers', opts.albumId);
  fs.mkdirSync(voiceDir, { recursive: true });

  const hash = crypto.createHash('md5').update(`${opts.voice}:${cleanText}`).digest('hex').slice(0, 10);
  const safeClip = opts.clipId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outFilename = `${safeClip}_tts_${hash}.mp3`;
  const relPath = `voiceovers/${opts.albumId}/${outFilename}`;
  const absOut = path.join(opts.dataDir, relPath);

  if (fs.existsSync(absOut) && fs.statSync(absOut).size > 1000) {
    const info = await probeVideo(absOut).catch(() => ({ durationMs: 3000 }));
    return { voiceoverRelPath: relPath, durationMs: Math.max(800, info.durationMs) };
  }

  const models = ['qwen3-tts-flash', 'qwen-tts'];
  let audioUrl = '';
  let lastError = '';

  for (const model of models) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.secrets.multimodalApiKey}`,
      },
      body: JSON.stringify({
        model,
        input: {
          text: cleanText,
          voice: opts.voice || 'Ethan',
        },
        parameters: {
          language_type: 'Chinese',
        },
      }),
      signal: AbortSignal.timeout(30000),
    });

    const payload = (await res.json().catch(() => ({}))) as {
      output?: { audio?: { url?: string; data?: string } };
      message?: string;
      code?: string;
    };

    if (res.ok && payload.output?.audio?.url) {
      audioUrl = payload.output.audio.url;
      break;
    }
    if (res.ok && payload.output?.audio?.data) {
      const tmpWav = path.join(voiceDir, `${safeClip}_${hash}.tmp.wav`);
      fs.writeFileSync(tmpWav, Buffer.from(payload.output.audio.data, 'base64'));
      try {
        await execFileAsync(
          getFfmpegBin(),
          ['-y', '-i', tmpWav, '-af', 'loudnorm=I=-15:TP=-1.5:LRA=9', '-c:a', 'libmp3lame', '-b:a', '160k', '-ar', '44100', '-ac', '2', absOut],
          { timeout: 30000 },
        );
      } finally {
        try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav); } catch { /* ignore */ }
      }
      const info = await probeVideo(absOut).catch(() => ({ durationMs: 3000 }));
      return { voiceoverRelPath: relPath, durationMs: Math.max(800, info.durationMs) };
    }
    lastError = payload.message || payload.code || `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) break;
  }

  if (!audioUrl) {
    throw new Error(`阿里云百炼配音失败：${lastError || '当前空间暂未开通 qwen3-tts-flash 语音合成模型，你也可以直接点「录这句旁白」用自己的声音录制'}`);
  }

  const dlRes = await fetch(audioUrl, { signal: AbortSignal.timeout(30000) });
  if (!dlRes.ok) {
    throw new Error(`下载生成的旁白音频失败（HTTP ${dlRes.status}）`);
  }
  const rawBuf = Buffer.from(await dlRes.arrayBuffer());
  const tmpWav = path.join(voiceDir, `${safeClip}_${hash}.tmp.wav`);
  fs.writeFileSync(tmpWav, rawBuf);
  try {
    await execFileAsync(
      getFfmpegBin(),
      ['-y', '-i', tmpWav, '-af', 'loudnorm=I=-15:TP=-1.5:LRA=9', '-c:a', 'libmp3lame', '-b:a', '160k', '-ar', '44100', '-ac', '2', absOut],
      { timeout: 30000 },
    );
  } finally {
    try { if (fs.existsSync(tmpWav)) fs.unlinkSync(tmpWav); } catch { /* ignore */ }
  }

  const info = await probeVideo(absOut).catch(() => ({ durationMs: 3000 }));
  return { voiceoverRelPath: relPath, durationMs: Math.max(800, info.durationMs) };
}

export async function saveUserVoiceoverRecording(opts: {
  fileBuf: Buffer;
  originalFilename: string;
  dataDir: string;
  albumId: string;
  clipId: string;
}): Promise<{ voiceoverRelPath: string; durationMs: number }> {
  if (opts.fileBuf.length < 500) {
    throw new Error('录音文件太短或为空，请重新录制');
  }
  if (opts.fileBuf.length > 25 * 1024 * 1024) {
    throw new Error('单段旁白录音不能超过 25MB');
  }

  const voiceDir = path.join(opts.dataDir, 'voiceovers', opts.albumId);
  fs.mkdirSync(voiceDir, { recursive: true });

  const ext = path.extname(opts.originalFilename).toLowerCase() || '.webm';
  const safeClip = opts.clipId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outFilename = `${safeClip}_rec_${Date.now()}.mp3`;
  const relPath = `voiceovers/${opts.albumId}/${outFilename}`;
  const absOut = path.join(opts.dataDir, relPath);
  const tmpIn = path.join(voiceDir, `${safeClip}_in_${Date.now()}${ext}`);

  fs.writeFileSync(tmpIn, opts.fileBuf);
  try {
    // Studio vocal polish: remove low-end rumble/pop, gentle FFT denoise, broadcast -15 LUFS loudness
    await execFileAsync(
      getFfmpegBin(),
      [
        '-y', '-i', tmpIn,
        '-vn',
        '-af', 'highpass=f=85,afftdn=nf=-22,loudnorm=I=-15:TP=-1.5:LRA=9',
        '-c:a', 'libmp3lame', '-b:a', '160k', '-ar', '44100', '-ac', '2',
        absOut,
      ],
      { timeout: 60000 },
    );
  } finally {
    try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch { /* ignore */ }
  }

  const info = await probeVideo(absOut).catch(() => ({ durationMs: 3000 }));
  return { voiceoverRelPath: relPath, durationMs: Math.max(800, info.durationMs) };
}

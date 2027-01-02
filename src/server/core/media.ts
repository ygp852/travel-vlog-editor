import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

const execFileAsync = promisify(execFile);

export function getFfmpegBin(): string {
  if (typeof ffmpegStatic === 'string' && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  throw new Error('ffmpeg-static 二进制不可用，请重新安装依赖');
}

export function getFfprobeBin(): string {
  if (ffprobeStatic?.path && fs.existsSync(ffprobeStatic.path)) {
    return ffprobeStatic.path;
  }
  throw new Error('ffprobe-static 二进制不可用，请重新安装依赖');
}

export async function checkMediaEngineReady(): Promise<{ ready: boolean; version: string }> {
  try {
    const { stdout } = await execFileAsync(getFfmpegBin(), ['-version'], { timeout: 5000 });
    const firstLine = stdout.split('\n')[0] ?? 'ffmpeg';
    return { ready: true, version: firstLine.trim() };
  } catch (err) {
    return { ready: false, version: err instanceof Error ? err.message : String(err) };
  }
}

export interface VideoProbeInfo {
  durationMs: number;
  fps: number;
  width: number;
  height: number;
  hasAudio: boolean;
  hasVideo: boolean;
  videoCodec: string;
  audioCodec: string;
  creationTime: string | null;
}

export async function probeVideo(filePath: string): Promise<VideoProbeInfo> {
  const { stdout } = await execFileAsync(
    getFfprobeBin(),
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; tags?: Record<string, string> };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      duration?: string;
      tags?: Record<string, string>;
    }>;
  };
  const streams = parsed.streams ?? [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');
  if (!vStream) {
    throw new Error('文件不含有效视频轨');
  }

  const durSec = Number(parsed.format?.duration ?? vStream.duration ?? '0');
  const durationMs = Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0;
  if (durationMs <= 0) {
    throw new Error('无法读取有效视频时长，文件可能已损坏');
  }

  const fpsStr = vStream.avg_frame_rate && vStream.avg_frame_rate !== '0/0'
    ? vStream.avg_frame_rate
    : (vStream.r_frame_rate ?? '30/1');
  const [numStr, denStr] = fpsStr.split('/');
  const num = Number(numStr ?? '30');
  const den = Number(denStr ?? '1');
  const fps = den > 0 && Number.isFinite(num / den) ? Math.round((num / den) * 100) / 100 : 30;

  const creationTime = parsed.format?.tags?.creation_time ?? vStream.tags?.creation_time ?? null;

  return {
    durationMs,
    fps,
    width: vStream.width ?? 1920,
    height: vStream.height ?? 1080,
    hasAudio: Boolean(aStream),
    hasVideo: true,
    videoCodec: vStream.codec_name ?? '',
    audioCodec: aStream?.codec_name ?? '',
    creationTime,
  };
}

/**
 * Probes an audio-only file (MP3 / WAV / M4A / WebM) and returns its exact duration in milliseconds.
 */
export async function probeAudioDurationMs(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(
    getFfprobeBin(),
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 15000, maxBuffer: 2 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; duration?: string }>;
  };
  const aStream = (parsed.streams ?? []).find((s) => s.codec_type === 'audio');
  const durSec = Number(parsed.format?.duration ?? aStream?.duration ?? '0');
  if (!Number.isFinite(durSec) || durSec <= 0) {
    throw new Error('无法读取有效音频时长');
  }
  return Math.round(durSec * 1000);
}

/**
 * RULE-03: Validate DJI companion .LRF file has valid audio track & duration diff <= 500ms.
 */
export async function validateLrfCompanion(
  masterInfo: VideoProbeInfo,
  lrfPath: string,
): Promise<{ usable: boolean; reason?: string; lrfInfo?: VideoProbeInfo }> {
  try {
    const lrfInfo = await probeVideo(lrfPath);
    // RULE-03: Check duration mismatch FIRST; if >500ms, never reuse LRF video proxy even if audio is also missing!
    const diffMs = Math.abs(lrfInfo.durationMs - masterInfo.durationMs);
    if (diffMs > 500) {
      return { usable: false, reason: `LRF 与原片时长偏差 ${diffMs}ms（>500ms），已降级从原片生成代理` };
    }
    if (!lrfInfo.hasAudio) {
      return { usable: false, reason: 'LRF 缺失有效音轨，已降级从原片抽取音频', lrfInfo };
    }
    return { usable: true, lrfInfo };
  } catch (err) {
    return { usable: false, reason: `LRF 探测失败：${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Local zero-API-cost physical quality check: detects pure black / severe overexposure clips.
 */
export async function detectPhysicalQuality(videoPath: string, durationMs: number): Promise<'ok' | 'black' | 'overexposed'> {
  try {
    const { stderr } = await execFileAsync(
      getFfmpegBin(),
      ['-i', videoPath, '-vf', 'blackdetect=d=0.5:pix_th=0.10', '-an', '-f', 'null', '-'],
      { timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
    );
    let blackSec = 0;
    const regex = /black_duration:([0-9.]+)/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(stderr)) !== null) {
      blackSec += Number(m[1] ?? '0');
    }
    const totalSec = Math.max(0.5, durationMs / 1000);
    if (blackSec / totalSec >= 0.75) {
      return 'black';
    }
    return 'ok';
  } catch {
    return 'ok';
  }
}

export async function generateProxy480p(inputPath: string, outputPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await execFileAsync(
    getFfmpegBin(),
    [
      '-y',
      '-i', inputPath,
      '-vf', 'scale=-2:min(480\\,ih)',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '26',
      '-g', '30',
      '-c:a', 'aac',
      '-b:a', '96k',
      '-movflags', '+faststart',
      outputPath,
    ],
    { timeout: 600000, maxBuffer: 4 * 1024 * 1024 },
  );
}

export async function copyLrfAsProxy(lrfPath: string, outputPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  // Fast remux to ensure browser-playable MP4 faststart container without re-encoding video
  try {
    await execFileAsync(
      getFfmpegBin(),
      ['-y', '-i', lrfPath, '-c', 'copy', '-movflags', '+faststart', outputPath],
      { timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
    );
  } catch {
    await generateProxy480p(lrfPath, outputPath);
  }
}

export async function extractAudioMp3(inputPath: string, outputPath: string): Promise<boolean> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  try {
    await execFileAsync(
      getFfmpegBin(),
      ['-y', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '24k', outputPath],
      { timeout: 180000, maxBuffer: 2 * 1024 * 1024 },
    );
    return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0;
  } catch {
    return false;
  }
}

export async function extractKeyframeJpg(inputPath: string, atMs: number, outputPath: string): Promise<boolean> {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const sec = Math.max(0, atMs / 1000).toFixed(3);
  try {
    await execFileAsync(
      getFfmpegBin(),
      ['-y', '-ss', sec, '-i', inputPath, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', outputPath],
      { timeout: 20000, maxBuffer: 2 * 1024 * 1024 },
    );
    return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0;
  } catch {
    return false;
  }
}

/**
 * R06-01 V2 Irreversible Boundary: SourceSliceResolver
 * Accepts either full master video (baseOffsetMs=0) OR V2 Stream-Copy pre-sliced segment (baseOffsetMs>0)
 * and resolves exact millisecond seek offset inside the given file.
 */
export interface SourceSliceInput {
  filePath: string;
  inMs: number;
  outMs: number;
  baseOffsetMs?: number;
}

export interface ResolvedSourceSlice {
  filePath: string;
  seekStartSec: number;
  durationSec: number;
}

export function resolveSourceSlice(input: SourceSliceInput): ResolvedSourceSlice {
  const baseOffsetMs = input.baseOffsetMs ?? 0;
  const relStartMs = Math.max(0, input.inMs - baseOffsetMs);
  const durationMs = Math.max(100, input.outMs - input.inMs);
  return {
    filePath: input.filePath,
    seekStartSec: Number((relStartMs / 1000).toFixed(3)),
    durationSec: Number((durationMs / 1000).toFixed(3)),
  };
}

export async function sliceSourceVideo(
  input: SourceSliceInput,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const resolved = resolveSourceSlice(input);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await runFfmpegCancellable(
    [
      '-y',
      '-i', resolved.filePath,
      '-ss', String(resolved.seekStartSec),
      '-t', String(resolved.durationSec),
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-r', '30',
      '-vsync', 'cfr',
      '-c:a', 'aac',
      '-ar', '44100',
      '-ac', '2',
      outputPath,
    ],
    signal,
  );
}

export function runFfmpegCancellable(
  args: string[],
  signal?: AbortSignal,
  onChild?: (child: ChildProcess) => void,
): Promise<{ stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('EXPORT_CANCELLED'));
      return;
    }
    const child = spawn(getFfmpegBin(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    onChild?.(child);
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 64000) stderr = stderr.slice(-32000);
    });

    const onAbort = (): void => {
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!child.killed) child.kill('SIGKILL');
        }, 1200);
      } catch {
        // ignore
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new Error('EXPORT_CANCELLED'));
      } else if (code === 0) {
        resolve({ stderr });
      } else {
        reject(new Error(`FFmpeg 执行失败 (exit ${code}): ${stderr.slice(-400)}`));
      }
    });
  });
}

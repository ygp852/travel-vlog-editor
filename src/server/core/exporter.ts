import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { ColorGrade, EvalMetricRecord, MediaAssetRecord, ScriptClip, ScriptContent } from '../../shared/schema.js';
import type { AppConfigManager } from '../config.js';
import type { StudioDatabase } from '../db.js';
import { computeClipEffectiveDurationMs } from './director.js';
import { computeFileFingerprint } from './fingerprint.js';
import { renderClipOverlayPng } from './graphics.js';
import { getFfmpegBin, probeAudioDurationMs, probeVideo, resolveSourceSlice, runFfmpegCancellable } from './media.js';
import { ensureTrackFile } from './music.js';
import { ensureSfxFile } from './sfx.js';

const execFileAsync = promisify(execFile);

let cachedHwEncoder: 'h264_videotoolbox' | 'libx264' | null = null;

export async function resolveVideoEncoder(): Promise<'h264_videotoolbox' | 'libx264'> {
  if (cachedHwEncoder) return cachedHwEncoder;
  if (process.platform === 'darwin') {
    try {
      // Run a 0.1s real VideoToolbox smoke test instead of trusting -encoders text alone
      await execFileAsync(
        getFfmpegBin(),
        ['-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=0.1', '-c:v', 'h264_videotoolbox', '-b:v', '1M', '-pix_fmt', 'yuv420p', '-f', 'null', '-'],
        { timeout: 6000 },
      );
      cachedHwEncoder = 'h264_videotoolbox';
      return cachedHwEncoder;
    } catch {
      // Hardware encoder unavailable or blocked on this Mac session -> clean software fallback
    }
  }
  cachedHwEncoder = 'libx264';
  return cachedHwEncoder;
}

function buildVideoCodecArgs(encoder: 'h264_videotoolbox' | 'libx264', crf = '21'): string[] {
  if (encoder === 'h264_videotoolbox') {
    return ['-c:v', 'h264_videotoolbox', '-b:v', '8M', '-pix_fmt', 'yuv420p'];
  }
  return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf, '-pix_fmt', 'yuv420p'];
}

export function buildColorGradeFilter(grade: ColorGrade | undefined): string {
  switch (grade) {
    case 'documentary_natural':
      return ',eq=contrast=1.06:saturation=1.07:brightness=0.01,colorbalance=rs=0.015:gs=0.008:bs=-0.015';
    case 'warm_savanna':
      return ',eq=contrast=1.08:saturation=1.13:brightness=0.015,colorbalance=rs=0.05:gs=0.015:bs=-0.05:rm=0.03:bm=-0.03';
    case 'cinematic_teal':
      return ',eq=contrast=1.10:saturation=1.10,colorbalance=rs=-0.045:gs=0.01:bs=0.055:rh=0.05:gh=0.01:bh=-0.045';
    case 'fresh_film':
      return ',eq=contrast=1.04:saturation=1.09:brightness=0.025,colorbalance=rs=-0.01:gs=0.025:bs=0.025';
    default:
      return '';
  }
}

export interface ActiveExportHandle {
  controller: AbortController;
  tempDir: string;
  child?: ChildProcess;
}

export class ExportManager {
  private readonly activeExports = new Map<string, ActiveExportHandle>();

  cancelExport(jobId: string, db: StudioDatabase): boolean {
    const handle = this.activeExports.get(jobId);
    if (!handle) return false;
    handle.controller.abort();
    if (handle.child && !handle.child.killed) {
      try {
        handle.child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.cleanupDir(handle.tempDir);
    this.activeExports.delete(jobId);
    db.updateJob(jobId, { status: 'cancelled', stage: '用户已取消，临时文件已清理' });
    return true;
  }

  private cleanupDir(dirPath: string): void {
    try {
      if (fs.existsSync(dirPath)) {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }

  /**
   * Pre-check disk space (RULE-05: >= 2GB free or simulated override for testing)
   * and master file presence + fingerprint integrity (RULE-07).
   */
  async precheckExport(
    db: StudioDatabase,
    config: AppConfigManager,
    albumId: string,
    script: ScriptContent,
    opts?: { simulatedFreeBytes?: number },
  ): Promise<
    | { ok: true; assetMasterPaths: Map<string, string>; assetsById: Map<string, MediaAssetRecord> }
    | { ok: false; code: 'DISK_LOW' | 'MISSING_MASTERS'; message: string; missingFiles?: string[] }
  > {
    const dataDir = config.getDataDir();
    const minBytes = 2 * 1024 * 1024 * 1024; // 2GB
    let freeBytes = minBytes + 1;
    if (opts?.simulatedFreeBytes !== undefined) {
      freeBytes = opts.simulatedFreeBytes;
    } else {
      try {
        const statfs = fs.statfsSync(dataDir);
        freeBytes = statfs.bavail * statfs.bsize;
      } catch {
        freeBytes = minBytes + 1;
      }
    }
    if (freeBytes < minBytes) {
      const freeGb = (freeBytes / (1024 ** 3)).toFixed(2);
      return {
        ok: false,
        code: 'DISK_LOW',
        message: `数据目录剩余磁盘空间不足（当前 ${freeGb} GB，至少需要 2.00 GB），请先清理空间后再导出。`,
      };
    }

    const rootsMap = new Map(db.listSourceRoots(albumId).map((r) => [r.id, r]));
    const allAssets = db.listMediaAssets(albumId);
    const assetsById = new Map(allAssets.map((a) => [a.id, a]));
    const referencedIds = new Set<string>();
    for (const c of script.clips) {
      referencedIds.add(c.assetId);
      for (const ov of c.brollOverlays) referencedIds.add(ov.assetId);
    }

    const assetMasterPaths = new Map<string, string>();
    const missingFiles: string[] = [];

    for (const assetId of referencedIds) {
      const asset = assetsById.get(assetId);
      if (!asset) {
        missingFiles.push(`未知素材(${assetId})`);
        continue;
      }
      const root = rootsMap.get(asset.sourceRootId);
      const absPath = root ? path.join(root.rootPath, asset.relPath) : '';
      if (!absPath || !fs.existsSync(absPath)) {
        missingFiles.push(asset.filename);
        continue;
      }
      try {
        const info = await probeVideo(absPath);
        const fp = computeFileFingerprint(absPath, info.durationMs);
        if (fp !== asset.contentFingerprint) {
          missingFiles.push(`${asset.filename}（内容指纹不匹配）`);
          continue;
        }
        assetMasterPaths.set(assetId, absPath);
      } catch {
        missingFiles.push(`${asset.filename}（原片无法读取）`);
      }
    }

    if (missingFiles.length > 0) {
      return {
        ok: false,
        code: 'MISSING_MASTERS',
        message: `无法找到或校验以下高清原片，已拒绝使用低清代理替代导出：${missingFiles.join('、')}。请重新接入原片目录/SD 卡后重试。`,
        missingFiles,
      };
    }

    return { ok: true, assetMasterPaths, assetsById };
  }

  async startExportJob(
    db: StudioDatabase,
    config: AppConfigManager,
    albumId: string,
    draftId: string,
    opts?: { simulatedFreeBytes?: number; syncWait?: boolean },
  ): Promise<
    | { ok: false; statusCode: number; error: string; missingFiles?: string[] }
    | { ok: true; alreadyRunning?: boolean; jobId: string; exportRelPath?: string; metric?: EvalMetricRecord }
  > {
    const draft = db.getDraftMeta(draftId);
    const latest = db.getLatestVersion(draftId);
    if (!draft || !latest) {
      return { ok: false, statusCode: 404, error: '剧本草稿不存在' };
    }
    if (latest.content.clips.length === 0) {
      return { ok: false, statusCode: 400, error: '剧本为空，请先生成初稿' };
    }

    const precheck = await this.precheckExport(db, config, albumId, latest.content, {
      simulatedFreeBytes: opts?.simulatedFreeBytes,
    });
    if (!precheck.ok) {
      return {
        ok: false,
        statusCode: precheck.code === 'DISK_LOW' ? 507 : 422,
        error: precheck.message,
        missingFiles: precheck.missingFiles,
      };
    }

    const started = db.tryStartJob({
      albumId,
      draftId,
      type: 'export',
      totalItems: latest.content.clips.length + 2,
      stage: '准备按毫秒级时间戳套底高清原片',
    });
    if (!started.started) {
      return { ok: true, alreadyRunning: true, jobId: started.existing.id };
    }

    const jobId = started.job.id;
    const dataDir = config.getDataDir();
    const tempDir = path.join(dataDir, 'tmp', `export-${jobId}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const controller = new AbortController();
    this.activeExports.set(jobId, { controller, tempDir });

    const runPromise = this.executeExportPipeline(
      db,
      config,
      albumId,
      draftId,
      jobId,
      latest.content,
      precheck.assetMasterPaths,
      precheck.assetsById,
      tempDir,
      controller.signal,
    );

    if (opts?.syncWait) {
      const outcome = await runPromise;
      if (!outcome.ok) {
        return { ok: false, statusCode: 500, error: outcome.error };
      }
      return { ok: true, jobId, exportRelPath: outcome.exportRelPath, metric: outcome.metric };
    }

    void runPromise;
    return { ok: true, jobId };
  }

  private async executeExportPipeline(
    db: StudioDatabase,
    config: AppConfigManager,
    albumId: string,
    draftId: string,
    jobId: string,
    script: ScriptContent,
    assetMasterPaths: Map<string, string>,
    assetsById: Map<string, MediaAssetRecord>,
    tempDir: string,
    signal: AbortSignal,
  ): Promise<{ ok: true; exportRelPath: string; metric: EvalMetricRecord } | { ok: false; error: string }> {
    const dataDir = config.getDataDir();
    const targetW = script.aspectRatio === '9:16' ? 1080 : 1920;
    const targetH = script.aspectRatio === '9:16' ? 1920 : 1080;
    const encoder = await resolveVideoEncoder();
    let finalOutPath: string | null = null;

    try {
      const segFiles: string[] = [];
      const segDurationsSec: number[] = [];
      let cursorSec = 0;

      for (let i = 0; i < script.clips.length; i++) {
        if (signal.aborted) throw new Error('EXPORT_CANCELLED');
        const clip = script.clips[i]!;
        const masterPath = assetMasterPaths.get(clip.assetId)!;
        const asset = assetsById.get(clip.assetId)!;

        db.updateJob(jobId, {
          stage: `高清套底与动态包装第 ${i + 1}/${script.clips.length} 段：${clip.title || asset.filename}`,
          completedItems: i,
          progress: Math.round(((i + 1) / (script.clips.length + 2)) * 80),
        });

        const ranges = clip.keepRanges.length > 0
          ? clip.keepRanges
          : [{ startMs: clip.sourceInMs, endMs: clip.sourceOutMs }];

        // Render studio-grade vector PNG overlay for this clip (graphicCard + spotlights + cinema subtitle)
        const overlayPngPath = path.join(tempDir, `overlay_${i}.png`);
        const subtitleText = script.subtitleEnabled
          ? (clip.narrationText.trim() || (!clip.muteVideoOnly ? clip.editedText.trim() : ''))
          : '';
        const hasOverlayPng = renderClipOverlayPng({
          outPath: overlayPngPath,
          aspectRatio: script.aspectRatio,
          graphicCard: clip.graphicCard ?? null,
          legacyFancyTitle: clip.fancyTitle ?? null,
          spotlights: clip.spotlights ?? [],
          subtitleText,
        });

        // Resolve optional voiceover MP3 & SFX MP3 for this clip
        const voAbs = clip.voiceoverRelPath ? path.join(dataDir, clip.voiceoverRelPath) : null;
        const validVoPath = voAbs && fs.existsSync(voAbs) ? voAbs : null;
        const sfxPath = clip.sfxCue && clip.sfxCue !== 'none' ? await ensureSfxFile(dataDir, clip.sfxCue) : null;

        for (let rIdx = 0; rIdx < ranges.length; rIdx++) {
          const range = ranges[rIdx]!;
          const segDurMs = Math.max(300, range.endMs - range.startMs);
          const segOut = path.join(tempDir, `seg_${i}_${rIdx}.mp4`);
          const isFirstRange = rIdx === 0;

          // Check if clip has B-roll overlay on first range (RULE-11: short B-roll falls back to A-roll video!)
          const overlay = isFirstRange ? clip.brollOverlays[0] : undefined;
          if (overlay && assetMasterPaths.has(overlay.assetId)) {
            const ovPath = assetMasterPaths.get(overlay.assetId)!;
            const ovAsset = assetsById.get(overlay.assetId)!;
            const ovAvailMs = Math.max(300, Math.min(overlay.sourceOutMs - overlay.sourceInMs, ovAsset.durationMs - overlay.sourceInMs));
            const brollPartMs = Math.min(segDurMs, ovAvailMs);

            const part1Out = path.join(tempDir, `seg_${i}_${rIdx}_p1.mp4`);
            const actualP1Sec = await this.renderSegmentWithOverlay(
              masterPath,
              range.startMs,
              brollPartMs,
              ovPath,
              overlay.sourceInMs,
              overlay.cropMode,
              ovAsset,
              clip.muteVideoOnly,
              targetW,
              targetH,
              part1Out,
              signal,
              jobId,
              {
                colorGrade: script.colorGrade,
                denoise: script.denoiseEnabled,
                overlayPngPath: hasOverlayPng ? overlayPngPath : null,
                voiceoverPath: isFirstRange ? validVoPath : null,
                sfxPath: isFirstRange ? sfxPath : null,
                encoder,
              },
            );
            segFiles.push(part1Out);
            segDurationsSec.push(actualP1Sec);

            if (segDurMs - brollPartMs >= 300) {
              const part2Out = path.join(tempDir, `seg_${i}_${rIdx}_p2.mp4`);
              const actualP2Sec = await this.renderSingleSegment(
                masterPath,
                range.startMs + brollPartMs,
                segDurMs - brollPartMs,
                clip.cropMode,
                asset,
                clip.muteVideoOnly,
                targetW,
                targetH,
                part2Out,
                signal,
                jobId,
                {
                  colorGrade: script.colorGrade,
                  denoise: script.denoiseEnabled,
                  overlayPngPath: hasOverlayPng ? overlayPngPath : null,
                  voiceoverPath: null,
                  sfxPath: null,
                  encoder,
                },
              );
              segFiles.push(part2Out);
              segDurationsSec.push(actualP2Sec);
            }
          } else {
            const actualSegSec = await this.renderSingleSegment(
              masterPath,
              range.startMs,
              segDurMs,
              clip.cropMode,
              asset,
              clip.muteVideoOnly,
              targetW,
              targetH,
              segOut,
              signal,
              jobId,
              {
                colorGrade: script.colorGrade,
                denoise: script.denoiseEnabled,
                overlayPngPath: hasOverlayPng ? overlayPngPath : null,
                voiceoverPath: isFirstRange ? validVoPath : null,
                sfxPath: isFirstRange ? sfxPath : null,
                encoder,
              },
            );
            segFiles.push(segOut);
            segDurationsSec.push(actualSegSec);
          }

          cursorSec += segDurMs / 1000;
        }
      }

      if (signal.aborted) throw new Error('EXPORT_CANCELLED');

      // Merge segments: smooth xfade dissolve/fadeblack when transitionStyle != 'cut' and segments are long enough
      db.updateJob(jobId, { stage: '丝滑转场拼接与广播级混音合成中', progress: 85 });
      const mergedPath = path.join(tempDir, 'merged.mp4');
      const transDur = 0.4;
      const canXfade =
        script.transitionStyle !== 'cut' &&
        segFiles.length >= 2 &&
        segFiles.length <= 16 &&
        segDurationsSec.every((d) => d >= 1.2);

      if (canXfade) {
        try {
          const xfadeArgs: string[] = ['-y'];
          for (const f of segFiles) xfadeArgs.push('-i', f);
          const xfadeType = script.transitionStyle === 'fade_black' ? 'fadeblack' : 'fade';
          const vfChain: string[] = [];
          const afChain: string[] = [];
          let vPrev = '[0:v]';
          let aPrev = '[0:a]';
          let accDur = segDurationsSec[0]!;
          for (let k = 1; k < segFiles.length; k++) {
            const offset = Math.max(0.1, Number((accDur - transDur).toFixed(3)));
            const vOut = k === segFiles.length - 1 ? '[vxf]' : `[vx${k}]`;
            const aOut = k === segFiles.length - 1 ? '[axf]' : `[ax${k}]`;
            vfChain.push(`${vPrev}[${k}:v]xfade=transition=${xfadeType}:duration=${transDur}:offset=${offset}${vOut}`);
            afChain.push(`${aPrev}[${k}:a]acrossfade=d=${transDur}:c1=tri:c2=tri${aOut}`);
            vPrev = vOut;
            aPrev = aOut;
            accDur = offset + segDurationsSec[k]!;
          }
          xfadeArgs.push(
            '-filter_complex', `${vfChain.join(';')};${afChain.join(';')}`,
            '-map', '[vxf]', '-map', '[axf]',
            ...buildVideoCodecArgs(encoder, '20'),
            '-r', '30', '-vsync', 'cfr', '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2',
            mergedPath,
          );
          await runFfmpegCancellable(
            xfadeArgs,
            signal,
            (c) => { const h = this.activeExports.get(jobId); if (h) h.child = c; },
          );
        } catch {
          // Graceful fallback to fast stream concat
          const concatListPath = path.join(tempDir, 'concat.txt');
          fs.writeFileSync(concatListPath, segFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
          await runFfmpegCancellable(
            ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath, '-c', 'copy', mergedPath],
            signal,
            (c) => { const h = this.activeExports.get(jobId); if (h) h.child = c; },
          );
        }
      } else {
        const concatListPath = path.join(tempDir, 'concat.txt');
        fs.writeFileSync(
          concatListPath,
          segFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'),
          'utf8',
        );
        await runFfmpegCancellable(
          ['-y', '-f', 'concat', '-safe', '0', '-i', concatListPath, '-c', 'copy', mergedPath],
          signal,
          (c) => { const h = this.activeExports.get(jobId); if (h) h.child = c; },
        );
      }

      const exportDir = path.join(dataDir, 'exports', albumId);
      fs.mkdirSync(exportDir, { recursive: true });
      const outFilename = `export_${draftId.slice(0, 8)}_${Date.now()}.mp4`;
      const exportRelPath = `exports/${albumId}/${outFilename}`;
      finalOutPath = path.join(dataDir, exportRelPath);

      // Final pass: -15 LUFS loudness norm + gentle BGM ducking (if builtin music) + 30fps CFR
      const finalArgs: string[] = ['-y', '-i', mergedPath];
      const filterParts: string[] = [];
      const videoMap = '0:v';

      const audioMap = '[aout]';
      if (script.musicMode === 'builtin') {
        const bgmPath = await ensureTrackFile(dataDir, script.musicTrackId);
        finalArgs.push('-stream_loop', '-1', '-i', bgmPath);
        filterParts.push(
          `[0:a]loudnorm=I=-15:TP=-1.5:LRA=11,asplit=2[voice_sc][voice_mix]`,
          `[1:a]loudnorm=I=-16:TP=-2:LRA=9[bgm]`,
          `[bgm][voice_sc]sidechaincompress=threshold=0.12:ratio=2.2:attack=40:release=400:knee=4[bgm_duck]`,
          `[voice_mix][bgm_duck]amix=inputs=2:duration=first:dropout_transition=2:normalize=0,alimiter=limit=0.95[aout]`,
        );
      } else {
        filterParts.push(`[0:a]loudnorm=I=-14:TP=-1.5:LRA=11[aout]`);
      }

      finalArgs.push(
        '-filter_complex', filterParts.join(';'),
        '-map', videoMap,
        '-map', audioMap,
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ar', '44100',
        '-ac', '2',
        '-movflags', '+faststart',
        finalOutPath,
      );

      await runFfmpegCancellable(
        finalArgs,
        signal,
        (c) => { const h = this.activeExports.get(jobId); if (h) h.child = c; },
      );

      // Compute & persist evaluation metrics (RULE-10) + lightweight deterministic preferences
      const metric = computeAndRecordEvalMetrics(db, albumId, draftId, script, exportRelPath);

      this.cleanupDir(tempDir);
      this.activeExports.delete(jobId);
      db.updateJob(jobId, {
        status: 'completed',
        stage: '视频号高清成片导出完成',
        progress: 100,
        completedItems: script.clips.length + 2,
        resultJson: JSON.stringify({ exportRelPath, metric }),
      });

      return { ok: true, exportRelPath, metric };
    } catch (err) {
      this.cleanupDir(tempDir);
      if (finalOutPath && fs.existsSync(finalOutPath)) {
        try { fs.unlinkSync(finalOutPath); } catch { /* ignore */ }
      }
      this.activeExports.delete(jobId);
      const msg = err instanceof Error ? err.message : String(err);
      try {
        if (msg === 'EXPORT_CANCELLED' || signal.aborted) {
          db.updateJob(jobId, { status: 'cancelled', stage: '已取消导出，临时文件已清理' });
          return { ok: false, error: '已取消导出' };
        }
        db.updateJob(jobId, { status: 'failed', stage: '导出失败', errorMsg: msg });
      } catch {
        // Server/DB may already be closing during shutdown
      }
      return { ok: false, error: msg };
    }
  }

  private buildVideoFramingFilter(
    cropMode: 'face_center' | 'blur_fit',
    asset: MediaAssetRecord,
    targetW: number,
    targetH: number,
    inputLabel: string,
    outputLabel: string,
    colorGrade?: ColorGrade,
  ): string {
    const cg = buildColorGradeFilter(colorGrade);
    if (cropMode === 'blur_fit') {
      return `${inputLabel}split=2[bg_src][fg_src];` +
        `[bg_src]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},boxblur=20:5[bg];` +
        `[fg_src]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease[fg];` +
        `[bg][fg]overlay=(W-w)/2:(H-h)/2${cg},fps=30,setsar=1${outputLabel}`;
    }
    const fx = Math.min(0.9, Math.max(0.1, asset.faceCenterX ?? 0.5));
    const fy = Math.min(0.9, Math.max(0.1, asset.faceCenterY ?? 0.45));
    return `${inputLabel}scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,` +
      `crop=${targetW}:${targetH}:x='max(0,min(iw-${targetW},iw*${fx.toFixed(3)}-${targetW}/2))':y='max(0,min(ih-${targetH},ih*${fy.toFixed(3)}-${targetH}/2))'` +
      `${cg},fps=30,setsar=1${outputLabel}`;
  }

  private async renderSingleSegment(
    masterPath: string,
    inMs: number,
    durMs: number,
    cropMode: 'face_center' | 'blur_fit',
    asset: MediaAssetRecord,
    muteAudio: boolean,
    targetW: number,
    targetH: number,
    outPath: string,
    signal: AbortSignal,
    jobId: string,
    fx?: {
      colorGrade?: ColorGrade;
      denoise?: boolean;
      overlayPngPath?: string | null;
      voiceoverPath?: string | null;
      sfxPath?: string | null;
      encoder: 'h264_videotoolbox' | 'libx264';
    },
  ): Promise<number> {
    const slice = resolveSourceSlice({ filePath: masterPath, inMs, outMs: inMs + durMs, baseOffsetMs: 0 });
    const info = await probeVideo(masterPath);
    let targetDurSec = slice.durationSec;
    let extraHoldSec = 0;
    if (fx?.voiceoverPath && fs.existsSync(fx.voiceoverPath)) {
      const voDurMs = await probeAudioDurationMs(fx.voiceoverPath).catch(() => 0);
      if (voDurMs > 0) {
        const neededSec = voDurMs / 1000 + 0.25;
        if (neededSec > slice.durationSec) {
          // Never chop a voiceover sentence mid-word; gently hold tail up to +5s if raw video ended
          extraHoldSec = Math.min(5.0, Number((neededSec - slice.durationSec).toFixed(2)));
          targetDurSec = Number((slice.durationSec + extraHoldSec).toFixed(3));
        }
      }
    }

    const args: string[] = ['-y', '-ss', String(slice.seekStartSec), '-t', String(slice.durationSec), '-i', slice.filePath];
    let nextInputIdx = 1;
    const filters: string[] = [];

    // 1. Base video framing + film color grade (+ optional smooth last-frame hold if voiceover runs slightly longer)
    const framedLabel = extraHoldSec > 0 ? '[vframed]' : (fx?.overlayPngPath ? '[vbase]' : '[v]');
    filters.push(this.buildVideoFramingFilter(cropMode, asset, targetW, targetH, '[0:v]', framedLabel, fx?.colorGrade));
    if (extraHoldSec > 0) {
      const paddedLabel = fx?.overlayPngPath ? '[vbase]' : '[v]';
      filters.push(`[vframed]tpad=stop_mode=clone:stop_duration=${extraHoldSec}${paddedLabel}`);
    }

    // 2. Smooth fade-in/out vector graphic PNG overlay
    if (fx?.overlayPngPath && fs.existsSync(fx.overlayPngPath)) {
      const ovIdx = nextInputIdx++;
      args.push('-loop', '1', '-framerate', '30', '-t', String(targetDurSec), '-i', fx.overlayPngPath);
      const fadeOutSt = Math.max(0.4, Number((targetDurSec - 0.35).toFixed(2)));
      filters.push(
        `[${ovIdx}:v]format=rgba,fade=t=in:st=0.05:d=0.30:alpha=1,fade=t=out:st=${fadeOutSt}:d=0.28:alpha=1[ovg]`,
        `[vbase][ovg]overlay=0:0:shortest=1,format=yuv420p[v]`,
      );
    }

    // 3. Audio chain: original audio (with optional wind denoise) + optional narrator voiceover + optional SFX
    let baseAudioLabel = '';
    if (!info.hasAudio || muteAudio) {
      const nullIdx = nextInputIdx++;
      args.push('-f', 'lavfi', '-t', String(targetDurSec), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
      filters.push(`[${nullIdx}:a]anull[abase]`);
      baseAudioLabel = '[abase]';
    } else {
      const denoiseChain = fx?.denoise ? 'highpass=f=85,afftdn=nf=-22,' : '';
      const ambGain = fx?.voiceoverPath ? 'volume=0.24' : 'volume=1.0';
      const padChain = extraHoldSec > 0 ? `,apad=whole_dur=${targetDurSec}` : '';
      filters.push(`[0:a]${denoiseChain}${ambGain},aresample=44100,aformat=channel_layouts=stereo${padChain}[abase]`);
      baseAudioLabel = '[abase]';
    }

    const mixInputs: string[] = [baseAudioLabel];
    if (fx?.voiceoverPath && fs.existsSync(fx.voiceoverPath)) {
      const voIdx = nextInputIdx++;
      args.push('-i', fx.voiceoverPath);
      filters.push(`[${voIdx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=1.0[voa]`);
      mixInputs.push('[voa]');
    }
    if (fx?.sfxPath && fs.existsSync(fx.sfxPath)) {
      const sfxIdx = nextInputIdx++;
      args.push('-i', fx.sfxPath);
      filters.push(`[${sfxIdx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=0.30[sfxa]`);
      mixInputs.push('[sfxa]');
    }

    let finalAudioMap = baseAudioLabel;
    if (mixInputs.length > 1) {
      filters.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=1:normalize=0,alimiter=limit=0.95[amix_out]`);
      finalAudioMap = '[amix_out]';
    }

    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[v]',
      '-map', finalAudioMap,
      ...buildVideoCodecArgs(fx?.encoder ?? 'libx264', '20'),
      '-r', '30', '-vsync', 'cfr',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2',
      '-t', String(targetDurSec),
      outPath,
    );
    await runFfmpegCancellable(args, signal, (c) => { const h = this.activeExports.get(jobId); if (h) h.child = c; });
    return targetDurSec;
  }

  private async renderSegmentWithOverlay(
    arollPath: string,
    arollInMs: number,
    durMs: number,
    brollPath: string,
    brollInMs: number,
    brollCropMode: 'face_center' | 'blur_fit',
    brollAsset: MediaAssetRecord,
    muteAudio: boolean,
    targetW: number,
    targetH: number,
    outPath: string,
    signal: AbortSignal,
    jobId: string,
    fx?: {
      colorGrade?: ColorGrade;
      denoise?: boolean;
      overlayPngPath?: string | null;
      voiceoverPath?: string | null;
      sfxPath?: string | null;
      encoder: 'h264_videotoolbox' | 'libx264';
    },
  ): Promise<number> {
    const aSlice = resolveSourceSlice({ filePath: arollPath, inMs: arollInMs, outMs: arollInMs + durMs, baseOffsetMs: 0 });
    const bSlice = resolveSourceSlice({ filePath: brollPath, inMs: brollInMs, outMs: brollInMs + durMs, baseOffsetMs: 0 });
    const aInfo = await probeVideo(arollPath);
    let targetDurSec = aSlice.durationSec;
    let extraHoldSec = 0;
    if (fx?.voiceoverPath && fs.existsSync(fx.voiceoverPath)) {
      const voDurMs = await probeAudioDurationMs(fx.voiceoverPath).catch(() => 0);
      if (voDurMs > 0) {
        const neededSec = voDurMs / 1000 + 0.25;
        if (neededSec > aSlice.durationSec) {
          extraHoldSec = Math.min(5.0, Number((neededSec - aSlice.durationSec).toFixed(2)));
          targetDurSec = Number((aSlice.durationSec + extraHoldSec).toFixed(3));
        }
      }
    }

    const args: string[] = [
      '-y',
      '-ss', String(aSlice.seekStartSec), '-t', String(aSlice.durationSec), '-i', aSlice.filePath,
      '-ss', String(bSlice.seekStartSec), '-t', String(bSlice.durationSec), '-i', bSlice.filePath,
    ];
    let nextInputIdx = 2;
    const filters: string[] = [];

    const framedLabel = extraHoldSec > 0 ? '[vframed]' : (fx?.overlayPngPath ? '[vbase]' : '[v]');
    filters.push(this.buildVideoFramingFilter(brollCropMode, brollAsset, targetW, targetH, '[1:v]', framedLabel, fx?.colorGrade));
    if (extraHoldSec > 0) {
      const paddedLabel = fx?.overlayPngPath ? '[vbase]' : '[v]';
      filters.push(`[vframed]tpad=stop_mode=clone:stop_duration=${extraHoldSec}${paddedLabel}`);
    }

    if (fx?.overlayPngPath && fs.existsSync(fx.overlayPngPath)) {
      const ovIdx = nextInputIdx++;
      args.push('-loop', '1', '-framerate', '30', '-t', String(targetDurSec), '-i', fx.overlayPngPath);
      const fadeOutSt = Math.max(0.4, Number((targetDurSec - 0.35).toFixed(2)));
      filters.push(
        `[${ovIdx}:v]format=rgba,fade=t=in:st=0.05:d=0.30:alpha=1,fade=t=out:st=${fadeOutSt}:d=0.28:alpha=1[ovg]`,
        `[vbase][ovg]overlay=0:0:shortest=1,format=yuv420p[v]`,
      );
    }

    let baseAudioLabel = '';
    if (!aInfo.hasAudio || muteAudio) {
      const nullIdx = nextInputIdx++;
      args.push('-f', 'lavfi', '-t', String(targetDurSec), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
      filters.push(`[${nullIdx}:a]anull[abase]`);
      baseAudioLabel = '[abase]';
    } else {
      const denoiseChain = fx?.denoise ? 'highpass=f=85,afftdn=nf=-22,' : '';
      const ambGain = fx?.voiceoverPath ? 'volume=0.24' : 'volume=1.0';
      const padChain = extraHoldSec > 0 ? `,apad=whole_dur=${targetDurSec}` : '';
      filters.push(`[0:a]${denoiseChain}${ambGain},aresample=44100,aformat=channel_layouts=stereo${padChain}[abase]`);
      baseAudioLabel = '[abase]';
    }

    const mixInputs: string[] = [baseAudioLabel];
    if (fx?.voiceoverPath && fs.existsSync(fx.voiceoverPath)) {
      const voIdx = nextInputIdx++;
      args.push('-i', fx.voiceoverPath);
      filters.push(`[${voIdx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=1.0[voa]`);
      mixInputs.push('[voa]');
    }
    if (fx?.sfxPath && fs.existsSync(fx.sfxPath)) {
      const sfxIdx = nextInputIdx++;
      args.push('-i', fx.sfxPath);
      filters.push(`[${sfxIdx}:a]aresample=44100,aformat=channel_layouts=stereo,volume=0.30[sfxa]`);
      mixInputs.push('[sfxa]');
    }

    let finalAudioMap = baseAudioLabel;
    if (mixInputs.length > 1) {
      filters.push(`${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=1:normalize=0,alimiter=limit=0.95[amix_out]`);
      finalAudioMap = '[amix_out]';
    }

    args.push(
      '-filter_complex', filters.join(';'),
      '-map', '[v]',
      '-map', finalAudioMap,
      ...buildVideoCodecArgs(fx?.encoder ?? 'libx264', '20'),
      '-r', '30', '-vsync', 'cfr',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2',
      '-t', String(targetDurSec),
      outPath,
    );
    await runFfmpegCancellable(args, signal, (c) => { const h = this.activeExports.get(jobId); if (h) h.child = c; });
    return targetDurSec;
  }
}

/**
 * RULE-08: Builds ASS subtitle file placed strictly in WeChat Channels safe zone:
 * - Portrait 9:16: bottom 22%-32% height (MarginV ~ 460 on 1920h), MarginR ~ 170 (avoid right 15% buttons), wrap at 14 chars.
 * - Landscape 16:9: bottom 8%-15% height (MarginV ~ 105 on 1080h), centered, wrap at 22 chars.
 */
export function buildSafeZoneAss(
  items: Array<{ startSec: number; endSec: number; text: string }>,
  aspectRatio: '9:16' | '16:9',
  fancyTitles: Array<{ startSec: number; endSec: number; text: string; style: 'banner_yellow' | 'location_pill' | 'cinematic_top' }> = [],
  spotlights: Array<{ startSec: number; endSec: number; label: string; x: number; y: number }> = [],
): string {
  const playResX = aspectRatio === '9:16' ? 1080 : 1920;
  const playResY = aspectRatio === '9:16' ? 1920 : 1080;
  const fontSize = aspectRatio === '9:16' ? 54 : 46;
  const marginL = aspectRatio === '9:16' ? 64 : 120;
  const marginR = aspectRatio === '9:16' ? 180 : 120;
  const marginV = aspectRatio === '9:16' ? 460 : 108;
  const maxChars = aspectRatio === '9:16' ? 14 : 22;
  const fancyMarginV = aspectRatio === '9:16' ? 190 : 72;

  const formatAssTime = (sec: number): string => {
    const totalCs = Math.max(0, Math.round(sec * 100));
    const cs = totalCs % 100;
    const totalS = Math.floor(totalCs / 100);
    const s = totalS % 60;
    const m = Math.floor(totalS / 60) % 60;
    const h = Math.floor(totalS / 3600);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  };

  const escapeAssText = (raw: string): string =>
    raw.replace(/\r?\n/g, ' ').replace(/[{}]/g, '').trim();

  const wrapChinese = (raw: string, limit: number): string => {
    const cleaned = escapeAssText(raw);
    const lines: string[] = [];
    for (let i = 0; i < cleaned.length; i += limit) {
      lines.push(cleaned.slice(i, i + limit));
    }
    return lines.join('\\N');
  };

  const fontName = process.platform === 'darwin'
    ? 'PingFang SC'
    : process.platform === 'win32'
      ? 'Microsoft YaHei'
      : 'Noto Sans SC';

  // ASS colors use &HAABBGGRR format:
  // Yellow text/box: &H0022D3EE (warm amber-gold BGR), Dark ink: &H00181411, Deep teal box: &H206E760F
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playResX}
PlayResY: ${playResY}
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${fontName},${fontSize},&H00FFFFFF,&H00FFFFFF,&H00141414,&H80000000,-1,0,0,0,100,100,0,0,1,3,1,2,${marginL},${marginR},${marginV},1
Style: FancyYellow,${fontName},${aspectRatio === '9:16' ? 66 : 58},&H00181411,&H00181411,&H0018C9FA,&H0018C9FA,-1,0,0,0,100,100,2,0,3,14,0,8,64,64,${fancyMarginV},1
Style: FancyLocation,${fontName},${aspectRatio === '9:16' ? 48 : 44},&H00FFFFFF,&H00FFFFFF,&H20445510,&H20445510,-1,0,0,0,100,100,1,0,3,12,0,8,64,64,${fancyMarginV},1
Style: FancyCinematic,${fontName},${aspectRatio === '9:16' ? 72 : 64},&H006CE0FF,&H006CE0FF,&H00141414,&H90000000,-1,0,0,0,100,100,4,0,1,4,2,8,64,64,${fancyMarginV},1
Style: SpotlightTag,${fontName},${aspectRatio === '9:16' ? 42 : 38},&H00FFFFFF,&H00FFFFFF,&H28181411,&H28181411,-1,0,0,0,100,100,1,0,3,10,0,5,32,32,32,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`;

  const lines: string[] = [];
  for (const it of items) {
    lines.push(`Dialogue: 0,${formatAssTime(it.startSec)},${formatAssTime(it.endSec)},Default,,0,0,0,,${wrapChinese(it.text, maxChars)}`);
  }
  for (const ft of fancyTitles) {
    const styleName =
      ft.style === 'location_pill'
        ? 'FancyLocation'
        : ft.style === 'cinematic_top'
          ? 'FancyCinematic'
          : 'FancyYellow';
    const prefix = ft.style === 'location_pill' ? '📍 ' : '';
    lines.push(
      `Dialogue: 1,${formatAssTime(ft.startSec)},${formatAssTime(ft.endSec)},${styleName},,0,0,0,,{\\fad(180,180)}${prefix}${wrapChinese(ft.text, 12)}`,
    );
  }
  for (const sp of spotlights) {
    const px = Math.round(Math.min(0.88, Math.max(0.12, sp.x)) * playResX);
    const py = Math.round(Math.min(0.75, Math.max(0.16, sp.y)) * playResY);
    const tagY = Math.max(96, py - (aspectRatio === '9:16' ? 76 : 56));
    // Layer 2: glowing anchor dot at exact subject coordinates + pointer label directly above it
    lines.push(
      `Dialogue: 2,${formatAssTime(sp.startSec)},${formatAssTime(sp.endSec)},SpotlightTag,,0,0,0,,{\\an5\\pos(${px},${py})\\bord0\\shad0\\fs${aspectRatio === '9:16' ? 40 : 34}\\c&H0018C9FA&\\fad(150,150)}◉`,
    );
    lines.push(
      `Dialogue: 3,${formatAssTime(sp.startSec)},${formatAssTime(sp.endSec)},SpotlightTag,,0,0,0,,{\\an2\\pos(${px},${tagY})\\fad(150,150)}↓ ${escapeAssText(sp.label).slice(0, 14)}`,
    );
  }
  return `${header}\n${lines.join('\n')}\n`;
}

/**
 * RULE-10: Exact retention rate calculation separated by short (<=60s) vs long (>60s).
 * Base denominator = v1 initial script clip count (by originClipId, so in-clip deletions don't inflate count).
 */
export function computeAndRecordEvalMetrics(
  db: StudioDatabase,
  albumId: string,
  draftId: string,
  finalScript: ScriptContent,
  exportRelPath: string,
): EvalMetricRecord {
  const v1 = db.getVersionByNo(draftId, 1);
  const draftMeta = db.getDraftMeta(draftId);
  const initialClips: ScriptClip[] = v1?.content.clips ?? finalScript.clips;
  const totalBase = Math.max(1, initialClips.length);

  const finalByOrigin = new Map<string, ScriptClip>();
  for (const c of finalScript.clips) {
    finalByOrigin.set(c.originClipId || c.clipId, c);
  }

  let directRetained = 0;
  let altHits = 0;

  for (const initClip of initialClips) {
    const cur = finalByOrigin.get(initClip.originClipId || initClip.clipId);
    if (!cur) continue;
    if (cur.replacedViaAlternative) {
      altHits += 1;
      continue;
    }
    if (cur.replacedManually || cur.assetId !== initClip.assetId) {
      continue;
    }
    const initIn = initClip.initialSourceInMs ?? initClip.sourceInMs;
    const initOut = initClip.initialSourceOutMs ?? initClip.sourceOutMs;
    const initDur = initClip.initialDurationMs ?? Math.max(0, initOut - initIn);
    const curEffectiveDur = computeClipEffectiveDurationMs(cur);
    const trimDelta = Math.abs(cur.sourceInMs - initIn) + Math.abs(cur.sourceOutMs - initOut);
    const effectiveDurDelta = Math.abs(curEffectiveDur - initDur);
    const origLen = initClip.originalText.trim().length;
    const curLen = cur.editedText.trim().length;
    const textDropRatio = origLen > 0 ? Math.max(0, (origLen - curLen) / origLen) : 0;

    if (trimDelta <= 3000 && effectiveDurDelta <= 3000 && textDropRatio <= 0.30) {
      directRetained += 1;
    }
  }

  const totalDurSec = finalScript.clips.reduce((s, c) => s + computeClipEffectiveDurationMs(c), 0) / 1000;
  const draftTier: 'short' | 'long' = totalDurSec <= 60 ? 'short' : 'long';
  const directRetainRate = Number((directRetained / totalBase).toFixed(4));
  const altHitRate = Number((altHits / totalBase).toFixed(4));
  const activeEditSec = draftMeta?.activeEditSec ?? 0;

  // Lightweight deterministic preference update (zero LLM call)
  const prefs = db.getPreferences();
  prefs.preferredAspectRatio = finalScript.aspectRatio;
  prefs.preferredMusicMode = finalScript.musicMode;
  db.savePreferences(prefs);

  return db.insertEvalMetric({
    albumId,
    draftId,
    draftTier,
    directRetainRate,
    altHitRate,
    activeEditSec,
    exportPath: exportRelPath,
  });
}

/**
 * R05-02 (P1 optional): Generate lightweight Jianying Pro desktop draft_content.json.
 */
export function exportJianyingDraft(
  db: StudioDatabase,
  albumId: string,
  draftId: string,
  jianyingRootDir: string,
): { draftFolder: string; draftJsonPath: string; srtPath: string } {
  if (!jianyingRootDir.trim()) {
    throw new Error('尚未在设置中配置桌面版剪映专业版草稿目录');
  }
  const album = db.getAlbum(albumId);
  const latest = db.getLatestVersion(draftId);
  if (!album || !latest) throw new Error('专辑或剧本不存在');

  const rootsMap = new Map(db.listSourceRoots(albumId).map((r) => [r.id, r]));
  const assetsMap = new Map(db.listMediaAssets(albumId).map((a) => [a.id, a]));
  const folderName = `VlogDirector_${album.title.replace(/[^\u4e00-\u9fa5a-zA-Z0-9_-]/g, '_')}_${Date.now()}`;
  const draftFolder = path.join(path.resolve(jianyingRootDir), folderName);
  fs.mkdirSync(draftFolder, { recursive: true });

  const videos: Array<Record<string, unknown>> = [];
  const mainSegments: Array<Record<string, unknown>> = [];
  const brollSegments: Array<Record<string, unknown>> = [];
  const srtLines: string[] = [];

  let cursorUs = 0;
  latest.content.clips.forEach((clip, idx) => {
    const asset = assetsMap.get(clip.assetId);
    const root = asset ? rootsMap.get(asset.sourceRootId) : null;
    const masterPath = asset && root ? path.join(root.rootPath, asset.relPath) : '';
    const durMs = computeClipEffectiveDurationMs(clip);
    const durUs = durMs * 1000;
    const matId = crypto.randomUUID();

    videos.push({
      id: matId,
      path: masterPath,
      material_name: asset?.filename ?? clip.assetId,
      duration: (asset?.durationMs ?? durMs) * 1000,
      width: asset?.width ?? 1920,
      height: asset?.height ?? 1080,
      type: 'video',
    });

    const ranges = clip.keepRanges.length > 0
      ? clip.keepRanges
      : [{ startMs: clip.sourceInMs, endMs: clip.sourceOutMs }];

    for (const r of ranges) {
      const segDurUs = Math.max(300, r.endMs - r.startMs) * 1000;
      mainSegments.push({
        id: crypto.randomUUID(),
        material_id: matId,
        source_timerange: { start: r.startMs * 1000, duration: segDurUs },
        target_timerange: { start: cursorUs, duration: segDurUs },
        volume: clip.muteVideoOnly ? 0 : 1,
      });
      cursorUs += segDurUs;
    }
    const clipStartUs = cursorUs - durUs;

    for (const ov of clip.brollOverlays) {
      const ovAsset = assetsMap.get(ov.assetId);
      const ovRoot = ovAsset ? rootsMap.get(ovAsset.sourceRootId) : null;
      const ovPath = ovAsset && ovRoot ? path.join(ovRoot.rootPath, ovAsset.relPath) : '';
      const ovMatId = crypto.randomUUID();
      videos.push({
        id: ovMatId,
        path: ovPath,
        material_name: ovAsset?.filename ?? ov.assetId,
        duration: (ovAsset?.durationMs ?? ov.durationMs) * 1000,
        type: 'video',
      });
      brollSegments.push({
        id: crypto.randomUUID(),
        material_id: ovMatId,
        source_timerange: { start: ov.sourceInMs * 1000, duration: ov.durationMs * 1000 },
        target_timerange: { start: clipStartUs + ov.offsetMs * 1000, duration: ov.durationMs * 1000 },
        volume: 0,
      });
    }

    const srtText = clip.narrationText.trim() || clip.editedText.trim();
    if (srtText) {
      const toSrt = (ms: number): string => {
        const s = Math.floor(ms / 1000);
        const rem = ms % 1000;
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const sec = s % 60;
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
      };
      srtLines.push(`${idx + 1}\n${toSrt(clipStartUs / 1000)} --> ${toSrt(cursorUs / 1000)}\n${srtText}\n`);
    }
  });

  const draftContent = {
    version: 360000,
    canvas_config: {
      width: latest.content.aspectRatio === '9:16' ? 1080 : 1920,
      height: latest.content.aspectRatio === '9:16' ? 1920 : 1080,
      ratio: latest.content.aspectRatio,
    },
    duration: cursorUs,
    materials: { videos, audios: [], texts: [] },
    tracks: [
      { id: crypto.randomUUID(), type: 'video', segments: mainSegments },
      ...(brollSegments.length > 0 ? [{ id: crypto.randomUUID(), type: 'video', segments: brollSegments }] : []),
    ],
    note: '由旅拍 AI 导演生成的桌面剪映专业版基础交接草稿（含主轨、B-roll轨与同目录字幕.srt）',
  };

  const draftJsonPath = path.join(draftFolder, 'draft_content.json');
  const srtPath = path.join(draftFolder, 'subtitles.srt');
  fs.writeFileSync(draftJsonPath, JSON.stringify(draftContent, null, 2), 'utf8');
  fs.writeFileSync(srtPath, srtLines.join('\n'), 'utf8');
  return { draftFolder, draftJsonPath, srtPath };
}

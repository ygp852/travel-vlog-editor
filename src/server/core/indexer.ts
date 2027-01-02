import fs from 'node:fs';
import path from 'node:path';
import type { AppConfigManager } from '../config.js';
import type { StudioDatabase } from '../db.js';
import { AiApiError, analyzeMultiKeyframesBase64, estimateIndexingCost, transcribeAudioDirect, type MultiFrameInput } from './ai.js';
import { computeFileFingerprint, scanSourceDirectory } from './fingerprint.js';
import {
  copyLrfAsProxy,
  detectPhysicalQuality,
  extractAudioMp3,
  extractKeyframeJpg,
  generateProxy480p,
  probeVideo,
  validateLrfCompanion,
} from './media.js';

export interface ScanImportResult {
  addedCount: number;
  skippedDuplicates: number;
  failedFiles: Array<{ filename: string; reason: string }>;
}

/**
 * Scan a source root folder, probe metadata, compute content fingerprints, and insert new assets.
 * Strictly read-only on source files (RULE-02).
 */
export async function scanAndImportSourceRoot(
  db: StudioDatabase,
  albumId: string,
  sourceRootId: string,
): Promise<ScanImportResult> {
  const root = db.getSourceRoot(sourceRootId);
  if (!root) throw new Error('源目录不存在');
  const scanned = scanSourceDirectory(root.rootPath);

  let addedCount = 0;
  let skippedDuplicates = 0;
  const failedFiles: Array<{ filename: string; reason: string }> = [];

  for (const file of scanned) {
    try {
      const info = await probeVideo(file.absPath);
      const fingerprint = computeFileFingerprint(file.absPath, info.durationMs);
      const capturedAt = info.creationTime ?? file.mtimeIso;
      const { inserted } = db.upsertMediaAsset({
        albumId,
        sourceRootId,
        relPath: file.relPath,
        filename: file.filename,
        fileSize: file.fileSize,
        durationMs: info.durationMs,
        contentFingerprint: fingerprint,
        fps: info.fps,
        width: info.width,
        height: info.height,
        capturedAt,
        indexStatus: 'pending',
      });
      if (inserted) addedCount += 1;
      else skippedDuplicates += 1;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failedFiles.push({ filename: file.filename, reason });
      // Record damaged file as failed asset so partial_ready & retry-failed work cleanly
      const damagedFp = `damaged-${file.filename}-${file.fileSize}`;
      db.upsertMediaAsset({
        albumId,
        sourceRootId,
        relPath: file.relPath,
        filename: file.filename,
        fileSize: file.fileSize,
        durationMs: 0,
        contentFingerprint: damagedFp,
        fps: 30,
        width: 0,
        height: 0,
        capturedAt: file.mtimeIso,
        indexStatus: 'failed',
        errorMsg: reason,
      });
    }
  }
  return { addedCount, skippedDuplicates, failedFiles };
}

/**
 * Rebind a source root to a new directory path with mandatory content fingerprint verification (RULE-01).
 */
export async function rebindSourceRootPath(
  db: StudioDatabase,
  sourceRootId: string,
  newRootPath: string,
): Promise<{ ok: true; reboundCount: number } | { ok: false; conflicts: Array<{ filename: string; reason: string }> }> {
  const root = db.getSourceRoot(sourceRootId);
  if (!root) throw new Error('源目录记录不存在');
  const resolved = path.resolve(newRootPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`目标目录不存在：${resolved}`);
  }

  const assets = db.listMediaAssets(root.albumId).filter((a) => a.sourceRootId === sourceRootId && a.indexStatus !== 'failed');
  const conflicts: Array<{ filename: string; reason: string }> = [];

  for (const a of assets) {
    const candidatePath = path.join(resolved, a.relPath);
    if (!fs.existsSync(candidatePath)) {
      conflicts.push({ filename: a.filename, reason: '目标目录缺少该文件' });
      continue;
    }
    try {
      const info = await probeVideo(candidatePath);
      const fp = computeFileFingerprint(candidatePath, info.durationMs);
      if (fp !== a.contentFingerprint) {
        conflicts.push({
          filename: a.filename,
          reason: '内容指纹不匹配（可能为重名的另一批素材，已拒绝静默绑定）',
        });
      }
    } catch {
      conflicts.push({ filename: a.filename, reason: '文件损坏或无法探测' });
    }
  }

  if (conflicts.length > 0) {
    return { ok: false, conflicts };
  }

  db.updateSourceRootPath(sourceRootId, resolved);
  return { ok: true, reboundCount: assets.length };
}

/**
 * Runs asynchronous two-track indexing job with:
 * - Concurrency mutex (RULE-05)
 * - Cost/Duration circuit breaker (RULE-04)
 * - DJI .LRF audio/duration verification & fallback (RULE-03)
 * - Local zero-cost black/shaky quality filter
 * - Per-asset checkpointing for resume & partial_ready
 */
export async function startAlbumIndexingJob(
  db: StudioDatabase,
  config: AppConfigManager,
  albumId: string,
  options: { confirmCost?: boolean; retryFailedOnly?: boolean; reanalyzeVisuals?: boolean; simulatedDurationSec?: number } = {},
): Promise<
  | { status: 'confirmation_required'; estimate: ReturnType<typeof estimateIndexingCost> }
  | { status: 'already_running'; job: ReturnType<StudioDatabase['getJob']> }
  | { status: 'started'; jobId: string }
> {
  const secrets = config.getSecrets();
  if (!secrets.multimodalApiKey || !secrets.multimodalVerified) {
    throw new Error('请先在「连接与目录设置」配置并测通多模态听看 API Key');
  }

  const allAssets = db.listMediaAssets(albumId);
  const targets = options.reanalyzeVisuals
    ? allAssets.filter((a) => a.qualityFlag === 'ok' || a.rescuedByUser)
    : options.retryFailedOnly
      ? allAssets.filter((a) => a.indexStatus === 'failed')
      : allAssets.filter((a) => a.indexStatus !== 'done');

  if (targets.length === 0) {
    throw new Error('当前没有待建库的素材');
  }

  // Cost / Duration circuit breaker (RULE-04)
  const estimateInput = options.simulatedDurationSec
    ? [{ durationMs: options.simulatedDurationSec * 1000, qualityFlag: 'ok', indexStatus: 'pending' }]
    : targets;
  const estimate = estimateIndexingCost(estimateInput, secrets);
  if (estimate.requiresConfirmation && !options.confirmCost) {
    return { status: 'confirmation_required', estimate };
  }

  const started = db.tryStartJob({
    albumId,
    type: 'index',
    totalItems: targets.length,
    estimatedCostCny: estimate.estimatedCostCny,
    stage: '本地代理生成与物理质量初筛中',
  });
  if (!started.started) {
    return { status: 'already_running', job: started.existing };
  }

  const jobId = started.job.id;
  db.updateAlbumStatus(albumId, 'indexing');

  // Fire async pipeline
  void runIndexPipeline(db, config, albumId, jobId, targets, estimate.estimatedCostCny, Boolean(options.reanalyzeVisuals));
  return { status: 'started', jobId };
}

async function runIndexPipeline(
  db: StudioDatabase,
  config: AppConfigManager,
  albumId: string,
  jobId: string,
  targets: ReturnType<StudioDatabase['listMediaAssets']>,
  estimatedCostCny: number,
  reanalyzeVisuals = false,
): Promise<void> {
  const dataDir = config.getDataDir();
  const secrets = config.getSecrets();
  const rootsMap = new Map(db.listSourceRoots(albumId).map((r) => [r.id, r]));

  let completed = 0;
  let failedCount = 0;

  for (const asset of targets) {
    const latestJob = db.getJob(jobId);
    if (!latestJob || latestJob.status === 'cancelled' || latestJob.status === 'paused') {
      return;
    }

    const root = rootsMap.get(asset.sourceRootId);
    if (!root) {
      db.updateMediaAsset(asset.id, { indexStatus: 'failed', errorMsg: '关联源目录不存在' });
      failedCount += 1;
      completed += 1;
      continue;
    }

    const masterAbs = path.join(root.rootPath, asset.relPath);
    if (!fs.existsSync(masterAbs) || asset.durationMs <= 0) {
      db.updateMediaAsset(asset.id, { indexStatus: 'failed', errorMsg: asset.errorMsg || '原片不可读或已损坏' });
      failedCount += 1;
      completed += 1;
      db.updateJob(jobId, {
        completedItems: completed,
        progress: Math.round((completed / targets.length) * 100),
      });
      continue;
    }

    try {
      db.updateJob(jobId, { stage: `处理 ${asset.filename}（${completed + 1}/${targets.length}）` });

      const proxyRel = asset.proxyRelPath || `proxies/${albumId}/${asset.id}.mp4`;
      const proxyAbs = path.join(dataDir, proxyRel);
      const audioRel = asset.audioRelPath || `proxies/${albumId}/${asset.id}.mp3`;
      const audioAbs = path.join(dataDir, audioRel);

      // Fast-path for "深度重扫多帧": reuse existing 480p proxy & ASR transcript, jump straight to Step 4 multi-frame VL!
      const skipProxyAndAsr = reanalyzeVisuals && fs.existsSync(proxyAbs) && fs.statSync(proxyAbs).size > 1024;
      if (!skipProxyAndAsr) {
        // 1. Check companion .LRF (RULE-03)
        const masterDir = path.dirname(masterAbs);
        const base = path.basename(masterAbs, path.extname(masterAbs)).toLowerCase();
        let lrfPath: string | null = null;
        for (const entry of fs.readdirSync(masterDir)) {
          if (path.extname(entry).toLowerCase() === '.lrf' && path.basename(entry, path.extname(entry)).toLowerCase() === base) {
            lrfPath = path.join(masterDir, entry);
            break;
          }
        }

        const masterInfo = await probeVideo(masterAbs);
        let lrfStatus: 'reused' | 'fallback_audio' | 'fallback_proxy' | 'none' = 'none';
        let audioSource = masterAbs;

        if (lrfPath) {
          const lrfCheck = await validateLrfCompanion(masterInfo, lrfPath);
          if (lrfCheck.usable) {
            await copyLrfAsProxy(lrfPath, proxyAbs);
            lrfStatus = 'reused';
            audioSource = proxyAbs;
          } else if (lrfCheck.lrfInfo && !lrfCheck.lrfInfo.hasAudio) {
            await copyLrfAsProxy(lrfPath, proxyAbs);
            lrfStatus = 'fallback_audio';
            audioSource = masterAbs;
          } else {
            await generateProxy480p(masterAbs, proxyAbs);
            lrfStatus = 'fallback_proxy';
            audioSource = masterAbs;
          }
        } else {
          await generateProxy480p(masterAbs, proxyAbs);
          lrfStatus = 'none';
          audioSource = masterAbs;
        }

        // 2. Local physical quality pre-filter (zero API cost)
        const qualityFlag = asset.rescuedByUser ? 'ok' : await detectPhysicalQuality(proxyAbs, asset.durationMs);
        const hasExtractedAudio = masterInfo.hasAudio ? await extractAudioMp3(audioSource, audioAbs) : false;

        db.updateMediaAsset(asset.id, {
          proxyRelPath: proxyRel,
          audioRelPath: hasExtractedAudio ? audioRel : null,
          lrfStatus,
          qualityFlag,
        });

        if (qualityFlag !== 'ok') {
          // Rejected bad clip: do NOT spend cloud vision/ASR quota!
          db.updateMediaAsset(asset.id, { indexStatus: 'done', errorMsg: null });
          completed += 1;
          db.updateJob(jobId, {
            completedItems: completed,
            progress: Math.round((completed / targets.length) * 100),
          });
          continue;
        }

        // 3. A-roll ASR (direct audio upload)
        if (hasExtractedAudio) {
          const asrSegments = await transcribeAudioDirect(audioAbs, asset.durationMs, secrets);
          db.replaceTranscriptSegments(
            asset.id,
            asrSegments.map((s) => ({
              startMs: s.startMs,
              endMs: s.endMs,
              text: s.text,
              wordsJson: JSON.stringify(s.words),
              isSilence: s.isSilence,
            })),
          );
        }
      }

      // 4. V2 Dense multi-frame Keyframe & Vision tagging (3-8 frames per clip for real action-level editing)
      const durMs = Math.max(1000, asset.durationMs);
      const frameCount = durMs < 5000 ? 2 : Math.min(8, Math.max(3, Math.round(durMs / 3500)));
      const segDurMs = Math.floor(durMs / frameCount);
      const sampledFrames: MultiFrameInput[] = [];
      for (let fIdx = 0; fIdx < frameCount; fIdx++) {
        const segStart = fIdx * segDurMs;
        const segEnd = fIdx === frameCount - 1 ? durMs : (fIdx + 1) * segDurMs;
        const sampleMs = Math.min(Math.max(200, Math.round((segStart + segEnd) / 2)), Math.max(200, durMs - 200));
        const kfRel = `keyframes/${albumId}/${asset.id}_${fIdx}.jpg`;
        const kfAbs = path.join(dataDir, kfRel);
        const ok = await extractKeyframeJpg(proxyAbs, sampleMs, kfAbs);
        if (ok) {
          sampledFrames.push({
            startMs: segStart,
            endMs: segEnd,
            sampleMs,
            jpgPath: kfAbs,
            keyframeRelPath: kfRel,
          });
        }
      }
      if (sampledFrames.length > 0) {
        const tags = await analyzeMultiKeyframesBase64(sampledFrames, asset.filename, secrets);
        db.replaceVisualSegments(
          asset.id,
          tags.map((tag) => ({
            startMs: tag.startMs,
            endMs: tag.endMs,
            description: tag.description,
            sceneType: tag.sceneType,
            subject: tag.subject,
            aestheticTier: tag.aestheticTier,
            hasFace: tag.hasFace,
            faceCenterX: tag.faceCenterX,
            faceCenterY: tag.faceCenterY,
            keyframeRelPath: tag.keyframeRelPath,
          })),
        );
      }

      db.updateMediaAsset(asset.id, { indexStatus: 'done', errorMsg: null });
    } catch (err) {
      if (err instanceof AiApiError && (err.statusCode === 401 || err.statusCode === 429)) {
        // RULE-09: Immediately abort remaining queue on auth failure or quota/rate limit
        db.updateMediaAsset(asset.id, { indexStatus: 'failed', errorMsg: err.message });
        db.updateJob(jobId, {
          status: 'failed',
          stage: '外部 AI 鉴权或额度异常，已中止队列',
          errorMsg: err.message,
          completedItems: completed,
        });
        db.updateAlbumStatus(albumId, 'partial_ready');
        return;
      }
      failedCount += 1;
      db.updateMediaAsset(asset.id, {
        indexStatus: 'failed',
        errorMsg: err instanceof Error ? err.message : String(err),
      });
    }

    completed += 1;
    db.updateJob(jobId, {
      completedItems: completed,
      progress: Math.round((completed / targets.length) * 100),
    });
  }

  db.addCostLog({
    albumId,
    operation: '双轨智能建库',
    provider: secrets.multimodalProvider,
    estimatedCostCny,
    note: `处理 ${targets.length} 条素材（失败 ${failedCount} 条）`,
  });

  const allAfter = db.listMediaAssets(albumId);
  const anyFailed = allAfter.some((a) => a.indexStatus === 'failed');
  const anyDone = allAfter.some((a) => a.indexStatus === 'done');
  const finalAlbumStatus = anyFailed && anyDone ? 'partial_ready' : anyDone ? 'ready' : 'empty';
  db.updateAlbumStatus(albumId, finalAlbumStatus);
  db.updateJob(jobId, {
    status: 'completed',
    stage: anyFailed ? `建库完成（${failedCount} 条失败，可忽略继续或重试）` : '双轨场记建库完成',
    progress: 100,
    completedItems: targets.length,
  });
}

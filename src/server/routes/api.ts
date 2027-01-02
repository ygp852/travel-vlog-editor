import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AspectRatioSchema,
  CleanPaceSchema,
  MusicModeSchema,
  NarratorVoiceSchema,
  ScriptContentSchema,
} from '../../shared/schema.js';
import type { AppConfigManager } from '../config.js';
import type { StudioDatabase } from '../db.js';
import { isLoopbackIp, LanAuthGuard, redactSecrets } from '../security.js';
import { testDirectorConnection, testMultimodalConnection } from '../core/ai.js';
import {
  chatWithDirector,
  generateInitialScript,
  reviseScriptWithInstruction,
  syncBrollOverlaysWithKeepRanges,
} from '../core/director.js';
import { exportJianyingDraft, ExportManager } from '../core/exporter.js';
import { rebindSourceRootPath, scanAndImportSourceRoot, startAlbumIndexingJob } from '../core/indexer.js';
import { checkMediaEngineReady } from '../core/media.js';
import {
  downloadAllowedFreeTrack,
  ensureTrackFile,
  listAllMusicTracks,
  saveUploadedAudioTrack,
  searchFreeMusicCatalog,
} from '../core/music.js';
import {
  NARRATOR_VOICES,
  saveUserVoiceoverRecording,
  synthesizeBailianVoiceover,
} from '../core/voiceover.js';

export interface ServerRuntimeContext {
  config: AppConfigManager;
  getDb: () => StudioDatabase;
  switchDataDir: (newDir: string) => void;
  onLanToggle?: (enabled: boolean) => Promise<void>;
  projectRoot?: string;
  onSelfRestart?: () => Promise<void>;
  authGuard: LanAuthGuard;
  exportManager: ExportManager;
}

const execFileAsync = promisify(execFile);
const SERVER_BOOT_ID = crypto.randomBytes(6).toString('hex');

function isSafePathSegment(seg: string): boolean {
  return seg.length > 0 && !seg.includes('/') && !seg.includes('\\') && !seg.includes('..') && !seg.includes('\0');
}

function getClientIp(c: { req: { header: (name: string) => string | undefined }; env: unknown }): string {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  const socketIp = incoming?.socket?.remoteAddress ?? '';
  if (process.env.ALLOW_TEST_IP_HEADER === '1' && isLoopbackIp(socketIp)) {
    const testIp = c.req.header('x-test-remote-ip');
    if (testIp) return testIp;
  }
  return socketIp;
}

export function createApiApp(ctx: ServerRuntimeContext): Hono {
  const app = new Hono();

  // Global error redaction so API keys never leak into HTTP errors (RULE-09)
  app.onError((err, c) => {
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), ctx.config.getRawSecretValues());
    return c.json({ ok: false, error: safeMsg }, 500);
  });

  // ---- Health & Auth endpoints (accessible without LAN cookie) ----
  app.get('/api/health', async (c) => {
    const db = ctx.getDb();
    const ff = await checkMediaEngineReady();
    return c.json({
      ok: ff.ready && db.isWalEnabled(),
      bootId: SERVER_BOOT_ID,
      sqliteWal: db.isWalEnabled(),
      ffmpegReady: ff.ready,
      ffmpegVersion: ff.version,
      dataDir: ctx.config.getDataDir(),
      lanEnabled: ctx.config.getSecrets().lanEnabled,
    });
  });

  app.get('/api/auth/status', (c) => {
    const lanEnabled = ctx.config.getSecrets().lanEnabled;
    const ip = getClientIp(c);
    const cookie = getCookie(c, 'vlog_lan_session');
    const requireAuth = lanEnabled && !isLoopbackIp(ip);
    const authenticated = !requireAuth || ctx.authGuard.verifySession(cookie);
    return c.json({ requireAuth, authenticated, isLoopback: isLoopbackIp(ip) });
  });

  app.post('/api/auth/login', async (c) => {
    const ip = getClientIp(c);
    const lock = ctx.authGuard.checkLocked(ip);
    if (lock.locked) {
      return c.json({ ok: false, error: `口令连续输错次数过多，请 ${lock.retryAfterSec} 秒后重试` }, 429);
    }
    const body = (await c.req.json().catch(() => ({}))) as { passcode?: string };
    const passcode = String(body.passcode ?? '').trim();
    if (!ctx.config.verifyLanPasscode(passcode)) {
      const fail = ctx.authGuard.recordFailure(ip);
      if (fail.locked) {
        return c.json({ ok: false, error: '口令连续错误 5 次，已锁定 5 分钟' }, 429);
      }
      return c.json({ ok: false, error: `访问口令不正确，还可尝试 ${fail.remaining} 次` }, 401);
    }
    ctx.authGuard.clearFailures(ip);
    const token = ctx.authGuard.createSession();
    setCookie(c, 'vlog_lan_session', token, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 24 * 60 * 60,
    });
    return c.json({ ok: true });
  });

  // ---- LAN Passcode Auth Guard covering ALL /api/* and /media/* (RULE-09) ----
  app.use('/api/*', async (c, next) => {
    const reqPath = c.req.path;
    if (reqPath === '/api/health' || reqPath.startsWith('/api/auth/')) {
      await next();
      return;
    }
    const secrets = ctx.config.getSecrets();
    const ip = getClientIp(c);
    if (secrets.lanEnabled && !isLoopbackIp(ip)) {
      const token = getCookie(c, 'vlog_lan_session');
      if (!ctx.authGuard.verifySession(token)) {
        return c.json({ ok: false, error: '需要输入局域网访问口令' }, 401);
      }
    }
    await next();
  });

  app.use('/media/*', async (c, next) => {
    const secrets = ctx.config.getSecrets();
    const ip = getClientIp(c);
    if (secrets.lanEnabled && !isLoopbackIp(ip)) {
      const token = getCookie(c, 'vlog_lan_session');
      if (!ctx.authGuard.verifySession(token)) {
        return c.json({ ok: false, error: '访问媒体流需要输入局域网访问口令' }, 401);
      }
    }
    await next();
  });

  // ---- Settings & Onboarding (F01) ----
  app.get('/api/settings', (c) => {
    const db = ctx.getDb();
    return c.json({
      settings: ctx.config.toSafeView(),
      preferences: db.getPreferences(),
      costLogs: db.listRecentCostLogs(10),
      musicTracks: listAllMusicTracks(ctx.config.getDataDir()),
    });
  });

  app.put('/api/settings', async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    if (typeof body.dataDir === 'string' && body.dataDir.trim() && path.resolve(body.dataDir) !== ctx.config.getDataDir()) {
      ctx.switchDataDir(body.dataDir.trim());
    }

    const prevLan = ctx.config.getSecrets().lanEnabled;
    const wantsLan = typeof body.lanEnabled === 'boolean' ? body.lanEnabled : prevLan;
    const incomingPasscode = typeof body.lanPasscode === 'string' ? body.lanPasscode.trim() : '';
    if (incomingPasscode.length > 0 && incomingPasscode.length < 4) {
      return c.json({ ok: false, error: '访问口令至少需要 4 位字符' }, 400);
    }
    const hasPasscode = ctx.config.getSecrets().lanPasscodeHash.length > 0 || incomingPasscode.length >= 4;
    if (wantsLan && !hasPasscode) {
      return c.json({ ok: false, error: '开启同 Wi-Fi 手机访问前，必须设置至少 4 位的访问口令' }, 400);
    }

    ctx.config.updateSecrets({
      directorProvider: body.directorProvider === 'custom' ? 'custom' : body.directorProvider === 'deepseek' ? 'deepseek' : undefined,
      directorApiKey: typeof body.directorApiKey === 'string' ? body.directorApiKey : undefined,
      directorBaseUrl: typeof body.directorBaseUrl === 'string' ? body.directorBaseUrl : undefined,
      directorModel: typeof body.directorModel === 'string' ? body.directorModel : undefined,
      multimodalProvider:
        body.multimodalProvider === 'dashscope' || body.multimodalProvider === 'doubao' || body.multimodalProvider === 'custom'
          ? body.multimodalProvider
          : undefined,
      multimodalApiKey: typeof body.multimodalApiKey === 'string' ? body.multimodalApiKey : undefined,
      multimodalBaseUrl: typeof body.multimodalBaseUrl === 'string' ? body.multimodalBaseUrl : undefined,
      multimodalAsrModel: typeof body.multimodalAsrModel === 'string' ? body.multimodalAsrModel : undefined,
      multimodalVlModel: typeof body.multimodalVlModel === 'string' ? body.multimodalVlModel : undefined,
      localAsrFallback: typeof body.localAsrFallback === 'boolean' ? body.localAsrFallback : undefined,
      costAlertThresholdCny: typeof body.costAlertThresholdCny === 'number' ? body.costAlertThresholdCny : undefined,
      lanEnabled: typeof body.lanEnabled === 'boolean' ? body.lanEnabled : undefined,
      lanPasscode: incomingPasscode || undefined,
      jianyingDraftDir: typeof body.jianyingDraftDir === 'string' ? body.jianyingDraftDir : undefined,
    });

    // RULE-09: Revoke all active LAN sessions whenever passcode changes or LAN is disabled
    if (incomingPasscode.length > 0 || (prevLan && !wantsLan)) {
      ctx.authGuard.revokeAll();
    }

    if (wantsLan !== prevLan && ctx.onLanToggle) {
      c.header('Connection', 'close');
      const toggleFn = ctx.onLanToggle;
      setTimeout(() => {
        void toggleFn(wantsLan);
      }, 30);
    }

    return c.json({ ok: true, settings: ctx.config.toSafeView() });
  });

  app.post('/api/settings/test-connection', async (c) => {
    const body = (await c.req.json()) as {
      target: 'director' | 'multimodal';
      apiKey?: string;
      baseUrl?: string;
      model?: string;
      provider?: string;
    };
    // Atomically save draft credentials before probing
    if (body.target === 'director') {
      ctx.config.updateSecrets({
        directorProvider: body.provider === 'custom' ? 'custom' : 'deepseek',
        directorApiKey: body.apiKey,
        directorBaseUrl: body.baseUrl,
        directorModel: body.model,
      });
      const res = await testDirectorConnection(ctx.config.getSecrets());
      ctx.config.updateSecrets({ directorVerified: res.ok });
      return c.json({ ...res, settings: ctx.config.toSafeView() }, res.ok ? 200 : 400);
    }

    ctx.config.updateSecrets({
      multimodalProvider:
        body.provider === 'doubao' || body.provider === 'custom' ? body.provider : 'dashscope',
      multimodalApiKey: body.apiKey,
      multimodalBaseUrl: body.baseUrl,
      multimodalVlModel: body.model,
    });
    const res = await testMultimodalConnection(ctx.config.getSecrets());
    ctx.config.updateSecrets({
      multimodalVerified: res.ok,
      multimodalVlModel: res.resolvedModel,
    });
    return c.json({ ...res, settings: ctx.config.toSafeView() }, res.ok ? 200 : 400);
  });

  app.post('/api/settings/preferences/clear', (c) => {
    const prefs = ctx.getDb().clearPreferences();
    return c.json({ ok: true, preferences: prefs });
  });

  // ---- One-Click In-Browser Self-Update (protected by /api/* auth guard) ----
  let updateInProgress = false;
  app.post('/api/system/self-update', async (c) => {
    if (updateInProgress) {
      return c.json({ ok: false, error: '正在更新中，请稍候几秒…' }, 409);
    }
    const rootDir = ctx.projectRoot;
    if (!rootDir || !fs.existsSync(path.join(rootDir, '.git'))) {
      return c.json({ ok: false, error: '当前目录未绑定 Git 仓库，无法自动更新' }, 400);
    }
    updateInProgress = true;
    try {
      const runGit = (args: string[]) =>
        execFileAsync('git', args, { cwd: rootDir, timeout: 30000 });
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const npmEnv = {
        ...process.env,
        FFMPEG_BINARIES_URL: process.env.FFMPEG_BINARIES_URL || 'https://cdn.npmmirror.com/binaries/ffmpeg-static',
        npm_config_better_sqlite3_binary_host_mirror:
          process.env.npm_config_better_sqlite3_binary_host_mirror || 'https://cdn.npmmirror.com/binaries/better-sqlite3',
      };

      await runGit(['fetch', 'origin', 'master']);
      const localSha = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();
      const remoteSha = (await runGit(['rev-parse', 'origin/master'])).stdout.trim();

      if (localSha === remoteSha) {
        return c.json({
          ok: true,
          updated: false,
          restarting: false,
          commit: localSha.slice(0, 7),
          message: `已经是最新版本（${localSha.slice(0, 7)}），无需更新！`,
        });
      }

      const changedFiles = (await runGit(['diff', '--name-only', 'HEAD', 'origin/master'])).stdout;
      // Avoid pull failure if local npm previously auto-touched package-lock.json
      const localDirty = (await runGit(['diff', '--name-only'])).stdout.trim().split('\n').filter(Boolean);
      if (localDirty.length === 1 && localDirty[0] === 'package-lock.json') {
        await runGit(['checkout', '--', 'package-lock.json']);
      }
      await runGit(['pull', '--ff-only', 'origin', 'master']);

      if (changedFiles.includes('package.json')) {
        await execFileAsync(
          npmBin,
          ['install', '--no-audit', '--no-fund', '--registry=https://registry.npmmirror.com'],
          { cwd: rootDir, env: npmEnv, timeout: 180000 },
        );
      }

      await execFileAsync(npmBin, ['run', 'build'], { cwd: rootDir, env: npmEnv, timeout: 120000 });
      const newCommit = (await runGit(['rev-parse', '--short', 'HEAD'])).stdout.trim();

      const willRestart = Boolean(ctx.onSelfRestart);
      if (ctx.onSelfRestart) {
        c.header('Connection', 'close');
        const restartFn = ctx.onSelfRestart;
        setTimeout(() => {
          void restartFn();
        }, 250);
      }

      return c.json({
        ok: true,
        updated: true,
        restarting: willRestart,
        commit: newCommit,
        message: willRestart
          ? `已更新到最新版（${newCommit}），正在自动重启并刷新页面…`
          : `已更新到最新版（${newCommit}）`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: `更新失败：${msg.slice(0, 180)}` }, 500);
    } finally {
      updateInProgress = false;
    }
  });

  // ---- Albums (F02) ----
  app.get('/api/albums', (c) => {
    return c.json({ albums: ctx.getDb().listAlbums() });
  });

  app.post('/api/albums', async (c) => {
    const body = (await c.req.json()) as { title?: string };
    const title = String(body.title ?? '').trim();
    if (!title) return c.json({ ok: false, error: '请输入专辑名称' }, 400);
    const album = ctx.getDb().createAlbum(title, false);
    return c.json({ ok: true, album }, 201);
  });

  app.delete('/api/albums/samples', (c) => {
    const removed = ctx.getDb().deleteSampleAlbums();
    return c.json({ ok: true, removed });
  });

  app.get('/api/albums/:id', (c) => {
    const db = ctx.getDb();
    const albumId = c.req.param('id');
    const album = db.getAlbum(albumId);
    if (!album) return c.json({ ok: false, error: '专辑不存在' }, 404);
    return c.json({
      album,
      sourceRoots: db.listSourceRoots(albumId),
      assets: db.listMediaAssets(albumId),
      drafts: db.listDrafts(albumId),
      latestIndexJob: db.getLatestJob(albumId, 'index'),
      latestExportJob: db.getLatestJob(albumId, 'export'),
      evalMetrics: db.listEvalMetrics(albumId),
    });
  });

  app.delete('/api/albums/:id', (c) => {
    const db = ctx.getDb();
    const albumId = c.req.param('id');
    if (!/^[a-zA-Z0-9_-]+$/.test(albumId) || !isSafePathSegment(albumId)) {
      return c.json({ ok: false, error: '非法的专辑 ID' }, 400);
    }
    if (!db.getAlbum(albumId)) {
      return c.json({ ok: false, error: '专辑不存在' }, 404);
    }
    // RULE-02: Only delete system-generated proxy/keyframe caches & DB records; NEVER touch source files!
    db.deleteAlbum(albumId);
    for (const sub of ['proxies', 'keyframes'] as const) {
      const subRoot = path.resolve(ctx.config.getDataDir(), sub);
      const target = path.resolve(subRoot, albumId);
      if (target.startsWith(subRoot + path.sep) && fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
    return c.json({ ok: true });
  });

  // ---- Source Roots & Import Scan (F02 / RULE-01, RULE-02) ----
  app.post('/api/albums/:id/source-roots', async (c) => {
    const db = ctx.getDb();
    const albumId = c.req.param('id');
    if (!db.getAlbum(albumId)) return c.json({ ok: false, error: '专辑不存在' }, 404);
    const body = (await c.req.json()) as { label?: string; rootPath?: string; deviceHint?: 'dji' | 'phone' | 'mixed' };
    const rootPath = String(body.rootPath ?? '').trim();
    if (!rootPath || !fs.existsSync(path.resolve(rootPath))) {
      return c.json({ ok: false, error: `目录不存在或无法访问：${rootPath}` }, 400);
    }
    const root = db.addSourceRoot(albumId, body.label || path.basename(rootPath), path.resolve(rootPath), body.deviceHint ?? 'mixed');
    const scan = await scanAndImportSourceRoot(db, albumId, root.id);
    return c.json({ ok: true, sourceRoot: root, scan }, 201);
  });

  app.post('/api/albums/:id/source-roots/:rootId/rescan', async (c) => {
    const db = ctx.getDb();
    const albumId = c.req.param('id');
    const rootId = c.req.param('rootId');
    const scan = await scanAndImportSourceRoot(db, albumId, rootId);
    return c.json({ ok: true, scan });
  });

  app.put('/api/source-roots/:rootId/clock-offset', async (c) => {
    const rootId = c.req.param('rootId');
    const body = (await c.req.json()) as { clockOffsetSec?: number };
    ctx.getDb().updateSourceRootClockOffset(rootId, Number(body.clockOffsetSec ?? 0));
    return c.json({ ok: true, sourceRoot: ctx.getDb().getSourceRoot(rootId) });
  });

  app.post('/api/source-roots/:rootId/rebind', async (c) => {
    const rootId = c.req.param('rootId');
    const body = (await c.req.json()) as { newRootPath?: string };
    const newRootPath = String(body.newRootPath ?? '').trim();
    const res = await rebindSourceRootPath(ctx.getDb(), rootId, newRootPath);
    if (!res.ok) {
      return c.json({ ok: false, error: '内容指纹核验失败，存在重名或内容不一致文件，已拒绝静默绑定', conflicts: res.conflicts }, 409);
    }
    return c.json({ ok: true, reboundCount: res.reboundCount, sourceRoot: ctx.getDb().getSourceRoot(rootId) });
  });

  // ---- Asset Rescue & Indexing (F02 / RULE-03, RULE-04, RULE-05) ----
  app.post('/api/assets/:assetId/rescue', (c) => {
    const assetId = c.req.param('assetId');
    ctx.getDb().updateMediaAsset(assetId, { rescuedByUser: true, qualityFlag: 'ok', indexStatus: 'pending' });
    return c.json({ ok: true, asset: ctx.getDb().getMediaAsset(assetId) });
  });

  app.post('/api/albums/:id/index', async (c) => {
    const albumId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      confirmCost?: boolean;
      retryFailedOnly?: boolean;
      reanalyzeVisuals?: boolean;
      simulatedDurationSec?: number;
    };
    const res = await startAlbumIndexingJob(ctx.getDb(), ctx.config, albumId, body);
    if (res.status === 'confirmation_required') {
      return c.json({ ok: false, status: 'confirmation_required', estimate: res.estimate }, 402);
    }
    if (res.status === 'already_running') {
      return c.json({ ok: false, status: 'already_running', error: '该专辑正在建库中，请等待当前任务完成', job: res.job }, 409);
    }
    return c.json({ ok: true, status: 'started', jobId: res.jobId }, 202);
  });

  app.get('/api/jobs/:jobId', (c) => {
    const job = ctx.getDb().getJob(c.req.param('jobId'));
    if (!job) return c.json({ ok: false, error: '任务不存在' }, 404);
    return c.json({ job });
  });

  // ---- V2 Conversational AI Producer (asks clarifying questions before cutting) ----
  app.post('/api/albums/:id/director/chat', async (c) => {
    const db = ctx.getDb();
    const albumId = c.req.param('id');
    if (!db.getAlbum(albumId)) return c.json({ ok: false, error: '专辑不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      messages?: Array<{ role: 'user' | 'assistant'; text: string }>;
      hasExistingDraft?: boolean;
    };
    const messages = Array.isArray(body.messages) ? body.messages.filter((m) => m && typeof m.text === 'string' && m.text.trim()) : [];
    if (messages.length === 0) {
      return c.json({ ok: false, error: '请先说说你的想法' }, 400);
    }
    const reply = await chatWithDirector(db, albumId, messages, Boolean(body.hasExistingDraft), ctx.config.getSecrets());
    return c.json({ ok: true, ...reply });
  });

  // ---- V2 Dual-Mode Voiceover (Alibaba Bailian AI TTS + User Real Recording) ----
  app.get('/api/voiceover/voices', (c) => {
    return c.json({ ok: true, voices: NARRATOR_VOICES });
  });

  // Helper: naturally extend clip out-point up to raw asset duration so voiceover is never clipped mid-sentence
  const fitClipToVoiceoverDuration = (
    db: StudioDatabase,
    albumId: string,
    clip: { assetId: string; sourceInMs: number; sourceOutMs: number; keepRanges: Array<{ startMs: number; endMs: number }> },
    voiceoverDurationMs: number,
  ) => {
    const asset = db.listMediaAssets(albumId).find((a) => a.id === clip.assetId);
    const maxAssetMs = asset?.durationMs ?? 0;
    const neededDurMs = Math.max(800, voiceoverDurationMs + 350);
    if (clip.keepRanges.length > 0) {
      const curTotal = clip.keepRanges.reduce((s, r) => s + Math.max(0, r.endMs - r.startMs), 0);
      if (curTotal < neededDurMs && maxAssetMs > 0) {
        const last = clip.keepRanges[clip.keepRanges.length - 1]!;
        const extra = neededDurMs - curTotal;
        last.endMs = Math.min(maxAssetMs, Math.round(last.endMs + extra));
        clip.sourceOutMs = Math.max(clip.sourceOutMs, last.endMs);
      }
    } else {
      const curDur = Math.max(0, clip.sourceOutMs - clip.sourceInMs);
      if (curDur < neededDurMs && maxAssetMs > 0) {
        clip.sourceOutMs = Math.min(maxAssetMs, Math.round(clip.sourceInMs + neededDurMs));
      }
    }
  };

  app.post('/api/drafts/:draftId/clips/:clipId/tts', async (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const clipId = c.req.param('clipId');
    const draft = db.getDraftMeta(draftId);
    const latest = db.getLatestVersion(draftId);
    if (!draft || !latest) return c.json({ ok: false, error: '剧本不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { text?: string; voice?: string };
    const next = JSON.parse(JSON.stringify(latest.content)) as typeof latest.content;
    const clip = next.clips.find((cl) => cl.clipId === clipId);
    if (!clip) return c.json({ ok: false, error: '镜头不存在' }, 404);
    const text = String(body.text ?? clip.narrationText ?? clip.editedText ?? '').trim();
    if (!text) return c.json({ ok: false, error: '请先填写旁白文案' }, 400);
    const voice = NarratorVoiceSchema.catch(next.narratorVoice || 'Ethan').parse(body.voice ?? next.narratorVoice);
    try {
      const result = await synthesizeBailianVoiceover({
        text,
        voice,
        secrets: ctx.config.getSecrets(),
        dataDir: ctx.config.getDataDir(),
        albumId: draft.albumId,
        clipId,
      });
      clip.narrationText = text;
      clip.editedText = text;
      clip.voiceoverRelPath = result.voiceoverRelPath;
      clip.voiceoverSource = 'ai_tts';
      clip.manuallyEdited = true;
      fitClipToVoiceoverDuration(db, draft.albumId, clip, result.durationMs);
      next.narratorVoice = voice;
      const saved = db.appendScriptVersion(draftId, `AI 旁白配音：${clip.title || clipId}`, next);
      return c.json({ ok: true, voiceoverRelPath: result.voiceoverRelPath, durationMs: result.durationMs, version: saved });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'AI 配音失败' }, 400);
    }
  });

  app.post('/api/drafts/:draftId/tts-all', async (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const draft = db.getDraftMeta(draftId);
    const latest = db.getLatestVersion(draftId);
    if (!draft || !latest) return c.json({ ok: false, error: '剧本不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { voice?: string };
    const next = JSON.parse(JSON.stringify(latest.content)) as typeof latest.content;
    const voice = NarratorVoiceSchema.catch(next.narratorVoice || 'Ethan').parse(body.voice ?? next.narratorVoice);
    next.narratorVoice = voice;
    let count = 0;
    let skippedUserRecordCount = 0;
    try {
      for (const clip of next.clips) {
        // Protect user's own voice recordings from accidental overwrite!
        if (clip.voiceoverSource === 'user_record' && clip.voiceoverRelPath) {
          skippedUserRecordCount += 1;
          continue;
        }
        const text = (clip.narrationText || '').trim();
        if (!text) continue;
        const result = await synthesizeBailianVoiceover({
          text,
          voice,
          secrets: ctx.config.getSecrets(),
          dataDir: ctx.config.getDataDir(),
          albumId: draft.albumId,
          clipId: clip.clipId,
        });
        clip.voiceoverRelPath = result.voiceoverRelPath;
        clip.voiceoverSource = 'ai_tts';
        if (!clip.editedText.trim()) clip.editedText = text;
        fitClipToVoiceoverDuration(db, draft.albumId, clip, result.durationMs);
        count += 1;
      }
      if (count === 0) {
        if (skippedUserRecordCount > 0) {
          return c.json({ ok: true, count: 0, skippedUserRecordCount, version: latest });
        }
        return c.json({ ok: false, error: '当前剧本还没有旁白文案，请先让 AI 导演写一版解说旁白，或在右侧镜头里点「+ 写旁白」' }, 400);
      }
      const saved = db.appendScriptVersion(draftId, `一键生成全片 AI 旁白（${count} 段）`, next);
      return c.json({ ok: true, count, skippedUserRecordCount, version: saved });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : '批量配音失败' }, 400);
    }
  });

  app.post('/api/drafts/:draftId/clips/:clipId/voiceover', async (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const clipId = c.req.param('clipId');
    const draft = db.getDraftMeta(draftId);
    const latest = db.getLatestVersion(draftId);
    if (!draft || !latest) return c.json({ ok: false, error: '剧本不存在' }, 404);
    const next = JSON.parse(JSON.stringify(latest.content)) as typeof latest.content;
    const clip = next.clips.find((cl) => cl.clipId === clipId);
    if (!clip) return c.json({ ok: false, error: '镜头不存在' }, 404);
    try {
      const form = await c.req.formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') {
        return c.json({ ok: false, error: '请录制或选择旁白音频文件' }, 400);
      }
      const buf = Buffer.from(await file.arrayBuffer());
      const res = await saveUserVoiceoverRecording({
        fileBuf: buf,
        originalFilename: file.name || 'voiceover.webm',
        dataDir: ctx.config.getDataDir(),
        albumId: draft.albumId,
        clipId,
      });
      clip.voiceoverRelPath = res.voiceoverRelPath;
      clip.voiceoverSource = 'user_record';
      clip.manuallyEdited = true;
      fitClipToVoiceoverDuration(db, draft.albumId, clip, res.durationMs);
      const saved = db.appendScriptVersion(draftId, `真人录制旁白：${clip.title || clipId}`, next);
      return c.json({ ok: true, voiceoverRelPath: res.voiceoverRelPath, durationMs: res.durationMs, version: saved });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : '保存录音失败' }, 400);
    }
  });

  // ---- AI Director & Drafts (F03 / RULE-06) ----
  app.post('/api/albums/:id/drafts/generate', async (c) => {
    const db = ctx.getDb();
    const albumId = c.req.param('id');
    const schema = z.object({
      title: z.string().optional(),
      instruction: z.string().min(1),
      tier: z.enum(['short', 'long']).default('long'),
      aspectRatio: AspectRatioSchema.default('9:16'),
      musicMode: MusicModeSchema.default('builtin'),
      cleanPace: CleanPaceSchema.default('calm'),
    });
    const parsed = schema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ ok: false, error: '请说出或输入你今天想剪的话题' }, 400);
    }
    const content = await generateInitialScript(db, albumId, ctx.config.getSecrets(), {
      ...parsed.data,
      dataDir: ctx.config.getDataDir(),
    });
    const title = parsed.data.title?.trim() || (parsed.data.tier === 'short' ? '35 秒短视频版' : '5 分钟 Vlog 版');
    const created = db.createDraftWithInitialVersion(albumId, title, parsed.data.tier, parsed.data.instruction, content);
    db.addCostLog({
      albumId,
      operation: 'AI 导演初稿编排',
      provider: ctx.config.getSecrets().directorProvider,
      estimatedCostCny: 0.08,
      note: title,
    });
    return c.json({ ok: true, draft: created.draft, version: created.version }, 201);
  });

  app.get('/api/drafts/:draftId', (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const draft = db.getDraftMeta(draftId);
    const version = db.getLatestVersion(draftId);
    if (!draft || !version) return c.json({ ok: false, error: '剧本草稿不存在' }, 404);
    return c.json({
      draft,
      version,
      versions: db.listVersions(draftId).map((v) => ({
        versionNo: v.versionNo,
        instruction: v.instruction,
        createdAt: v.createdAt,
      })),
    });
  });

  app.post('/api/drafts/:draftId/revise', async (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const draft = db.getDraftMeta(draftId);
    const latest = db.getLatestVersion(draftId);
    if (!draft || !latest) return c.json({ ok: false, error: '剧本不存在' }, 404);

    const body = (await c.req.json()) as { instruction?: string; forceApply?: boolean; candidate?: unknown };
    db.recordActiveInteraction(draftId);

    // If confirming a previously paused conflict candidate:
    if (body.forceApply && body.candidate) {
      const validated = ScriptContentSchema.parse(body.candidate);
      const saved = db.appendScriptVersion(draftId, body.instruction || '确认应用语音改稿', validated);
      return c.json({ ok: true, status: 'applied', version: saved });
    }

    const instruction = String(body.instruction ?? '').trim();
    if (!instruction) return c.json({ ok: false, error: '请输入修改指令' }, 400);

    const { candidate, diff } = await reviseScriptWithInstruction(
      db,
      draft.albumId,
      latest.content,
      instruction,
      ctx.config.getSecrets(),
      ctx.config.getDataDir(),
    );

    // RULE-06: If any manuallyEdited clip would be altered or removed, pause and ask confirmation!
    if (diff.conflictedClipIds.length > 0 && !body.forceApply) {
      return c.json({
        ok: true,
        status: 'requires_confirmation',
        diff,
        candidate,
      });
    }

    const saved = db.appendScriptVersion(draftId, instruction, candidate, JSON.stringify(diff));
    return c.json({ ok: true, status: 'applied', diff, version: saved });
  });

  app.put('/api/drafts/:draftId/manual-edit', async (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const draft = db.getDraftMeta(draftId);
    if (!draft) return c.json({ ok: false, error: '剧本不存在' }, 404);
    const body = (await c.req.json()) as { content: unknown; summary?: string; simulatedNowMs?: number };
    const validated = ScriptContentSchema.parse(body.content);
    // RULE-11: Synchronize upper B-roll overlays with any keepRanges deletions
    validated.clips = validated.clips.map((clip) => syncBrollOverlaysWithKeepRanges(clip));
    db.recordActiveInteraction(draftId, body.simulatedNowMs);
    const saved = db.appendScriptVersion(draftId, body.summary || '精修台微调', validated);
    return c.json({ ok: true, version: saved, activeEditSec: db.getDraftMeta(draftId)?.activeEditSec ?? 0 });
  });

  app.post('/api/drafts/:draftId/rollback', async (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const body = (await c.req.json().catch(() => ({}))) as { targetVersionNo?: number };
    const draft = db.getDraftMeta(draftId);
    if (!draft) return c.json({ ok: false, error: '剧本不存在' }, 404);
    const versions = db.listVersions(draftId);
    const prevVersion = versions.find((v) => v.versionNo < draft.currentVersion);
    const targetNo = body.targetVersionNo ?? prevVersion?.versionNo ?? Math.max(1, draft.currentVersion - 1);
    const rolled = db.rollbackDraftToVersion(draftId, targetNo);
    if (!rolled) return c.json({ ok: false, error: '目标历史版本不存在' }, 404);
    return c.json({ ok: true, version: rolled });
  });

  // ---- Export & Jianying Draft (F05 / RULE-05, RULE-07, RULE-08, RULE-10) ----
  app.post('/api/drafts/:draftId/export', async (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const draft = db.getDraftMeta(draftId);
    if (!draft) return c.json({ ok: false, error: '剧本不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { simulatedFreeBytes?: number; syncWait?: boolean };
    const res = await ctx.exportManager.startExportJob(db, ctx.config, draft.albumId, draftId, body);
    if (!res.ok) {
      return c.json({ ok: false, error: res.error, missingFiles: res.missingFiles }, res.statusCode as 400 | 404 | 422 | 500 | 507);
    }
    if (res.alreadyRunning) {
      return c.json({ ok: false, status: 'already_running', error: '该草稿正在导出中，请勿重复提交', jobId: res.jobId }, 409);
    }
    return c.json(res, body.syncWait ? 200 : 202);
  });

  app.post('/api/jobs/:jobId/cancel', (c) => {
    const cancelled = ctx.exportManager.cancelExport(c.req.param('jobId'), ctx.getDb());
    return c.json({ ok: cancelled });
  });

  app.post('/api/drafts/:draftId/export-jianying', (c) => {
    const db = ctx.getDb();
    const draftId = c.req.param('draftId');
    const draft = db.getDraftMeta(draftId);
    if (!draft) return c.json({ ok: false, error: '剧本不存在' }, 404);
    const dir = ctx.config.getSecrets().jianyingDraftDir;
    if (!dir) {
      return c.json({ ok: false, error: '未配置桌面版剪映草稿目录（仅支持 Mac/Windows 桌面剪映）' }, 400);
    }
    const result = exportJianyingDraft(db, draft.albumId, draftId, dir);
    return c.json({ ok: true, ...result });
  });

  // ---- Media Streaming (proxies, keyframes, music, voiceovers, exports) with Range support & strict subdir jail ----
  const serveMediaFile = (
    c: Context,
    allowedSubDir: 'proxies' | 'keyframes' | 'music' | 'exports' | 'voiceovers',
    absPath: string,
    contentType: string,
  ): Response => {
    const allowedRoot = path.resolve(ctx.config.getDataDir(), allowedSubDir);
    const resolved = path.resolve(absPath);
    if (!resolved.startsWith(allowedRoot + path.sep) || !fs.existsSync(resolved)) {
      return c.json({ ok: false, error: '媒体文件不存在' }, 404);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      return c.json({ ok: false, error: '媒体文件不存在' }, 404);
    }
    const range = c.req.header('range');
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      const chunkSize = end - start + 1;
      const webStream = Readable.toWeb(fs.createReadStream(resolved, { start, end }));
      return new Response(webStream as ReadableStream, {
        status: 206,
        headers: {
          'Content-Type': contentType,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(chunkSize),
        },
      });
    }
    const webStream = Readable.toWeb(fs.createReadStream(resolved));
    return new Response(webStream as ReadableStream, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(stat.size),
      },
    });
  };

  app.get('/media/proxy/:albumId/:filename', (c) => {
    const albumId = c.req.param('albumId');
    const filename = c.req.param('filename');
    if (!isSafePathSegment(albumId) || !isSafePathSegment(filename)) {
      return c.json({ ok: false, error: '非法路径参数' }, 400);
    }
    const file = path.join(ctx.config.getDataDir(), 'proxies', albumId, filename);
    return serveMediaFile(c, 'proxies', file, file.endsWith('.mp3') ? 'audio/mpeg' : 'video/mp4');
  });

  app.get('/media/keyframe/:albumId/:filename', (c) => {
    const albumId = c.req.param('albumId');
    const filename = c.req.param('filename');
    if (!isSafePathSegment(albumId) || !isSafePathSegment(filename)) {
      return c.json({ ok: false, error: '非法路径参数' }, 400);
    }
    const file = path.join(ctx.config.getDataDir(), 'keyframes', albumId, filename);
    return serveMediaFile(c, 'keyframes', file, 'image/jpeg');
  });

  app.get('/media/music/:trackId', async (c) => {
    const trackId = c.req.param('trackId');
    if (!isSafePathSegment(trackId)) {
      return c.json({ ok: false, error: '非法曲目参数' }, 400);
    }
    const file = await ensureTrackFile(ctx.config.getDataDir(), trackId);
    return serveMediaFile(c, 'music', file, 'audio/mpeg');
  });

  // ---- Online Royalty-Free Music Search, Safe Download & Local Upload ----
  app.get('/api/music/search', async (c) => {
    const q = String(c.req.query('q') ?? '').trim();
    const res = await searchFreeMusicCatalog(q || 'travel upbeat');
    return c.json({ ok: true, ...res });
  });

  app.post('/api/music/download', async (c) => {
    const body = (await c.req.json()) as { audioUrl?: string; title?: string };
    const audioUrl = String(body.audioUrl ?? '').trim();
    const title = String(body.title ?? '').trim() || '免费配乐';
    if (!audioUrl) {
      return c.json({ ok: false, error: '缺少音频下载地址' }, 400);
    }
    try {
      const track = await downloadAllowedFreeTrack(ctx.config.getDataDir(), { audioUrl, title });
      return c.json({ ok: true, track, musicTracks: listAllMusicTracks(ctx.config.getDataDir()) });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : '下载失败' }, 400);
    }
  });

  app.post('/api/music/upload', async (c) => {
    try {
      const form = await c.req.formData();
      const file = form.get('file');
      if (!file || typeof file === 'string') {
        return c.json({ ok: false, error: '请选择要上传的音频文件（MP3 / M4A / WAV）' }, 400);
      }
      const buf = Buffer.from(await file.arrayBuffer());
      const track = await saveUploadedAudioTrack(ctx.config.getDataDir(), file.name || 'my-music.mp3', buf);
      return c.json({ ok: true, track, musicTracks: listAllMusicTracks(ctx.config.getDataDir()) });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : '上传音频失败' }, 400);
    }
  });

  app.get('/media/export/:albumId/:filename', (c) => {
    const albumId = c.req.param('albumId');
    const filename = c.req.param('filename');
    if (!isSafePathSegment(albumId) || !isSafePathSegment(filename)) {
      return c.json({ ok: false, error: '非法路径参数' }, 400);
    }
    const file = path.join(ctx.config.getDataDir(), 'exports', albumId, filename);
    return serveMediaFile(c, 'exports', file, 'video/mp4');
  });

  app.get('/media/voiceover/:albumId/:filename', (c) => {
    const albumId = c.req.param('albumId');
    const filename = c.req.param('filename');
    if (!isSafePathSegment(albumId) || !isSafePathSegment(filename)) {
      return c.json({ ok: false, error: '非法路径参数' }, 400);
    }
    const file = path.join(ctx.config.getDataDir(), 'voiceovers', albumId, filename);
    return serveMediaFile(c, 'voiceovers', file, 'audio/mpeg');
  });

  return app;
}

import { serve, type ServerType } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppConfigManager } from './config.js';
import { ExportManager } from './core/exporter.js';
import { StudioDatabase } from './db.js';
import { createApiApp } from './routes/api.js';
import { LanAuthGuard } from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function resolveProjectRoot(): string {
  let cur = __dirname;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) return cur;
    cur = path.dirname(cur);
  }
  return process.cwd();
}
const PROJECT_ROOT = resolveProjectRoot();

export interface RunningServerHandle {
  port: number;
  host: string;
  config: AppConfigManager;
  getDb: () => StudioDatabase;
  close: () => Promise<void>;
}

export function seedInitialChineseSample(db: StudioDatabase): void {
  if (db.listAlbums().length > 0) return;
  const album = db.createAlbum('川西新都桥 · Day 3（示例，可一键清除）', true);
  db.updateAlbumStatus(album.id, 'ready');
  const root = db.addSourceRoot(album.id, '示例素材包', path.join(PROJECT_ROOT, '.sample-placeholder'), 'mixed');
  const a1 = db.upsertMediaAsset({
    albumId: album.id,
    sourceRootId: root.id,
    relPath: 'IMG_4890.MP4',
    filename: 'IMG_4890.MP4',
    fileSize: 12000000,
    durationMs: 14000,
    contentFingerprint: 'sample-fp-1',
    fps: 30,
    width: 1080,
    height: 1920,
    capturedAt: '2026-10-03T17:10:00.000Z',
    lrfStatus: 'none',
    qualityFlag: 'ok',
    indexStatus: 'done',
  }).asset;
  db.replaceTranscriptSegments(a1.id, [
    { startMs: 0, endMs: 5200, text: '刚上鱼子西观景台的时候，风直接把我帽子吹飞了。', wordsJson: '[]', isSilence: false },
    { startMs: 5200, endMs: 7300, text: '', wordsJson: '[]', isSilence: true },
    { startMs: 7300, endMs: 14000, text: '本来以为今天白跑一趟，满天全是厚云。', wordsJson: '[]', isSilence: false },
  ]);
  db.replaceVisualSegments(a1.id, [
    { startMs: 0, endMs: 14000, description: '山顶强风露脸口播吐槽', sceneType: '人物', subject: '创作者', aestheticTier: 'high', hasFace: true, faceCenterX: 0.5, faceCenterY: 0.38, keyframeRelPath: null },
  ]);

  const a2 = db.upsertMediaAsset({
    albumId: album.id,
    sourceRootId: root.id,
    relPath: 'DJI_0084.MP4',
    filename: 'DJI_0084.MP4',
    fileSize: 48000000,
    durationMs: 26000,
    contentFingerprint: 'sample-fp-2',
    fps: 60,
    width: 3840,
    height: 2160,
    capturedAt: '2026-10-03T17:38:00.000Z',
    lrfStatus: 'reused',
    qualityFlag: 'ok',
    indexStatus: 'done',
  }).asset;
  db.replaceTranscriptSegments(a2.id, [
    { startMs: 0, endMs: 13000, text: '结果等了二十分钟，云突然一下散开了！', wordsJson: '[]', isSilence: false },
    { startMs: 13000, endMs: 26000, text: '整个贡嘎雪山一瞬间全被夕阳染成金红色。', wordsJson: '[]', isSilence: false },
  ]);
  db.replaceVisualSegments(a2.id, [
    { startMs: 0, endMs: 26000, description: '鱼子西日照金山全景慢推', sceneType: '风景', subject: '贡嘎雪山', aestheticTier: 'high', hasFace: false, faceCenterX: 0.5, faceCenterY: 0.45, keyframeRelPath: null },
  ]);

  db.createDraftWithInitialVersion(album.id, '5 分钟 Vlog 版', 'long', '帮我剪一条鱼子西日落 Vlog，开头放山顶大风吐槽，后面接日照金山', {
    directorNote: '先用山顶强风反差抓住注意力，中段切大疆 Action 拍的日照金山全景空镜拉满情绪。',
    targetDurationSec: 40,
    aspectRatio: '9:16',
    stylePreset: 'documentary',
    colorGrade: 'documentary_natural',
    transitionStyle: 'dissolve',
    denoiseEnabled: true,
    narratorVoice: 'Ethan',
    musicMode: 'builtin',
    musicTrackId: 'warm-plateau',
    musicReason: '温暖轻缓的氛围贴合日落雪山情绪',
    cleanPace: 'calm',
    subtitleEnabled: true,
    clips: [
      {
        clipId: 'clip-1',
        originClipId: 'clip-1',
        kind: 'aroll',
        assetId: a1.id,
        title: '01 山顶大风吐槽开场',
        deviceHint: 'phone',
        sourceInMs: 0,
        sourceOutMs: 14000,
        keepRanges: [],
        muteVideoOnly: false,
        originalText: '刚上鱼子西观景台的时候，风直接把我帽子吹飞了。本来以为今天白跑一趟，满天全是厚云。',
        editedText: '刚上鱼子西观景台的时候，风直接把我帽子吹飞了。本来以为今天白跑一趟，满天全是厚云。',
        narrationText: '',
        voiceoverRelPath: null,
        voiceoverSource: 'none',
        fancyTitle: null,
        graphicCard: { kind: 'opening_slate', title: '鱼子西 · 云海之上', subtitle: '川西海拔 4200 米的日落守候', badge: 'FIELD NOTES · 01' },
        spotlights: [],
        sfxCue: 'none',
        cropMode: 'face_center',
        brollOverlays: [],
        alternatives: [{ assetId: a2.id, label: 'DJI_0084 · 日照金山全景', sourceInMs: 0, sourceOutMs: 8000, sceneType: '风景' }],
        manuallyEdited: false,
        replacedViaAlternative: false,
        replacedManually: false,
        initialDurationMs: 14000,
        initialSourceInMs: 0,
        initialSourceOutMs: 14000,
      },
      {
        clipId: 'clip-2',
        originClipId: 'clip-2',
        kind: 'aroll',
        assetId: a2.id,
        title: '02 云散见日照金山',
        deviceHint: 'dji',
        sourceInMs: 0,
        sourceOutMs: 26000,
        keepRanges: [],
        muteVideoOnly: false,
        originalText: '结果等了二十分钟，云突然一下散开了！整个贡嘎雪山一瞬间全被夕阳染成金红色。',
        editedText: '结果等了二十分钟，云突然一下散开了！整个贡嘎雪山一瞬间全被夕阳染成金红色。',
        narrationText: '',
        voiceoverRelPath: null,
        voiceoverSource: 'none',
        fancyTitle: null,
        graphicCard: { kind: 'doc_card', title: '贡嘎雪山 · 日照金山', subtitle: '海拔 7556 米 · 蜀山之王黄昏奇观', badge: 'DAY 03 · 川西' },
        spotlights: [{ label: '贡嘎主峰', targetQuery: '雪山', x: 0.56, y: 0.42, locatedByVision: true }],
        sfxCue: 'chime',
        cropMode: 'face_center',
        brollOverlays: [{
          overlayId: 'ov-1',
          assetId: a2.id,
          assetLabel: 'DJI_0084 · 日照金山全景',
          offsetMs: 0,
          durationMs: 12000,
          sourceInMs: 0,
          sourceOutMs: 12000,
          cropMode: 'face_center',
        }],
        alternatives: [{ assetId: a1.id, label: 'IMG_4890 · 山顶强风露脸', sourceInMs: 0, sourceOutMs: 6000, sceneType: '人物' }],
        manuallyEdited: false,
        replacedViaAlternative: false,
        replacedManually: false,
        initialDurationMs: 26000,
        initialSourceInMs: 0,
        initialSourceOutMs: 26000,
      },
    ],
  });
}

export async function startStudioServer(opts?: {
  dataDir?: string;
  port?: number;
  seedSample?: boolean;
  allowSelfRestart?: boolean;
}): Promise<RunningServerHandle> {
  const port = opts?.port ?? Number(process.env.PORT ?? '3456');
  const dataDir = opts?.dataDir ?? process.env.DATA_DIR ?? path.join(PROJECT_ROOT, '.preview-data');
  const config = new AppConfigManager(dataDir, port);
  let db = new StudioDatabase(config.getDbPath());

  if (opts?.seedSample ?? process.env.SEED_SAMPLE !== '0') {
    seedInitialChineseSample(db);
  }

  const authGuard = new LanAuthGuard();
  const exportManager = new ExportManager();

  let httpServer: ServerType | null = null;
  let currentHost = config.getSecrets().lanEnabled ? '0.0.0.0' : '127.0.0.1';

  const closeServerAndDb = async (): Promise<void> => {
    if (httpServer) {
      if ('closeAllConnections' in httpServer && typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      httpServer = null;
    }
    db.close();
  };

  const app = createApiApp({
    config,
    getDb: () => db,
    switchDataDir: (newDir: string) => {
      db.close();
      config.switchDataDir(newDir);
      db = new StudioDatabase(config.getDbPath());
    },
    onLanToggle: async (enabled: boolean) => {
      const nextHost = enabled ? '0.0.0.0' : '127.0.0.1';
      if (nextHost === currentHost) return;
      currentHost = nextHost;
      if (httpServer) {
        if ('closeAllConnections' in httpServer && typeof httpServer.closeAllConnections === 'function') {
          httpServer.closeAllConnections();
        }
        await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
        httpServer = await new Promise<ServerType>((resolve) => {
          const s = serve({ fetch: app.fetch, port, hostname: currentHost }, () => resolve(s));
        });
      }
    },
    projectRoot: PROJECT_ROOT,
    onSelfRestart: opts?.allowSelfRestart
      ? async () => {
          try {
            console.log('[travel-vlog-editor] self-update ready, restarting server...');
            const logPath = path.join(config.getDataDir(), 'server.log');
            await closeServerAndDb();
            await new Promise((r) => setTimeout(r, 200));
            const outFd = fs.openSync(logPath, 'a');
            const child = spawn(process.execPath, [process.argv[1]!], {
              cwd: PROJECT_ROOT,
              env: process.env,
              detached: true,
              stdio: ['ignore', outFd, outFd],
            });
            child.unref();
            fs.closeSync(outFd);
          } finally {
            process.exit(0);
          }
        }
      : undefined,
    authGuard,
    exportManager,
  });

  // Serve built client static assets in production
  const distClient = path.join(PROJECT_ROOT, 'dist', 'client');
  if (fs.existsSync(distClient)) {
    app.use('/assets/*', serveStatic({ root: path.relative(process.cwd(), distClient) || '.' }));
    app.get('*', (c) => {
      const idx = path.join(distClient, 'index.html');
      if (fs.existsSync(idx)) {
        c.header('Cache-Control', 'no-store');
        return c.html(fs.readFileSync(idx, 'utf8'));
      }
      return c.text('前端未构建，请先运行 npm run build', 404);
    });
  }

  httpServer = await new Promise<ServerType>((resolve) => {
    const s = serve({ fetch: app.fetch, port, hostname: currentHost }, () => resolve(s));
  });

  return {
    port,
    host: currentHost,
    config,
    getDb: () => db,
    close: closeServerAndDb,
  };
}

// Run directly if invoked as CLI entry
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startStudioServer({ allowSelfRestart: true }).then((srv) => {
    console.log(`[travel-vlog-editor] ready at http://${srv.host}:${srv.port} (DATA_DIR=${srv.config.getDataDir()})`);
  }).catch((err) => {
    console.error('[travel-vlog-editor] startup failed:', err);
    process.exit(1);
  });
}

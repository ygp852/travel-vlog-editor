import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { getFfmpegBin, probeVideo, sliceSourceVideo } from '../src/server/core/media.js';
import { resolveVideoEncoder } from '../src/server/core/exporter.js';
import { deriveDashScopeTtsUrl } from '../src/server/core/voiceover.js';
import { startStudioServer, type RunningServerHandle } from '../src/server/index.js';
import type { ScriptContent } from '../src/shared/schema.js';

interface MockAiController {
  baseUrl: string;
  asrCalls: number;
  vlCalls: number;
  vlFilenames: string[];
  directorCalls: number;
  failStatus: number | null;
  resetCounts: () => void;
  close: () => Promise<void>;
}

async function startMockAiServer(): Promise<MockAiController> {
  const state = {
    asrCalls: 0,
    vlCalls: 0,
    vlFilenames: [] as string[],
    directorCalls: 0,
    failStatus: null as number | null,
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
      const url = req.url ?? '';
      if (state.failStatus) {
        res.writeHead(state.failStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Simulated ${state.failStatus} error` } }));
        return;
      }

      if (url.includes('/audio/transcriptions')) {
        state.asrCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          text: '刚到新都桥鱼子西观景台，风大得快站不住了。等了二十分钟云散开，日照金山太震撼了。',
          segments: [
            {
              start: 0.0,
              end: 1.8,
              text: '刚到新都桥鱼子西观景台，风大得快站不住了。',
              words: [
                { word: '刚到', start: 0.0, end: 0.4 },
                { word: '鱼子西', start: 0.4, end: 1.0 },
                { word: '风大', start: 1.0, end: 1.8 },
              ],
            },
            // >1.5s silence gap (1.8s -> 3.6s)
            {
              start: 3.6,
              end: 5.0,
              text: '等了二十分钟云散开，日照金山太震撼了。',
              words: [
                { word: '日照金山', start: 3.6, end: 4.4 },
                { word: '太震撼了', start: 4.4, end: 5.0 },
              ],
            },
          ],
        }));
        return;
      }

      if (url.includes('/chat/completions')) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ role: string; content: unknown }>;
        };
        const firstUser = body.messages.find((m) => m.role === 'user');
        const sys = body.messages.find((m) => m.role === 'system');
        const sysStr = typeof sys?.content === 'string' ? sys.content : '';

        // Connection test ping
        if (typeof firstUser?.content === 'string' && (firstUser.content === 'ping' || firstUser.content === '回复OK')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-ping',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }));
          return;
        }

        // Vision multimodal tagging (supports both V1 single-frame and V2 batched multi-frame)
        if (Array.isArray(firstUser?.content)) {
          state.vlCalls += 1;
          const textPart = firstUser.content.find((p: { type?: string }) => p.type === 'text') as { text?: string } | undefined;
          const imageParts = firstUser.content.filter((p: { type?: string }) => p.type === 'image_url');
          const m = /文件名：([^）]+)/.exec(textPart?.text ?? '');
          if (m?.[1]) state.vlFilenames.push(m[1]);
          const isDji = (m?.[1] ?? '').toUpperCase().startsWith('DJI');
          const baseTag = isDji
            ? {
                description: '鱼子西日照金山雪山全景',
                sceneType: '风景',
                subject: '贡嘎雪山',
                aestheticTier: 'high',
                hasFace: false,
                faceCenterX: 0.5,
                faceCenterY: 0.45,
              }
            : {
                description: '山顶强风露脸口播吐槽',
                sceneType: '人物',
                subject: '创作者',
                aestheticTier: 'high',
                hasFace: true,
                faceCenterX: 0.48,
                faceCenterY: 0.36,
              };
          const payload = imageParts.length > 1
            ? imageParts.map((_, idx) => ({
                ...baseTag,
                description: `${baseTag.description}（第${idx + 1}段动作）`,
              }))
            : baseTag;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-vl',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(payload) }, finish_reason: 'stop' }],
          }));
          return;
        }

        // V2 Interactive clarifying producer chat
        if (sysStr.includes('创意对齐对话')) {
          const allUserText = body.messages
            .filter((m) => m.role === 'user')
            .map((m) => String(m.content ?? ''))
            .join('\n');
          const isDetailed = allUserText.includes('纪录片') || allUserText.includes('蕾儿乔什') || allUserText.includes('直接开剪');
          const chatOut = isDetailed
            ? {
                action: 'execute',
                reply: '收到！就按「蕾儿乔什看世界」那种克制纪实感 + 温暖旁白 + 磨砂科普卡来剪。',
                quickReplies: [],
                proposedBrief: '纪实旅行风格，克制磨砂科普卡，柔和叠化，草原暖金调色',
              }
            : {
                action: 'ask',
                reply: '我看到专辑里有雪山全景和山顶口播！开剪前想确认一下：你更偏向哪种叙事风格？要不要给画面配一句温柔旁白？',
                quickReplies: ['纪录片克制风（像蕾儿乔什）', '电影感舒缓风景 Vlog', '轻松科普解说风'],
                proposedBrief: '先按纪录片克制风剪一条精华版',
              };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-producer',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(chatOut) }, finish_reason: 'stop' }],
          }));
          return;
        }

        // Director script generation or revision
        state.directorCalls += 1;
        const userStr = typeof firstUser?.content === 'string' ? firstUser.content : '';

        if (sysStr.includes('增量修改')) {
          const curMatch = /当前剧本：(\{[^\n]+\})/.exec(userStr);
          const curScript = JSON.parse(curMatch?.[1] ?? '{}') as ScriptContent;
          const nextScript: ScriptContent = JSON.parse(JSON.stringify(curScript)) as ScriptContent;
          if (userStr.includes('砍掉开头') && nextScript.clips.length > 1) {
            nextScript.clips = nextScript.clips.slice(1);
            nextScript.directorNote = '已按要求砍掉开头铺垫，直接切入精彩段落。';
          } else if (userStr.includes('改写第 2 段') && nextScript.clips[1]) {
            nextScript.clips[1].editedText = 'AI 导演建议重写后的第 2 段口播文案';
            nextScript.directorNote = '已改写第 2 段口播节奏。';
          } else if (nextScript.clips[0]) {
            nextScript.clips[0].sourceOutMs = Math.max(1200, nextScript.clips[0].sourceOutMs - 800);
            nextScript.directorNote = '已微调节奏。';
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-revise',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(nextScript) }, finish_reason: 'stop' }],
          }));
          return;
        }

        // Initial script generation
        const catMatch = /可用素材场记库：(\[[^\n]+\])/.exec(userStr);
        const catalog = JSON.parse(catMatch?.[1] ?? '[]') as Array<{
          assetId: string;
          filename: string;
          deviceHint?: string;
          durationMs: number;
          transcript?: string;
          visualSummary?: string;
        }>;
        const isShort = userStr.includes('30-40秒短视频');
        const dji = catalog.find((c) => c.filename.startsWith('DJI')) ?? catalog[0];
        const phone = catalog.find((c) => c.filename.startsWith('IMG')) ?? catalog[catalog.length - 1] ?? catalog[0];

        const clips = catalog.map((a, idx) => ({
          clipId: `clip-${idx + 1}`,
          originClipId: `clip-${idx + 1}`,
          kind: a.filename.startsWith('IMG') ? 'aroll' : (idx === 0 ? 'aroll' : 'broll'),
          assetId: a.assetId,
          title: `${String(idx + 1).padStart(2, '0')} ${a.visualSummary || a.filename}`,
          deviceHint: a.filename.startsWith('DJI') ? 'dji' : 'phone',
          sourceInMs: 0,
          sourceOutMs: Math.min(a.durationMs, isShort ? 3000 : a.durationMs),
          keepRanges: [],
          muteVideoOnly: false,
          originalText: a.transcript || '川西鱼子西日照金山太美了',
          editedText: a.transcript || '川西鱼子西日照金山太美了',
          cropMode: 'face_center',
          brollOverlays: a.filename.startsWith('IMG') && dji && dji.assetId !== a.assetId
            ? [{
                overlayId: `ov-${idx + 1}`,
                assetId: dji.assetId,
                assetLabel: `${dji.filename} · 日照金山全景`,
                offsetMs: 0,
                durationMs: Math.min(3000, a.durationMs, dji.durationMs),
                sourceInMs: 0,
                sourceOutMs: Math.min(3000, dji.durationMs),
                cropMode: 'face_center',
              }]
            : [],
          alternatives: catalog
            .filter((o) => o.assetId !== a.assetId)
            .slice(0, 2)
            .map((o) => ({
              assetId: o.assetId,
              label: `${o.filename} · ${o.visualSummary || '备选镜头'}`,
              sourceInMs: 0,
              sourceOutMs: Math.min(3000, o.durationMs),
              sceneType: '风景',
            })),
        }));

        const generated = {
          directorNote: `已用 ${catalog.length} 条川西素材为你编排${isShort ? '35 秒节奏短视频' : '鱼子西日落深度 Vlog'}，开头突出山顶吐槽，后段切日照金山全景。`,
          targetDurationSec: isShort ? 35 : 300,
          aspectRatio: '9:16',
          musicMode: 'builtin',
          musicTrackId: 'warm-plateau',
          musicReason: '温暖高原氛围适合鱼子西日落情绪',
          cleanPace: 'calm',
          subtitleEnabled: true,
          clips,
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-gen',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(generated) }, finish_reason: 'stop' }],
        }));
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    get asrCalls() { return state.asrCalls; },
    get vlCalls() { return state.vlCalls; },
    get vlFilenames() { return state.vlFilenames; },
    get directorCalls() { return state.directorCalls; },
    get failStatus() { return state.failStatus; },
    set failStatus(v: number | null) { state.failStatus = v; },
    resetCounts() {
      state.asrCalls = 0;
      state.vlCalls = 0;
      state.vlFilenames = [];
      state.directorCalls = 0;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function genMp4(outPath: string, opts: { w: number; h: number; fps: number; dur: number; source: string; freq?: number; noAudio?: boolean }): void {
  const ff = getFfmpegBin();
  const sep = opts.source.includes('=') ? ':' : '=';
  const args = ['-y', '-f', 'lavfi', '-i', `${opts.source}${sep}size=${opts.w}x${opts.h}:rate=${opts.fps}:duration=${opts.dur}`];
  if (!opts.noAudio) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=${opts.freq ?? 440}:sample_rate=44100:duration=${opts.dur}`);
  }
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p');
  if (!opts.noAudio) {
    args.push('-c:a', 'aac', '-b:a', '96k');
  } else {
    args.push('-an');
  }
  args.push('-f', 'mp4', '-movflags', '+faststart', outPath);
  execFileSync(ff, args, { stdio: 'ignore' });
}

function sha256File(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

async function waitForJobDone(baseUrl: string, jobId: string, timeoutMs = 60000): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${baseUrl}/api/jobs/${jobId}`);
    const data = (await res.json()) as { job: { status: string } & Record<string, unknown> };
    if (['completed', 'failed', 'cancelled', 'paused'].includes(data.job.status)) {
      return data.job;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Job ${jobId} timed out`);
}

describe('旅拍 AI 导演与极简精修台 · 20 项 TDD 契约全链路实证', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'travel-vlog-test-'));
  const mediaDir = path.join(tmpRoot, 'media-main');
  const mediaLrfRiskDir = path.join(tmpRoot, 'media-lrf-risk');
  const dataDirA = path.join(tmpRoot, 'data-a');
  const dataDirMigrated = path.join(tmpRoot, 'data-migrated');
  const jianyingDir = path.join(tmpRoot, 'jianying-drafts');

  const TEST_DIRECTOR_KEY = 'sk-deepseek-secret-test-99887766';
  const TEST_MULTIMODAL_KEY = 'sk-dashscope-secret-test-55443322';

  let mockAi: MockAiController;
  let server: RunningServerHandle;
  let baseUrl: string;
  let albumId = '';
  let sourceRootId = '';
  let longDraftId = '';
  const initialShas = new Map<string, string>();

  before(async () => {
    process.env.ALLOW_TEST_IP_HEADER = '1';
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.mkdirSync(mediaLrfRiskDir, { recursive: true });
    fs.mkdirSync(jianyingDir, { recursive: true });

    // Synthesize real multi-device test videos via ffmpeg-static
    genMp4(path.join(mediaDir, 'DJI_0001.MP4'), { w: 1280, h: 720, fps: 60, dur: 5, source: 'testsrc2', freq: 440 });
    genMp4(path.join(mediaDir, 'DJI_0001.LRF'), { w: 640, h: 360, fps: 30, dur: 5, source: 'testsrc2', freq: 440 });
    genMp4(path.join(mediaDir, 'IMG_4901.MP4'), { w: 720, h: 1280, fps: 30, dur: 5, source: 'smptebars', freq: 520 });
    genMp4(path.join(mediaDir, 'DJI_0003.MP4'), { w: 640, h: 360, fps: 30, dur: 3, source: 'color=c=black', freq: 0, noAudio: true });

    for (const f of fs.readdirSync(mediaDir)) {
      initialShas.set(f, sha256File(path.join(mediaDir, f)));
    }

    // RISK-02 abnormal LRF fixtures
    genMp4(path.join(mediaLrfRiskDir, 'DJI_0002.MP4'), { w: 1280, h: 720, fps: 30, dur: 4, source: 'testsrc2', freq: 440 });
    genMp4(path.join(mediaLrfRiskDir, 'DJI_0002.LRF'), { w: 640, h: 360, fps: 30, dur: 4, source: 'testsrc2', noAudio: true });
    genMp4(path.join(mediaLrfRiskDir, 'DJI_0004.MP4'), { w: 1280, h: 720, fps: 30, dur: 5, source: 'testsrc2', freq: 480 });
    genMp4(path.join(mediaLrfRiskDir, 'DJI_0004.LRF'), { w: 640, h: 360, fps: 30, dur: 3, source: 'testsrc2', freq: 480 });

    mockAi = await startMockAiServer();
    server = await startStudioServer({ dataDir: dataDirA, port: 3457, seedSample: false });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    await server?.close();
    await mockAi?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('SMOKE-01 & SMOKE-02: 健康检查、SQLite WAL、FFmpeg/FFprobe 自检与默认仅监听 127.0.0.1', async () => {
    assert.equal(server.host, '127.0.0.1');
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { ok: boolean; sqliteWal: boolean; ffmpegReady: boolean };
    assert.equal(data.ok, true);
    assert.equal(data.sqliteWal, true);
    assert.equal(data.ffmpegReady, true);
    assert.ok(fs.existsSync(path.join(dataDirA, 'studio.db')));

    const info = await probeVideo(path.join(mediaDir, 'DJI_0001.MP4'));
    assert.equal(info.width, 1280);
    assert.equal(info.height, 720);
    assert.equal(Math.round(info.fps), 60);
    assert.equal(info.hasAudio, true);
  });

  it('FLOW-01: 未测通拦截建库、测试连接落盘脱敏、创建专辑与整目录迁移重启恢复', async () => {
    // Create album first
    const createRes = await fetch(`${baseUrl}/api/albums`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '川西新都桥 · Day 3' }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { album: { id: string; title: string } };
    albumId = created.album.id;

    // Without verified multimodal key, indexing must fail
    const failIdx = await fetch(`${baseUrl}/api/albums/${albumId}/index`, { method: 'POST', body: '{}' });
    assert.equal(failIdx.status, 500);

    // Test connection for director & multimodal
    const t1 = await fetch(`${baseUrl}/api/settings/test-connection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'director',
        provider: 'deepseek',
        apiKey: TEST_DIRECTOR_KEY,
        baseUrl: mockAi.baseUrl,
        model: 'deepseek-chat',
      }),
    });
    assert.equal(t1.status, 200);
    const t2 = await fetch(`${baseUrl}/api/settings/test-connection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'multimodal',
        provider: 'dashscope',
        apiKey: TEST_MULTIMODAL_KEY,
        baseUrl: mockAi.baseUrl,
        model: 'qwen-vl-max-latest',
      }),
    });
    assert.equal(t2.status, 200);
    const t2Json = (await t2.json()) as { settings: { directorKeyMasked: string; multimodalKeyMasked: string } };
    assert.ok(!JSON.stringify(t2Json).includes(TEST_DIRECTOR_KEY));
    assert.ok(!JSON.stringify(t2Json).includes(TEST_MULTIMODAL_KEY));
    assert.match(t2Json.settings.directorKeyMasked, /^sk-d\*{4}7766$/);
    assert.match(t2Json.settings.multimodalKeyMasked, /^sk-d\*{4}3322$/);

    // Verify DATA_DIR migration: copy entire dataDirA -> dataDirMigrated and restart
    await server.close();
    fs.cpSync(dataDirA, dataDirMigrated, { recursive: true });
    server = await startStudioServer({ dataDir: dataDirMigrated, port: 3458, seedSample: false });
    baseUrl = `http://127.0.0.1:${server.port}`;
    const albumsRes = await fetch(`${baseUrl}/api/albums`);
    const albumsData = (await albumsRes.json()) as { albums: Array<{ id: string; title: string }> };
    assert.equal(albumsData.albums.length, 1);
    assert.equal(albumsData.albums[0]!.title, '川西新都桥 · Day 3');
    const settingsRes = await fetch(`${baseUrl}/api/settings`);
    const settingsData = (await settingsRes.json()) as { settings: { directorVerified: boolean; multimodalVerified: boolean } };
    assert.equal(settingsData.settings.directorVerified, true);
    assert.equal(settingsData.settings.multimodalVerified, true);
  });

  it('FLOW-02: 多设备导入、.LRF 复用、黑屏零云端废片初筛、时钟偏差校准与双轨落盘', async () => {
    mockAi.resetCounts();
    const addRootRes = await fetch(`${baseUrl}/api/albums/${albumId}/source-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '大疆+手机素材', rootPath: mediaDir, deviceHint: 'mixed' }),
    });
    assert.equal(addRootRes.status, 201);
    const addRootData = (await addRootRes.json()) as { sourceRoot: { id: string }; scan: { addedCount: number } };
    sourceRootId = addRootData.sourceRoot.id;
    assert.equal(addRootData.scan.addedCount, 3); // DJI_0001.MP4, IMG_4901.MP4, DJI_0003.MP4 (LRF skipped as standalone)

    // Adjust clock offset +60min (3600s)
    const offsetRes = await fetch(`${baseUrl}/api/source-roots/${sourceRootId}/clock-offset`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clockOffsetSec: 3600 }),
    });
    assert.equal(offsetRes.status, 200);
    const offsetJson = (await offsetRes.json()) as { sourceRoot: { clockOffsetSec: number } };
    assert.equal(offsetJson.sourceRoot.clockOffsetSec, 3600);

    // Start indexing
    const idxRes = await fetch(`${baseUrl}/api/albums/${albumId}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCost: true }),
    });
    assert.equal(idxRes.status, 202);
    const idxJson = (await idxRes.json()) as { jobId: string };
    const job = await waitForJobDone(baseUrl, idxJson.jobId);
    assert.equal(job.status, 'completed');

    const detailRes = await fetch(`${baseUrl}/api/albums/${albumId}`);
    const detail = (await detailRes.json()) as {
      album: { status: string };
      assets: Array<{
        id: string;
        filename: string;
        lrfStatus: string;
        qualityFlag: string;
        proxyRelPath: string | null;
        transcriptText: string;
        visualSummary: string;
        faceCenterX: number | null;
      }>;
    };
    assert.equal(detail.album.status, 'ready');
    const dji1 = detail.assets.find((a) => a.filename === 'DJI_0001.MP4')!;
    const img1 = detail.assets.find((a) => a.filename === 'IMG_4901.MP4')!;
    const black1 = detail.assets.find((a) => a.filename === 'DJI_0003.MP4')!;

    assert.equal(dji1.lrfStatus, 'reused');
    assert.equal(img1.lrfStatus, 'none');
    assert.ok(img1.proxyRelPath && fs.existsSync(path.join(dataDirMigrated, img1.proxyRelPath)));
    assert.equal(black1.qualityFlag, 'black');
    // Black clip must NOT call cloud VL API!
    assert.equal(mockAi.vlCalls, 2);
    assert.ok(!mockAi.vlFilenames.includes('DJI_0003.MP4'));
    assert.ok(img1.transcriptText.includes('鱼子西'));
    assert.ok(img1.visualSummary.length > 0);
    assert.ok(typeof img1.faceCenterX === 'number');

    // Verify silence segment >1.5s persisted in SQLite
    const segs = server.getDb().listTranscriptSegments(img1.id);
    assert.ok(segs.some((s) => s.isSilence && s.endMs - s.startMs > 1500));

    // Verify rescue black clip works
    const rescueRes = await fetch(`${baseUrl}/api/assets/${black1.id}/rescue`, { method: 'POST' });
    assert.equal(rescueRes.status, 200);
    // Revert back to black for clean next tests
    server.getDb().updateMediaAsset(black1.id, { rescuedByUser: false, qualityFlag: 'black', indexStatus: 'done' });
  });

  it('FLOW-03: AI 导演生成初稿、二轮改稿 Diff 摘要与撤销回滚版本', async () => {
    const genRes = await fetch(`${baseUrl}/api/albums/${albumId}/drafts/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instruction: '剪一条 5 分钟鱼子西日落 Vlog，突出山顶吐槽与日照金山',
        tier: 'long',
        aspectRatio: '9:16',
        musicMode: 'builtin',
      }),
    });
    assert.equal(genRes.status, 201);
    const genJson = (await genRes.json()) as { draft: { id: string }; version: { versionNo: number; content: ScriptContent } };
    longDraftId = genJson.draft.id;
    assert.equal(genJson.version.versionNo, 1);
    assert.ok(genJson.version.content.clips.length >= 2);
    assert.ok(genJson.version.content.clips.some((c) => c.alternatives.length > 0));

    // Round 2 revise: remove opening clip
    const revRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/revise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: '砍掉开头铺垫，直接进精彩段' }),
    });
    assert.equal(revRes.status, 200);
    const revJson = (await revRes.json()) as {
      status: string;
      diff: { removedCount: number; beforeDurationSec: number; afterDurationSec: number };
      version: { versionNo: number; content: ScriptContent };
    };
    assert.equal(revJson.status, 'applied');
    assert.equal(revJson.diff.removedCount, 1);
    assert.equal(revJson.version.versionNo, 2);
    assert.equal(revJson.version.content.clips.length, genJson.version.content.clips.length - 1);

    // Undo / rollback to v1
    const rbRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetVersionNo: 1 }),
    });
    assert.equal(rbRes.status, 200);
    const rbJson = (await rbRes.json()) as { version: { content: ScriptContent } };
    assert.equal(rbJson.version.content.clips.length, genJson.version.content.clips.length);
  });

  it('FLOW-04: 文稿删字保留 clipId + 同步裁切上层盖画面 + 错别字 + 仅静音 + 构图/配乐切换持久化', async () => {
    const getRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}`);
    const draftData = (await getRes.json()) as { version: { content: ScriptContent } };
    const content: ScriptContent = JSON.parse(JSON.stringify(draftData.version.content)) as ScriptContent;

    const arollClip = content.clips.find((c) => c.brollOverlays.length > 0) ?? content.clips[0]!;
    const origClipId = arollClip.clipId;
    // Simulate deleting 1 sentence via keepRanges without splitting clipId
    arollClip.keepRanges = [{ startMs: 0, endMs: 2200 }];
    arollClip.editedText = '鱼子西观景台太震撼了（已改错字）';
    arollClip.cropMode = 'blur_fit';
    arollClip.manuallyEdited = true;

    const otherClip = content.clips.find((c) => c.clipId !== origClipId);
    if (otherClip) otherClip.muteVideoOnly = true;

    const saveRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/manual-edit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, summary: '精修台删句与改错字' }),
    });
    assert.equal(saveRes.status, 200);
    const saved = (await saveRes.json()) as { version: { content: ScriptContent } };
    const savedAroll = saved.version.content.clips.find((c) => c.clipId === origClipId)!;
    assert.equal(savedAroll.clipId, origClipId);
    assert.equal(savedAroll.keepRanges.length, 1);
    assert.equal(savedAroll.editedText, '鱼子西观景台太震撼了（已改错字）');
    assert.equal(savedAroll.cropMode, 'blur_fit');
    // RULE-11: Upper B-roll overlay synced down to <= 2200ms
    if (savedAroll.brollOverlays[0]) {
      assert.ok(savedAroll.brollOverlays[0].durationMs <= 2200);
    }
  });

  it('FLOW-05: 高清原片 9:16（内置配乐+字幕）与 16:9（净音+字幕）真实 FFmpeg 套底导出、ffprobe 与抽帧取证', async () => {
    const visualDir = path.resolve(import.meta.dirname, '..', 'output', 'tests', 'visual');
    fs.mkdirSync(visualDir, { recursive: true });

    // 1. Export 9:16 with builtin music + subtitles
    const exp916 = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncWait: true }),
    });
    assert.equal(exp916.status, 200);
    const exp916Json = (await exp916.json()) as { ok: boolean; exportRelPath: string };
    assert.equal(exp916Json.ok, true);
    const mp4916 = path.join(dataDirMigrated, exp916Json.exportRelPath);
    assert.ok(fs.existsSync(mp4916));

    // Download via HTTP Range
    const dl916 = await fetch(`${baseUrl}/media/export/${albumId}/${path.basename(mp4916)}`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(dl916.status, 206);

    const probe916 = await probeVideo(mp4916);
    assert.equal(probe916.width, 1080);
    assert.equal(probe916.height, 1920);
    assert.equal(Math.round(probe916.fps), 30);
    assert.equal(probe916.videoCodec, 'h264');
    assert.equal(probe916.audioCodec, 'aac');

    // Extract frame at 5.5s (active speech clip) to visually inspect Chinese safe-zone subtitle
    execFileSync(getFfmpegBin(), [
      '-y', '-ss', '5.5', '-i', mp4916, '-frames:v', '1', path.join(visualDir, 'export-9x16-frame.png'),
    ], { stdio: 'ignore' });

    // 2. Switch to 16:9 + clean audio mode and export again
    const cur = (await (await fetch(`${baseUrl}/api/drafts/${longDraftId}`)).json()) as { version: { content: ScriptContent } };
    const landscapeScript: ScriptContent = { ...cur.version.content, aspectRatio: '16:9', musicMode: 'clean', subtitleEnabled: true };
    await fetch(`${baseUrl}/api/drafts/${longDraftId}/manual-edit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: landscapeScript, summary: '切横屏净音模式' }),
    });

    const exp169 = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncWait: true }),
    });
    assert.equal(exp169.status, 200);
    const exp169Json = (await exp169.json()) as { ok: boolean; exportRelPath: string };
    const mp4169 = path.join(dataDirMigrated, exp169Json.exportRelPath);
    const probe169 = await probeVideo(mp4169);
    assert.equal(probe169.width, 1920);
    assert.equal(probe169.height, 1080);
    assert.equal(Math.round(probe169.fps), 30);
    assert.equal(probe169.videoCodec, 'h264');
    assert.equal(probe169.audioCodec, 'aac');

    execFileSync(getFfmpegBin(), [
      '-y', '-ss', '5.5', '-i', mp4169, '-frames:v', '1', path.join(visualDir, 'export-16x9-frame.png'),
    ], { stdio: 'ignore' });
  });

  it('FLOW-06: 同专辑多版本双草稿独立切换 + 增量指纹去重 + 损坏文件 partial_ready 降级', async () => {
    // Create second short draft in the same album
    const shortRes = await fetch(`${baseUrl}/api/albums/${albumId}/drafts/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '35 秒短视频版', instruction: '快节奏短视频', tier: 'short' }),
    });
    assert.equal(shortRes.status, 201);
    const shortJson = (await shortRes.json()) as { draft: { id: string } };
    assert.notEqual(shortJson.draft.id, longDraftId);

    // Append 1 new valid video + 1 corrupt fake mp4
    genMp4(path.join(mediaDir, 'IMG_4999.MP4'), { w: 720, h: 1280, fps: 30, dur: 4, source: 'testsrc2', freq: 600 });
    fs.writeFileSync(path.join(mediaDir, 'BROKEN_9999.MP4'), 'NOT_A_VALID_MP4_FILE_CORRUPTED_BYTES');

    mockAi.resetCounts();
    const rescanRes = await fetch(`${baseUrl}/api/albums/${albumId}/source-roots/${sourceRootId}/rescan`, { method: 'POST' });
    assert.equal(rescanRes.status, 200);
    const rescanJson = (await rescanRes.json()) as { scan: { addedCount: number; skippedDuplicates: number; failedFiles: unknown[] } };
    assert.equal(rescanJson.scan.addedCount, 1);
    assert.equal(rescanJson.scan.skippedDuplicates, 3);
    assert.equal(rescanJson.scan.failedFiles.length, 1);

    // Trigger incremental indexing -> only IMG_4999 calls AI, BROKEN stays failed -> album partial_ready
    const idxRes = await fetch(`${baseUrl}/api/albums/${albumId}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCost: true }),
    });
    assert.equal(idxRes.status, 202);
    const idxJson = (await idxRes.json()) as { jobId: string };
    await waitForJobDone(baseUrl, idxJson.jobId);
    assert.equal(mockAi.vlCalls, 1); // Only the 1 new valid video!

    const albDetail = (await (await fetch(`${baseUrl}/api/albums/${albumId}`)).json()) as {
      album: { status: string };
      assets: Array<{ filename: string; indexStatus: string }>;
    };
    assert.equal(albDetail.album.status, 'partial_ready');
    assert.equal(albDetail.assets.find((a) => a.filename === 'BROKEN_9999.MP4')?.indexStatus, 'failed');

    // Remove the temporary extra files & failed asset so subsequent SHA checks match clean fixtures
    fs.unlinkSync(path.join(mediaDir, 'IMG_4999.MP4'));
    fs.unlinkSync(path.join(mediaDir, 'BROKEN_9999.MP4'));
  });

  it('FLOW-07: RULE-10 保留率与备选命中率精确核算 + >2 分钟闲置暂停计时 + 一键清空偏好', async () => {
    const db = server.getDb();
    const shortDraft = db.listDrafts(albumId).find((d) => d.tier === 'short')!;
    const latest = db.getLatestVersion(shortDraft.id)!;
    const content: ScriptContent = JSON.parse(JSON.stringify(latest.content)) as ScriptContent;

    // Simulate 1 clip kept with <=3s trim, 1 clip replaced via alternative
    if (content.clips[0]) {
      content.clips[0].sourceInMs = 500; // trim delta = 500ms <= 3000ms -> direct retained
    }
    if (content.clips[1]) {
      content.clips[1].replacedViaAlternative = true; // alt hit, NOT direct retained
    }

    const t0 = 1_700_000_000_000;
    await fetch(`${baseUrl}/api/drafts/${shortDraft.id}/manual-edit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, summary: '第1次编辑', simulatedNowMs: t0 }),
    });
    // 30s active edit -> should accumulate +30s
    await fetch(`${baseUrl}/api/drafts/${shortDraft.id}/manual-edit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, summary: '30秒后编辑', simulatedNowMs: t0 + 30_000 }),
    });
    // 5 minutes idle (>120s) -> must NOT accumulate 300s!
    const afterIdleRes = await fetch(`${baseUrl}/api/drafts/${shortDraft.id}/manual-edit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, summary: '闲置5分钟后编辑', simulatedNowMs: t0 + 330_000 }),
    });
    const afterIdle = (await afterIdleRes.json()) as { activeEditSec: number };
    assert.ok(afterIdle.activeEditSec >= 30 && afterIdle.activeEditSec < 60, `Expected ~30s active edit, got ${afterIdle.activeEditSec}`);

    // Export short draft to trigger RULE-10 eval metrics
    const expShort = await fetch(`${baseUrl}/api/drafts/${shortDraft.id}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncWait: true }),
    });
    assert.equal(expShort.status, 200);
    const expShortJson = (await expShort.json()) as { metric: { draftTier: string; directRetainRate: number; altHitRate: number } };
    assert.equal(expShortJson.metric.draftTier, 'short');
    assert.ok(expShortJson.metric.altHitRate > 0);
    assert.ok(expShortJson.metric.directRetainRate > 0 && expShortJson.metric.directRetainRate < 1);

    // Clear preferences
    const clearRes = await fetch(`${baseUrl}/api/settings/preferences/clear`, { method: 'POST' });
    assert.equal(clearRes.status, 200);
    const clearJson = (await clearRes.json()) as { preferences: { preferredAspectRatio: string } };
    assert.equal(clearJson.preferences.preferredAspectRatio, '9:16');
  });

  it('FLOW-08: 剪映专业版草稿导出/隐藏开关 + V2 SourceSliceResolver 非零偏移套底等价校验', async () => {
    // Unconfigured jianyingDraftDir -> 400
    const noDirRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export-jianying`, { method: 'POST' });
    assert.equal(noDirRes.status, 400);

    // Configure jianyingDraftDir -> 200 and generates valid draft_content.json + subtitles.srt
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jianyingDraftDir: jianyingDir }),
    });
    const jyRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export-jianying`, { method: 'POST' });
    assert.equal(jyRes.status, 200);
    const jyJson = (await jyRes.json()) as { draftJsonPath: string; srtPath: string };
    assert.ok(fs.existsSync(jyJson.draftJsonPath));
    assert.ok(fs.existsSync(jyJson.srtPath));
    const parsedJy = JSON.parse(fs.readFileSync(jyJson.draftJsonPath, 'utf8')) as { tracks: unknown[]; materials: { videos: unknown[] } };
    assert.ok(parsedJy.tracks.length >= 1 && parsedJy.materials.videos.length >= 1);

    // Clear jianyingDraftDir back
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jianyingDraftDir: '' }),
    });

    // V2 Boundary: SourceSliceResolver with baseOffsetMs=2000 vs full master slice [2500..4500]
    const masterPath = path.join(mediaDir, 'DJI_0001.MP4');
    const preSlicedSeg = path.join(tmpRoot, 'v2_presliced_from_2000ms.mp4');
    await sliceSourceVideo({ filePath: masterPath, inMs: 2000, outMs: 5000, baseOffsetMs: 0 }, preSlicedSeg);

    const outFromMaster = path.join(tmpRoot, 'slice_master.mp4');
    const outFromV2Seg = path.join(tmpRoot, 'slice_v2.mp4');
    await sliceSourceVideo({ filePath: masterPath, inMs: 2500, outMs: 4500, baseOffsetMs: 0 }, outFromMaster);
    await sliceSourceVideo({ filePath: preSlicedSeg, inMs: 2500, outMs: 4500, baseOffsetMs: 2000 }, outFromV2Seg);

    const p1 = await probeVideo(outFromMaster);
    const p2 = await probeVideo(outFromV2Seg);
    assert.ok(Math.abs(p1.durationMs - p2.durationMs) <= 50, `Expected <=50ms diff, got ${Math.abs(p1.durationMs - p2.durationMs)}ms`);
  });

  it('RISK-01 & RISK-06: 源目录原片 100% 只读零改动、换盘重绑指纹冲突拦截、拔卡缺失原片 422 硬拒绝', async () => {
    // Verify original media files SHA-256 unchanged
    for (const [fname, expectedSha] of initialShas.entries()) {
      assert.equal(sha256File(path.join(mediaDir, fname)), expectedSha, `Original file ${fname} was mutated!`);
    }

    // RISK-01: Rebind to directory where DJI_0001.MP4 has DIFFERENT content -> 409 conflict
    const fakeRebindDir = path.join(tmpRoot, 'fake-rebind');
    fs.mkdirSync(fakeRebindDir, { recursive: true });
    genMp4(path.join(fakeRebindDir, 'DJI_0001.MP4'), { w: 1280, h: 720, fps: 30, dur: 2, source: 'smptebars', freq: 300 });
    fs.copyFileSync(path.join(mediaDir, 'IMG_4901.MP4'), path.join(fakeRebindDir, 'IMG_4901.MP4'));
    fs.copyFileSync(path.join(mediaDir, 'DJI_0003.MP4'), path.join(fakeRebindDir, 'DJI_0003.MP4'));

    const rebindRes = await fetch(`${baseUrl}/api/source-roots/${sourceRootId}/rebind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newRootPath: fakeRebindDir }),
    });
    assert.equal(rebindRes.status, 409);
    const rebindJson = (await rebindRes.json()) as { conflicts: Array<{ filename: string }> };
    assert.ok(rebindJson.conflicts.some((c) => c.filename === 'DJI_0001.MP4'));

    // RISK-06: Temporarily rename DJI_0001.MP4 (simulate unplugged SD card while 480p proxy exists) -> 422 hard reject
    const origDji = path.join(mediaDir, 'DJI_0001.MP4');
    const hiddenDji = path.join(tmpRoot, 'DJI_0001_UNPLUGGED.MP4');
    fs.renameSync(origDji, hiddenDji);
    try {
      const expFail = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ syncWait: true }),
      });
      assert.equal(expFail.status, 422);
      const expFailJson = (await expFail.json()) as { missingFiles?: string[] };
      assert.ok(expFailJson.missingFiles?.some((f) => f.includes('DJI_0001.MP4')));
    } finally {
      fs.renameSync(hiddenDji, origDji);
    }
  });

  it('RISK-02: 异常大疆 .LRF（无音轨 + 时长偏差 >0.5s）自动降级原片抽取音频与 480p 代理', async () => {
    const albRes = await fetch(`${baseUrl}/api/albums`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '异常 LRF 降级测试专辑' }),
    });
    const { album } = (await albRes.json()) as { album: { id: string } };
    await fetch(`${baseUrl}/api/albums/${album.id}/source-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '异常LRF卡', rootPath: mediaLrfRiskDir, deviceHint: 'dji' }),
    });
    const idxRes = await fetch(`${baseUrl}/api/albums/${album.id}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCost: true }),
    });
    const { jobId } = (await idxRes.json()) as { jobId: string };
    const job = await waitForJobDone(baseUrl, jobId);
    assert.equal(job.status, 'completed');

    const det = (await (await fetch(`${baseUrl}/api/albums/${album.id}`)).json()) as {
      assets: Array<{ filename: string; lrfStatus: string; audioRelPath: string | null; indexStatus: string }>;
    };
    const noAudioLrf = det.assets.find((a) => a.filename === 'DJI_0002.MP4')!;
    const badDurLrf = det.assets.find((a) => a.filename === 'DJI_0004.MP4')!;
    assert.equal(noAudioLrf.lrfStatus, 'fallback_audio');
    assert.ok(noAudioLrf.audioRelPath);
    assert.equal(noAudioLrf.indexStatus, 'done');
    assert.equal(badDurLrf.lrfStatus, 'fallback_proxy');
    assert.ok(badDurLrf.audioRelPath);
    assert.equal(badDurLrf.indexStatus, 'done');
  });

  it('RISK-03: 费用提醒阈值与自定义端点 >3 小时熔断（确认前 0 次云端调用）', async () => {
    const albRes = await fetch(`${baseUrl}/api/albums`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '费用熔断测试专辑' }),
    });
    const { album } = (await albRes.json()) as { album: { id: string } };
    await fetch(`${baseUrl}/api/albums/${album.id}/source-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '测试素材', rootPath: mediaLrfRiskDir, deviceHint: 'dji' }),
    });

    // 1. Set threshold = 0.01 CNY -> must require confirmation with 0 AI calls
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ costAlertThresholdCny: 0.01 }),
    });
    mockAi.resetCounts();
    const res1 = await fetch(`${baseUrl}/api/albums/${album.id}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCost: false }),
    });
    assert.equal(res1.status, 402);
    assert.equal(mockAi.asrCalls, 0);
    assert.equal(mockAi.vlCalls, 0);

    // 2. Switch to custom provider + >3 hours simulated duration -> must require confirmation with isCustomPricing=true & 0 AI calls
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ multimodalProvider: 'custom', costAlertThresholdCny: 20 }),
    });
    const res2 = await fetch(`${baseUrl}/api/albums/${album.id}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCost: false, simulatedDurationSec: 12000 }),
    });
    assert.equal(res2.status, 402);
    const json2 = (await res2.json()) as { estimate: { isCustomPricing: boolean } };
    assert.equal(json2.estimate.isCustomPricing, true);
    assert.equal(mockAi.asrCalls, 0);
    assert.equal(mockAi.vlCalls, 0);

    // Restore dashscope provider pointing to local mock server
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ multimodalProvider: 'dashscope', multimodalBaseUrl: mockAi.baseUrl, costAlertThresholdCny: 10 }),
    });
  });

  it('RISK-04: 并发互斥 409、磁盘 <2GB 拦截 507、取消导出清理临时目录、异常中断重启标 paused', async () => {
    // 1. Disk < 2GB precheck -> 507
    const lowDisk = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ simulatedFreeBytes: 500 * 1024 * 1024 }),
    });
    assert.equal(lowDisk.status, 507);

    // 2. Async export + immediate duplicate -> 409 + cancel cleans tempDir
    const e1 = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncWait: false }),
    });
    assert.equal(e1.status, 202);
    const { jobId } = (await e1.json()) as { jobId: string };

    const e2 = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncWait: false }),
    });
    assert.equal(e2.status, 409);

    const cancelRes = await fetch(`${baseUrl}/api/jobs/${jobId}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fs.existsSync(path.join(dataDirMigrated, 'tmp', `export-${jobId}`)), false);

    // 3. Simulate interrupted running job across server restart -> auto-marked paused
    const running = server.getDb().tryStartJob({ albumId, type: 'index', totalItems: 3, stage: '模拟崩溃中断中' });
    assert.equal(running.started, true);
    await server.close();
    server = await startStudioServer({ dataDir: dataDirMigrated, port: 3459, seedSample: false });
    baseUrl = `http://127.0.0.1:${server.port}`;
    const recoveredJob = server.getDb().getJob(running.job.id);
    assert.equal(recoveredJob?.status, 'paused');
  });

  it('RISK-05: RULE-06 手工修改冲突二次确认保护 + RULE-11 短 B-roll 自动回退底层 A-roll 画面', async () => {
    // Ensure clip[1] is marked manuallyEdited=true
    const cur = (await (await fetch(`${baseUrl}/api/drafts/${longDraftId}`, { headers: { Connection: 'close' } })).json()) as { version: { content: ScriptContent } };
    const edited: ScriptContent = JSON.parse(JSON.stringify(cur.version.content)) as ScriptContent;
    if (edited.clips[1]) {
      edited.clips[1].manuallyEdited = true;
      edited.clips[1].editedText = '我亲手改过的第 2 段文案';
    }
    // Also set a 2s short B-roll overlay on a 5s A-roll clip to verify RULE-11 fallback
    const targetAroll = edited.clips[0]!;
    targetAroll.keepRanges = [];
    targetAroll.sourceInMs = 0;
    targetAroll.sourceOutMs = 5000;
    const altAssetId = edited.clips[1]?.assetId ?? targetAroll.assetId;
    targetAroll.brollOverlays = [{
      overlayId: 'ov-short-broll',
      assetId: altAssetId,
      assetLabel: '短空镜测试',
      offsetMs: 0,
      durationMs: 2000,
      sourceInMs: 0,
      sourceOutMs: 2000,
      cropMode: 'face_center',
    }];
    await fetch(`${baseUrl}/api/drafts/${longDraftId}/manual-edit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: edited, summary: '标记手工修改并设短 B-roll' }),
    });

    // AI revise attempting to rewrite clip 2 -> must pause with requires_confirmation!
    const conflictRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/revise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: '帮我改写第 2 段口播文案' }),
    });
    assert.equal(conflictRes.status, 200);
    const conflictJson = (await conflictRes.json()) as { status: string; diff: { conflictedClipIds: string[] }; candidate: ScriptContent };
    assert.equal(conflictJson.status, 'requires_confirmation');
    assert.ok(conflictJson.diff.conflictedClipIds.length >= 1);

    // Export with short 2s B-roll on 5s A-roll -> succeeds and total duration covers full A-roll without freezing!
    const expRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncWait: true }),
    });
    assert.equal(expRes.status, 200);
    const expJson = (await expRes.json()) as { exportRelPath: string };
    const probed = await probeVideo(path.join(dataDirMigrated, expJson.exportRelPath));
    assert.ok(probed.durationMs >= 4500, `Expected full A-roll duration >=4500ms, got ${probed.durationMs}`);
  });

  it('RISK-07: 局域网口令门禁覆盖 /api/* 与 /media/*、5次错锁 429、secrets.json 0600 权限、零明文 Key、AI 401/429 立即中止队列', async () => {
    // 1. secrets.json permission is 0600
    const secStat = fs.statSync(path.join(dataDirMigrated, 'secrets.json'));
    assert.equal(secStat.mode & 0o777, 0o600);

    // 2. Enable LAN with passcode
    const enableLan = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ lanEnabled: true, lanPasscode: '8866' }),
    });
    assert.equal(enableLan.status, 200);
    await new Promise((r) => setTimeout(r, 150));

    const lanHeaders = { 'x-test-remote-ip': '192.168.1.88', Connection: 'close' };
    // Without cookie -> 401 on /api/albums AND /media/proxy/...
    const rApi = await fetch(`${baseUrl}/api/albums`, { headers: lanHeaders });
    assert.equal(rApi.status, 401);
    const rMedia = await fetch(`${baseUrl}/media/proxy/${albumId}/any.mp4`, { headers: lanHeaders });
    assert.equal(rMedia.status, 401);

    // 5 failed logins -> 429 lockout
    for (let i = 0; i < 4; i++) {
      const bad = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { ...lanHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: '0000' }),
      });
      assert.equal(bad.status, 401);
    }
    const fifth = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { ...lanHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '0000' }),
    });
    assert.equal(fifth.status, 429);

    // Another LAN IP logs in with correct passcode -> cookie grants access
    const lan2 = { 'x-test-remote-ip': '192.168.1.99' };
    const okLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { ...lan2, 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '8866' }),
    });
    assert.equal(okLogin.status, 200);
    const setCookieHeader = okLogin.headers.get('set-cookie') ?? '';
    assert.ok(setCookieHeader.includes('HttpOnly'));
    const cookiePair = setCookieHeader.split(';')[0]!;
    const authed = await fetch(`${baseUrl}/api/albums`, { headers: { ...lan2, Cookie: cookiePair } });
    assert.equal(authed.status, 200);

    // Disable LAN back to loopback
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ lanEnabled: false }),
    });
    await new Promise((r) => setTimeout(r, 150));

    // 3. External AI 401/429 immediately aborts remaining queue
    const alb429 = (await (await fetch(`${baseUrl}/api/albums`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '429 中止测试' }),
    })).json()) as { album: { id: string } };
    await fetch(`${baseUrl}/api/albums/${alb429.album.id}/source-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: '测试', rootPath: mediaLrfRiskDir, deviceHint: 'dji' }),
    });

    mockAi.failStatus = 429;
    const j429 = (await (await fetch(`${baseUrl}/api/albums/${alb429.album.id}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCost: true }),
    })).json()) as { jobId: string };
    const res429 = await waitForJobDone(baseUrl, j429.jobId);
    mockAi.failStatus = null;
    assert.equal(res429.status, 'failed');
    assert.match(String(res429.errorMsg ?? ''), /限流|额度/);

    // 4. Zero plaintext API keys in settings response or SQLite DB file
    const settingsDump = await (await fetch(`${baseUrl}/api/settings`)).text();
    assert.ok(!settingsDump.includes(TEST_DIRECTOR_KEY));
    assert.ok(!settingsDump.includes(TEST_MULTIMODAL_KEY));
    const dbBytes = fs.readFileSync(path.join(dataDirMigrated, 'studio.db'));
    assert.equal(dbBytes.includes(Buffer.from(TEST_DIRECTOR_KEY)), false);
    assert.equal(dbBytes.includes(Buffer.from(TEST_MULTIMODAL_KEY)), false);

    // 5. Security regression (P0-1 & P0-2): Path traversal on /media/* and DELETE /api/albums/:id MUST be blocked!
    const travMedia = await fetch(`${baseUrl}/media/proxy/a/..%2f..%2fsecrets.json`);
    assert.ok(travMedia.status === 400 || travMedia.status === 404, `Expected 400/404 for traversal, got ${travMedia.status}`);
    assert.ok(!(await travMedia.text()).includes(TEST_DIRECTOR_KEY));

    const canaryDir = path.join(dataDirMigrated, 'canary-do-not-delete');
    fs.mkdirSync(canaryDir, { recursive: true });
    const travDel = await fetch(`${baseUrl}/api/albums/..%2fcanary-do-not-delete`, { method: 'DELETE' });
    assert.ok(travDel.status === 400 || travDel.status === 404, `Expected 400/404 for delete traversal, got ${travDel.status}`);
    assert.equal(fs.existsSync(canaryDir), true, 'Traversal DELETE must NEVER delete directories outside album scope');
    fs.rmSync(canaryDir, { recursive: true, force: true });

    // 6. Security regression (P1-3): Short passcode rejected (400) & changing passcode revokes active sessions
    const shortPassRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lanEnabled: true, lanPasscode: '12' }),
    });
    assert.equal(shortPassRes.status, 400);

    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ lanEnabled: true, lanPasscode: '8866' }),
    });
    await new Promise((r) => setTimeout(r, 150));
    const loginBefore = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'x-test-remote-ip': '192.168.1.77', 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ passcode: '8866' }),
    });
    assert.equal(loginBefore.status, 200);
    const oldCookie = (loginBefore.headers.get('set-cookie') ?? '').split(';')[0]!;
    // Change passcode -> oldCookie MUST be revoked!
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ lanPasscode: '9977' }),
    });
    const afterRevoke = await fetch(`${baseUrl}/api/albums`, {
      headers: { 'x-test-remote-ip': '192.168.1.77', Cookie: oldCookie, Connection: 'close' },
    });
    assert.equal(afterRevoke.status, 401);
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({ lanEnabled: false }),
    });
    await new Promise((r) => setTimeout(r, 150));
  });

  it('V2-01 & V2-02: 多帧密集场记落库 + 一键重扫 + 会反问制片导演多轮对齐', async () => {
    // V2-01: Verify dense multi-frame visual_segments (>= 2 per valid clip) persisted in SQLite
    const assets = server.getDb().listMediaAssets(albumId);
    const validDji = assets.find((a) => a.filename === 'DJI_0001.MP4')!;
    const vSegs = server.getDb().listVisualSegments(validDji.id);
    assert.ok(vSegs.length >= 2, `Expected >=2 dense visual segments, got ${vSegs.length}`);
    assert.ok(vSegs[0]!.startMs < vSegs[1]!.startMs);

    // V2-01b: reanalyzeVisuals skips redundant ASR & proxy regen, only re-runs dense multi-frame VL
    mockAi.resetCounts();
    const rescanRes = await fetch(`${baseUrl}/api/albums/${albumId}/index`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmCost: true, reanalyzeVisuals: true }),
    });
    assert.equal(rescanRes.status, 202);
    const rescanJson = (await rescanRes.json()) as { jobId: string };
    const rescanJob = await waitForJobDone(baseUrl, rescanJson.jobId);
    assert.equal(rescanJob.status, 'completed');
    assert.equal(mockAi.asrCalls, 0, 'reanalyzeVisuals must NOT waste ASR quota on already-indexed clips');
    assert.ok(mockAi.vlCalls >= 2, 'reanalyzeVisuals must re-run multi-frame VL');

    // V2-02: Vague user message -> AI Producer asks clarifying question with quickReplies
    const askRes = await fetch(`${baseUrl}/api/albums/${albumId}/director/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', text: '帮我剪一下这段旅行视频' }],
        hasExistingDraft: false,
      }),
    });
    assert.equal(askRes.status, 200);
    const askJson = (await askRes.json()) as { action: string; reply: string; quickReplies: string[] };
    assert.equal(askJson.action, 'ask');
    assert.ok(askJson.quickReplies.length >= 2);

    // Follow-up with clear style -> AI Producer switches to execute
    const execRes = await fetch(`${baseUrl}/api/albums/${albumId}/director/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'user', text: '帮我剪一下这段旅行视频' },
          { role: 'assistant', text: askJson.reply },
          { role: 'user', text: '要纪录片克制风（像蕾儿乔什），加旁白和科普卡' },
        ],
        hasExistingDraft: false,
      }),
    });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as { action: string; proposedBrief?: string };
    assert.equal(execJson.action, 'execute');
    assert.ok((execJson.proposedBrief ?? '').length > 0);
  });

  it('V2-03 & V2-04 & V2-05: 真人旁白降噪挂载 + 百炼TTS地址推导 + 矢量磨砂科普卡/片头大卡/45°折线标注 + 调色叠化音效真导出与抽帧取证', async () => {
    // V2-03a: Verify Bailian workspace TTS endpoint derivation
    const ttsUrl = deriveDashScopeTtsUrl('https://ws-wmj8urlbpbkly04l.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    assert.equal(
      ttsUrl,
      'https://ws-wmj8urlbpbkly04l.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    );

    // V2-05: Verify hardware/software video encoder resolution
    const enc = await resolveVideoEncoder();
    assert.ok(enc === 'h264_videotoolbox' || enc === 'libx264');

    // Prepare a rich V2 documentary script (蕾儿乔什看世界 aesthetic) with opening_slate + doc_card + spotlight + SFX + colorGrade + dissolve
    const cur = (await (await fetch(`${baseUrl}/api/drafts/${longDraftId}`)).json()) as { version: { content: ScriptContent } };
    const v2Script: ScriptContent = JSON.parse(JSON.stringify(cur.version.content)) as ScriptContent;
    v2Script.aspectRatio = '9:16';
    v2Script.stylePreset = 'documentary';
    v2Script.colorGrade = 'warm_savanna';
    v2Script.transitionStyle = 'dissolve';
    v2Script.denoiseEnabled = true;
    v2Script.musicMode = 'builtin';
    v2Script.subtitleEnabled = true;

    if (v2Script.clips[0]) {
      v2Script.clips[0].sourceInMs = 0;
      v2Script.clips[0].sourceOutMs = 2600;
      v2Script.clips[0].keepRanges = [{ startMs: 0, endMs: 2600 }];
      v2Script.clips[0].brollOverlays = [];
      v2Script.clips[0].narrationText = '清晨的黄海湿地薄雾未散，我们终于在芦苇荡深处与野生麋鹿群重逢。';
      v2Script.clips[0].graphicCard = {
        kind: 'opening_slate',
        title: '盐城 · 荒野重逢',
        subtitle: '江苏黄海湿地的野生麋鹿与守护者',
        badge: 'FIELD NOTES · 01',
      };
      v2Script.clips[0].spotlights = [];
      v2Script.clips[0].sfxCue = 'whoosh';
    }
    if (v2Script.clips[1]) {
      v2Script.clips[1].sourceInMs = 0;
      v2Script.clips[1].sourceOutMs = 2600;
      v2Script.clips[1].keepRanges = [{ startMs: 0, endMs: 2600 }];
      v2Script.clips[1].brollOverlays = [];
      v2Script.clips[1].narrationText = '它们曾在这片土地上绝迹百年，如今重新成为湿地里最安静的主人。';
      v2Script.clips[1].graphicCard = {
        kind: 'doc_card',
        title: '野生麋鹿 · 国家一级保护',
        subtitle: '曾在本土绝迹百年，如今在黄海湿地重归荒野',
        badge: 'DAY 01 · 江苏盐城',
      };
      v2Script.clips[1].spotlights = [{
        label: '野生麋鹿群',
        targetQuery: '麋鹿',
        x: 0.56,
        y: 0.52,
        locatedByVision: true,
      }];
      v2Script.clips[1].sfxCue = 'chime';
    }

    const saveV2 = await fetch(`${baseUrl}/api/drafts/${longDraftId}/manual-edit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: v2Script, summary: 'V2 纪录片级视觉包装与音效测试' }),
    });
    assert.equal(saveV2.status, 200);

    // V2-03b: Synthesize a real 3.5s WAV speech-like recording (longer than 2.6s clip!) & verify auto-extend + user_record protection
    const sampleVoWav = path.join(os.tmpdir(), `v2-vo-${Date.now()}.wav`);
    execFileSync(getFfmpegBin(), [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=3.5',
      '-ar', '44100', '-ac', '1', sampleVoWav,
    ], { stdio: 'ignore' });
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(sampleVoWav)], { type: 'audio/wav' }), 'my-narration.wav');
    const voUploadRes = await fetch(`${baseUrl}/api/drafts/${longDraftId}/clips/${v2Script.clips[0]!.clipId}/voiceover`, {
      method: 'POST',
      body: form,
    });
    assert.equal(voUploadRes.status, 200);
    const voUploadJson = (await voUploadRes.json()) as {
      ok: boolean;
      voiceoverRelPath: string;
      durationMs: number;
      version: { content: ScriptContent };
    };
    assert.equal(voUploadJson.ok, true);
    assert.ok(voUploadJson.durationMs >= 3200);
    // Clip 0 must auto-extend beyond 2600ms so voiceover is not chopped mid-sentence!
    const extendedClip0 = voUploadJson.version.content.clips[0]!;
    assert.ok(extendedClip0.sourceOutMs >= 3500, `Expected clip auto-extend >=3500ms, got ${extendedClip0.sourceOutMs}`);
    const voStreamRes = await fetch(`${baseUrl}/media/voiceover/${albumId}/${encodeURIComponent(path.basename(voUploadJson.voiceoverRelPath))}`);
    assert.equal(voStreamRes.status, 200);
    fs.rmSync(sampleVoWav, { force: true });

    // Verify tts-all protects user_record clip (does not overwrite her voice!)
    const ttsAllProt = await fetch(`${baseUrl}/api/drafts/${longDraftId}/tts-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice: 'Ethan' }),
    });
    // Clip 1 has narrationText and mock server doesn't implement DashScope TTS so clip 1 errors cleanly OR clip 0 stays user_record
    const afterTtsDraft = (await (await fetch(`${baseUrl}/api/drafts/${longDraftId}`)).json()) as { version: { content: ScriptContent } };
    assert.equal(afterTtsDraft.version.content.clips[0]!.voiceoverSource, 'user_record');
    assert.equal(afterTtsDraft.version.content.clips[0]!.voiceoverRelPath, voUploadJson.voiceoverRelPath);
    assert.ok(ttsAllProt.status === 200 || ttsAllProt.status === 400);

    // Verify reviseScriptWithInstruction preserves user's voiceoverRelPath when narration didn't change
    const revKeepVo = await fetch(`${baseUrl}/api/drafts/${longDraftId}/revise`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: '把节奏微调一下', forceApply: true }),
    });
    assert.equal(revKeepVo.status, 200);
    const afterRevDraft = (await (await fetch(`${baseUrl}/api/drafts/${longDraftId}`)).json()) as { version: { content: ScriptContent } };
    assert.equal(afterRevDraft.version.content.clips[0]!.voiceoverRelPath, voUploadJson.voiceoverRelPath);
    assert.equal(afterRevDraft.version.content.clips[0]!.voiceoverSource, 'user_record');

    // V2-04: Full real 1080x1920 documentary export with vector PNG overlays + color grade + xfade + SFX + VO + BGM
    const expV2 = await fetch(`${baseUrl}/api/drafts/${longDraftId}/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ syncWait: true }),
    });
    assert.equal(expV2.status, 200);
    const expV2Json = (await expV2.json()) as { ok: boolean; exportRelPath: string };
    assert.equal(expV2Json.ok, true);
    const mp4V2 = path.join(dataDirMigrated, expV2Json.exportRelPath);
    const probeV2 = await probeVideo(mp4V2);
    assert.equal(probeV2.width, 1080);
    assert.equal(probeV2.height, 1920);
    assert.equal(probeV2.videoCodec, 'h264');
    assert.equal(probeV2.audioCodec, 'aac');

    // Extract 2 verification frames into output/tests/visual/ for human/AI visual inspection!
    const visualDir = path.resolve(import.meta.dirname, '..', 'output', 'tests', 'visual');
    fs.mkdirSync(visualDir, { recursive: true });
    execFileSync(getFfmpegBin(), [
      '-y', '-ss', '1.2', '-i', mp4V2, '-frames:v', '1', path.join(visualDir, 'v2-opening-slate.png'),
    ], { stdio: 'ignore' });
    execFileSync(getFfmpegBin(), [
      '-y', '-ss', '3.5', '-i', mp4V2, '-frames:v', '1', path.join(visualDir, 'v2-doc-card-spotlight.png'),
    ], { stdio: 'ignore' });
    assert.ok(fs.existsSync(path.join(visualDir, 'v2-opening-slate.png')));
    assert.ok(fs.existsSync(path.join(visualDir, 'v2-doc-card-spotlight.png')));
  });
});

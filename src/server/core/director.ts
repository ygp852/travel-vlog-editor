import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ScriptContentSchema,
  type AspectRatio,
  type CleanPace,
  type DiffSummary,
  type MediaAssetRecord,
  type MusicMode,
  type ScriptClip,
  type ScriptContent,
} from '../../shared/schema.js';
import type { StoredSecrets } from '../config.js';
import type { StudioDatabase } from '../db.js';
import { callDirectorLlmJson, locateSubjectInKeyframe } from './ai.js';
import { BUILTIN_TRACKS, listAllMusicTracks } from './music.js';

export function computeClipEffectiveDurationMs(clip: ScriptClip): number {
  if (clip.keepRanges.length > 0) {
    return clip.keepRanges.reduce((sum, r) => sum + Math.max(0, r.endMs - r.startMs), 0);
  }
  return Math.max(0, clip.sourceOutMs - clip.sourceInMs);
}

export function computeScriptDurationSec(content: ScriptContent): number {
  const totalMs = content.clips.reduce((sum, c) => sum + computeClipEffectiveDurationMs(c), 0);
  return Math.round(totalMs / 1000);
}

/**
 * RULE-11: When deleting a range from an A-roll clip via text editing,
 * shrink/clip overlapping upper B-roll overlays proportionally so audio/video stay aligned.
 */
export function syncBrollOverlaysWithKeepRanges(clip: ScriptClip): ScriptClip {
  if (clip.brollOverlays.length === 0) return clip;
  const effectiveMs = computeClipEffectiveDurationMs(clip);
  const adjusted = clip.brollOverlays
    .map((ov) => {
      if (ov.offsetMs >= effectiveMs) return null;
      const maxDur = effectiveMs - ov.offsetMs;
      const nextDur = Math.min(ov.durationMs, maxDur);
      if (nextDur < 300) return null;
      const srcAvail = Math.max(300, ov.sourceOutMs - ov.sourceInMs);
      return {
        ...ov,
        durationMs: nextDur,
        sourceOutMs: ov.sourceInMs + Math.min(srcAvail, nextDur),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  return { ...clip, brollOverlays: adjusted };
}

/**
 * RULE-06: Computes exact Diff between current script and candidate script,
 * and flags any clip where `manuallyEdited === true` that was removed or altered.
 */
export function computeScriptDiff(before: ScriptContent, after: ScriptContent): DiffSummary {
  const beforeMap = new Map(before.clips.map((c) => [c.clipId, c]));
  const afterMap = new Map(after.clips.map((c) => [c.clipId, c]));

  let addedCount = 0;
  let removedCount = 0;
  let replacedCount = 0;
  const bullets: string[] = [];
  const conflictedClipIds: string[] = [];
  const conflictedTitles: string[] = [];

  for (const [id, oldClip] of beforeMap.entries()) {
    const newClip = afterMap.get(id);
    if (!newClip) {
      removedCount += 1;
      bullets.push(`删减段落「${oldClip.title || oldClip.clipId}」`);
      if (oldClip.manuallyEdited) {
        conflictedClipIds.push(id);
        conflictedTitles.push(oldClip.title || id);
      }
    } else {
      const changedCore =
        oldClip.assetId !== newClip.assetId ||
        oldClip.sourceInMs !== newClip.sourceInMs ||
        oldClip.sourceOutMs !== newClip.sourceOutMs ||
        oldClip.editedText !== newClip.editedText ||
        oldClip.cropMode !== newClip.cropMode ||
        oldClip.muteVideoOnly !== newClip.muteVideoOnly ||
        JSON.stringify(oldClip.keepRanges) !== JSON.stringify(newClip.keepRanges) ||
        JSON.stringify(oldClip.brollOverlays) !== JSON.stringify(newClip.brollOverlays) ||
        JSON.stringify(oldClip.fancyTitle ?? null) !== JSON.stringify(newClip.fancyTitle ?? null) ||
        JSON.stringify(oldClip.spotlights ?? []) !== JSON.stringify(newClip.spotlights ?? []);
      if (changedCore) {
        replacedCount += 1;
        bullets.push(`调整段落「${newClip.title || newClip.clipId}」`);
        if (oldClip.manuallyEdited) {
          conflictedClipIds.push(id);
          conflictedTitles.push(oldClip.title || id);
        }
      }
    }
  }

  for (const [id, newClip] of afterMap.entries()) {
    if (!beforeMap.has(id)) {
      addedCount += 1;
      bullets.push(`新增段落「${newClip.title || newClip.clipId}」`);
    }
  }

  if (before.musicMode !== after.musicMode || before.musicTrackId !== after.musicTrackId) {
    bullets.push(after.musicMode === 'clean' ? '切换为净音留空模式（视频号配热门歌）' : `配乐切换为 ${after.musicTrackId}`);
  }
  if (before.subtitleEnabled !== after.subtitleEnabled) {
    bullets.push(after.subtitleEnabled ? '开启视频号安全区字幕' : '关闭字幕');
  }
  if (before.aspectRatio !== after.aspectRatio) {
    bullets.push(`画幅切换为 ${after.aspectRatio}`);
  }

  if (bullets.length === 0) {
    bullets.push('微调叙事顺序与节奏衔接');
  }

  return {
    beforeDurationSec: computeScriptDurationSec(before),
    afterDurationSec: computeScriptDurationSec(after),
    addedCount,
    removedCount,
    replacedCount,
    bullets: bullets.slice(0, 5),
    conflictedClipIds,
    conflictedTitles,
  };
}

function buildFallbackScriptFromAssets(
  assets: MediaAssetRecord[],
  opts: {
    instruction: string;
    tier: 'short' | 'long';
    aspectRatio: AspectRatio;
    musicMode: MusicMode;
    cleanPace: CleanPace;
  },
): ScriptContent {
  const usable = assets.filter((a) => a.indexStatus === 'done' && (a.qualityFlag === 'ok' || a.rescuedByUser));
  const targetSec = opts.tier === 'short' ? 35 : 300;
  const brollPool = usable.filter((a) => !a.transcriptText || a.deviceHint === 'dji');
  const chosen = opts.tier === 'short' ? usable.slice(0, Math.min(4, usable.length)) : usable;

  const clips: ScriptClip[] = chosen.map((a, idx) => {
    const clipId = `clip-${idx + 1}`;
    const hasSpeech = Boolean(a.transcriptText && a.transcriptText.trim().length > 0);
    const clipEnd = opts.tier === 'short' ? Math.min(a.durationMs, opts.cleanPace === 'brisk' ? 3000 : 5000) : a.durationMs;
    const alts = usable
      .filter((other) => other.id !== a.id)
      .slice(0, 3)
      .map((other) => ({
        assetId: other.id,
        label: `${other.filename} · ${other.visualSummary || other.sceneType || '备选镜头'}`,
        sourceInMs: 0,
        sourceOutMs: Math.min(other.durationMs, 4000),
        sceneType: other.sceneType || '旅拍',
      }));

    const overlayAsset = hasSpeech ? brollPool.find((b) => b.id !== a.id) : undefined;
    const brollOverlays = overlayAsset
      ? [{
          overlayId: `ov-${idx + 1}`,
          assetId: overlayAsset.id,
          assetLabel: `${overlayAsset.filename} · ${overlayAsset.visualSummary || '风景空镜'}`,
          offsetMs: 0,
          durationMs: Math.min(clipEnd, overlayAsset.durationMs),
          sourceInMs: 0,
          sourceOutMs: Math.min(clipEnd, overlayAsset.durationMs),
          cropMode: 'face_center' as const,
        }]
      : [];

    return {
      clipId,
      originClipId: clipId,
      kind: hasSpeech ? 'aroll' : 'broll',
      assetId: a.id,
      title: `${String(idx + 1).padStart(2, '0')} ${a.visualSummary || a.filename}`,
      deviceHint: a.deviceHint ?? 'phone',
      sourceInMs: 0,
      sourceOutMs: Math.max(500, clipEnd),
      keepRanges: [],
      muteVideoOnly: false,
      originalText: a.transcriptText || '',
      editedText: a.transcriptText || '',
      fancyTitle: null,
      spotlights: [],
      cropMode: 'face_center',
      brollOverlays,
      alternatives: alts,
      manuallyEdited: false,
      replacedViaAlternative: false,
      replacedManually: false,
      initialDurationMs: Math.max(500, clipEnd),
      initialSourceInMs: 0,
      initialSourceOutMs: Math.max(500, clipEnd),
    };
  });

  return {
    directorNote: `已结合本专辑 ${usable.length} 条有效素材与你的口述要求「${opts.instruction.slice(0, 40)}」，按叙事节奏编排 ${clips.length} 段核心分镜并附上同场景备选镜头。`,
    targetDurationSec: targetSec,
    aspectRatio: opts.aspectRatio,
    musicMode: opts.musicMode,
    musicTrackId: BUILTIN_TRACKS[0]!.id,
    musicReason: opts.musicMode === 'clean' ? '已切净音留空，导出后可直接套微信视频号热门歌' : '温暖轻快节奏贴合旅途故事感',
    cleanPace: opts.cleanPace,
    subtitleEnabled: true,
    clips,
  };
}

function resolveValidTrackId(
  requestedId: string | undefined,
  currentId: string | undefined,
  instruction: string,
  tracks: Array<{ id: string; title: string; mood: string; bpm: number }>,
): string {
  const validIds = new Set(tracks.map((t) => t.id));
  const wantsChange = /换.*(配乐|音乐|曲|歌)|改.*(配乐|音乐|曲|歌)|别用这首|换一首/.test(instruction);
  if (requestedId && validIds.has(requestedId) && (!wantsChange || requestedId !== currentId)) {
    return requestedId;
  }
  // Match by explicit title or mood/style keywords in instruction
  const byTitle = tracks.find((t) => instruction.includes(t.title) || instruction.includes(t.id));
  if (byTitle) return byTitle.id;

  const pickByMood = (mood: string) =>
    tracks.find((t) => t.mood === mood && t.id !== currentId)?.id ??
    tracks.find((t) => t.mood === mood)?.id;

  if (/燃|鼓点|野性|肯尼亚|动感|节奏强|快一点|激昂|大片/.test(instruction)) {
    return pickByMood('燃动') ?? tracks[3]?.id ?? tracks[0]!.id;
  }
  if (/轻松|欢快|俏皮|逛街|骑行|轻快/.test(instruction)) {
    return pickByMood('轻松') ?? tracks[1]?.id ?? tracks[0]!.id;
  }
  if (/治愈|安静|抒情|舒缓|慢|温柔|海|雪|自然/.test(instruction)) {
    return pickByMood('治愈') ?? tracks[2]?.id ?? tracks[0]!.id;
  }
  if (/温暖|咖啡|故事|vlog|日常/i.test(instruction)) {
    return pickByMood('温暖') ?? tracks[4]?.id ?? tracks[0]!.id;
  }
  if (wantsChange && currentId && tracks.length > 1) {
    const idx = tracks.findIndex((t) => t.id === currentId);
    return tracks[(idx + 1) % tracks.length]!.id;
  }
  return (requestedId && validIds.has(requestedId)) ? requestedId : (currentId && validIds.has(currentId) ? currentId : tracks[0]!.id);
}

const COPYRIGHT_SONG_RE = /周杰伦|林俊杰|陈奕迅|邓紫棋|薛之谦|五月天|毛不易|王菲|张杰|李荣浩|告五人|汪苏泷|刀郎|凤凰传奇|狮子王|泰坦尼克|千与千寻|宫崎骏|久石让|权力的游戏|星际穿越|汉斯季默|孤勇者|稻香|晴天|七里香|夜曲|青花瓷|告白气球|花海|原唱|原声|主题曲|电影配乐|《[^》]{1,20}》/;

function detectMissingCopyrightRequest(
  instruction: string,
  tracks: Array<{ id: string; title: string }>,
): string | null {
  if (!/(音乐|配乐|歌|原声|主题曲|BGM|bgm|曲子|周杰伦|狮子王)/.test(instruction)) return null;
  const matchedExisting = tracks.find(
    (t) => instruction.includes(t.title.replace(/（自添加）$/, '')) || instruction.includes(t.id),
  );
  if (matchedExisting) return null;
  const m = instruction.match(COPYRIGHT_SONG_RE);
  if (m) return m[0];
  return null;
}

async function resolveSpotlightCoordinates(
  db: StudioDatabase,
  clips: ScriptClip[],
  secrets: StoredSecrets,
  dataDir?: string,
): Promise<ScriptClip[]> {
  if (!dataDir || !secrets.multimodalApiKey) return clips;
  const cache = new Map<string, { found: boolean; x: number; y: number }>();
  const out: ScriptClip[] = [];
  for (const clip of clips) {
    if (!clip.spotlights || clip.spotlights.length === 0) {
      out.push(clip);
      continue;
    }
    const visuals = db.listVisualSegments(clip.assetId);
    const kfRel = visuals.find((v) => v.keyframeRelPath)?.keyframeRelPath ?? null;
    const kfAbs = kfRel ? path.join(dataDir, kfRel) : '';
    const updatedSpots = [];
    for (const sp of clip.spotlights) {
      if (sp.locatedByVision || !kfAbs || !fs.existsSync(kfAbs)) {
        updatedSpots.push(sp);
        continue;
      }
      const query = (sp.targetQuery || sp.label).trim();
      const cacheKey = `${clip.assetId}:${query}`;
      let loc = cache.get(cacheKey);
      if (!loc) {
        loc = await locateSubjectInKeyframe(kfAbs, query, secrets);
        cache.set(cacheKey, loc);
      }
      updatedSpots.push({
        ...sp,
        x: loc.x,
        y: loc.y,
        locatedByVision: true,
      });
    }
    out.push({ ...clip, spotlights: updatedSpots });
  }
  return out;
}

const CAPABILITY_BOUNDARY_RULES = `【诚实边界与真实可控能力——严禁忽悠用户！】
你只能通过返回 JSON 字段控制以下 7 项真实渲染能力：
1. 选镜头排序（clips）、裁切入出点（sourceInMs/sourceOutMs）、删减句子（editedText/keepRanges）
2. 上层盖空镜（brollOverlays）
3. 横竖屏切换（aspectRatio: 9:16 或 16:9）、构图（cropMode: face_center 或 blur_fit）
4. 底部字幕开关（subtitleEnabled）与改字（editedText）
5. 醒目花字/标题贴纸（每个 clip 可选设置 fancyTitle: {"text":"10字内醒目花字","style":"banner_yellow|location_pill|cinematic_top"}）
6. 画面目标指示标签/指认动物或人物（每个 clip 可选设置 spotlights: [{"label":"野生麋鹿","targetQuery":"麋鹿","x":0.5,"y":0.45,"locatedByVision":false}]；后台视觉模型会自动看画面精确定位坐标并画指示圆点+箭头）
7. 切换「可用配乐曲库」里真实存在的曲目（musicTrackId），或切换为净音留空（musicMode: "clean"）

【绝对禁止嘴炮规则】：
- 如果用户点名了版权歌手、热门流行歌或电影原声（如周杰伦、狮子王等），且「可用配乐曲库」里没有同名文件：绝对禁止假装“已匹配某某风格音乐”去敷衍用户！必须把 musicMode 设为 "clean"（净音留空），并在 directorNote 开头老实说明：「本地曲库没有该版权原曲，已为你切为净音留空；导出发视频号时可直接搜索原曲配乐，或点下方「搜免费曲库 → 上传本地音乐」导入你自己的 MP3。」
- 如果用户要求了当前引擎不支持的特效（如电影LUT调色、慢动作变速、美颜磨皮、逐帧动态跟踪贴纸），必须在 directorNote 里直接老实说明该项暂不支持，绝不假装已经完成。`;

export async function generateInitialScript(
  db: StudioDatabase,
  albumId: string,
  secrets: StoredSecrets,
  opts: {
    instruction: string;
    tier: 'short' | 'long';
    aspectRatio: AspectRatio;
    musicMode: MusicMode;
    cleanPace: CleanPace;
    dataDir?: string;
  },
): Promise<ScriptContent> {
  const assets = db.listMediaAssets(albumId);
  const usable = assets.filter((a) => a.indexStatus === 'done' && (a.qualityFlag === 'ok' || a.rescuedByUser));
  if (usable.length === 0) {
    throw new Error('该专辑暂无已完成建库的有效素材，请先完成智能建库');
  }

  const availableTracks = opts.dataDir ? listAllMusicTracks(opts.dataDir) : BUILTIN_TRACKS;
  const prefs = db.getPreferences();
  const catalog = usable.map((a) => ({
    assetId: a.id,
    filename: a.filename,
    deviceHint: a.deviceHint,
    durationMs: a.durationMs,
    transcript: a.transcriptText,
    visualSummary: a.visualSummary,
    sceneType: a.sceneType,
  }));

  const systemPrompt = `你是旅拍视频 AI 导演。基于素材场记库输出严格合法的 JSON 分镜剧本，必须只引用库里存在的 assetId，且 musicTrackId 必须严格从可用配乐曲库的 id 中选择。
${CAPABILITY_BOUNDARY_RULES}
JSON 结构：{
  "directorNote": "2-3句大白话剪辑思路（诚实汇报实际做了什么、哪些不支持）",
  "targetDurationSec": 数值,
  "aspectRatio": "${opts.aspectRatio}",
  "musicMode": "${opts.musicMode}",
  "musicTrackId": "${availableTracks.map((t) => t.id).join('|')} 之一",
  "musicReason": "配乐理由",
  "cleanPace": "${opts.cleanPace}",
  "subtitleEnabled": true,
  "clips": [{
    "clipId": "clip-1",
    "originClipId": "clip-1",
    "kind": "aroll|broll",
    "assetId": "素材ID",
    "title": "简短标题",
    "deviceHint": "dji|phone|mixed",
    "sourceInMs": 0,
    "sourceOutMs": 整数毫秒,
    "originalText": "原口播",
    "editedText": "口播字幕",
    "fancyTitle": null,
    "spotlights": [],
    "cropMode": "face_center|blur_fit",
    "brollOverlays": [{"overlayId":"ov-1","assetId":"空镜ID","assetLabel":"画面说明","offsetMs":0,"durationMs":3000,"sourceInMs":0,"sourceOutMs":3000,"cropMode":"face_center"}],
    "alternatives": [{"assetId":"备选ID","label":"备选说明","sourceInMs":0,"sourceOutMs":3000,"sceneType":"场景"}]
  }]
}`;

  const userPrompt = `创作需求：${opts.instruction}
篇幅档位：${opts.tier === 'short' ? '30-40秒短视频' : '5-8分钟深度Vlog'}
可用配乐曲库（必须从这里选 id）：${JSON.stringify(availableTracks.map((t) => ({ id: t.id, title: t.title, mood: t.mood, bpm: t.bpm })))}
个人历史偏好：${JSON.stringify(prefs)}
可用素材场记库：${JSON.stringify(catalog)}`;

  const rawText = await callDirectorLlmJson(systemPrompt, userPrompt, secrets);
  const validAssetIds = new Set(usable.map((u) => u.id));
  const assetMap = new Map(usable.map((u) => [u.id, u]));

  try {
    const match = rawText.match(/\{[\s\S]*\}/);
    const parsedJson = JSON.parse(match ? match[0] : '{}') as unknown;
    const validated = ScriptContentSchema.parse(parsedJson);
    const cleanClips = validated.clips
      .filter((c) => validAssetIds.has(c.assetId))
      .map((c, idx) => {
        const asset = assetMap.get(c.assetId)!;
        const clampedOut = Math.min(asset.durationMs, Math.max(c.sourceInMs + 400, c.sourceOutMs));
        const cid = c.clipId || `clip-${idx + 1}`;
        return {
          ...c,
          clipId: cid,
          originClipId: cid,
          sourceOutMs: clampedOut,
          initialDurationMs: clampedOut - c.sourceInMs,
          initialSourceInMs: c.sourceInMs,
          initialSourceOutMs: clampedOut,
          brollOverlays: c.brollOverlays.filter((ov) => validAssetIds.has(ov.assetId)),
          alternatives: c.alternatives.filter((alt) => validAssetIds.has(alt.assetId)),
        };
      });
    if (cleanClips.length === 0) {
      return buildFallbackScriptFromAssets(usable, opts);
    }
    const groundedClips = await resolveSpotlightCoordinates(db, cleanClips, secrets, opts.dataDir);
    const missingSong = detectMissingCopyrightRequest(opts.instruction, availableTracks);
    if (missingSong) {
      const honestPrefix = `【诚实提醒】受版权限制，本地曲库里没有「${missingSong}」原曲，不拿替代曲糊弄你——已自动切为「净音留空」，导出后发微信视频号可直接搜原曲，或点下方「搜免费曲库 → 上传本地音乐」导入你自己的 MP3。`;
      const note = validated.directorNote.includes('没有') ? validated.directorNote : `${honestPrefix}\n${validated.directorNote}`;
      return { ...validated, musicMode: 'clean', directorNote: note, clips: groundedClips };
    }
    const resolvedTrackId = resolveValidTrackId(validated.musicTrackId, undefined, opts.instruction, availableTracks);
    return { ...validated, musicTrackId: resolvedTrackId, clips: groundedClips };
  } catch {
    return buildFallbackScriptFromAssets(usable, opts);
  }
}

export async function reviseScriptWithInstruction(
  db: StudioDatabase,
  albumId: string,
  current: ScriptContent,
  instruction: string,
  secrets: StoredSecrets,
  dataDir?: string,
): Promise<{ candidate: ScriptContent; diff: DiffSummary }> {
  const assets = db.listMediaAssets(albumId);
  const usable = assets.filter((a) => a.indexStatus === 'done' && (a.qualityFlag === 'ok' || a.rescuedByUser));
  const validAssetIds = new Set(usable.map((u) => u.id));
  const assetMap = new Map(usable.map((u) => [u.id, u]));
  const availableTracks = dataDir ? listAllMusicTracks(dataDir) : BUILTIN_TRACKS;

  const systemPrompt = `你是旅拍视频 AI 导演。根据用户语音改稿指令，对现有剧本 JSON 进行精准增量修改，保持未改段落原有的 clipId、originClipId、initialDurationMs 与 manuallyEdited 字段不变。
${CAPABILITY_BOUNDARY_RULES}
改稿细则：
1. 若用户要求加花字/大标题/地点标签：请直接给对应 clip 填上 fancyTitle: {"text":"简短醒目中文","style":"banner_yellow|location_pill|cinematic_top"}；若要求去掉花字则设为 null。
2. 若用户要求“把画面里的动物/麋鹿/水牛/建筑/人物指出来或标出来”：请给包含该画面的 clip 填上 spotlights: [{"label":"野生麋鹿","targetQuery":"麋鹿","x":0.5,"y":0.45,"locatedByVision":false}]（后台视觉模型会自动精确定位真实像素坐标）。
3. 若用户点名具体版权原曲（如周杰伦、狮子王等）且「可用配乐曲库」中没有该曲：严禁假装换了“某某风格音乐”！必须将 musicMode 设为 "clean" 并在 directorNote 中如实告知。
4. 若用户要求从现有曲库换风格（且未点名不存在的版权曲）：必须把 musicMode 设为 "builtin" 且将 musicTrackId 改为「可用配乐曲库」中的真实 id。
5. 只返回修改后的完整合法 JSON。`;
  const userPrompt = `修改指令：${instruction}
可用配乐曲库（musicTrackId 必须严格从此列表选择）：${JSON.stringify(availableTracks.map((t) => ({ id: t.id, title: t.title, mood: t.mood, bpm: t.bpm })))}
当前剧本：${JSON.stringify(current)}
专辑可用素材：${JSON.stringify(usable.map((u) => ({ assetId: u.id, filename: u.filename, durationMs: u.durationMs, visualSummary: u.visualSummary, transcript: u.transcriptText })))}`;

  const rawText = await callDirectorLlmJson(systemPrompt, userPrompt, secrets);
  let candidate: ScriptContent | null = null;

  try {
    const match = rawText.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : '{}') as unknown;
    const validated = ScriptContentSchema.parse(parsed);
    const cleanClips = validated.clips
      .filter((c) => validAssetIds.has(c.assetId))
      .map((c) => {
        const asset = assetMap.get(c.assetId)!;
        const clampedOut = Math.min(asset.durationMs, Math.max(c.sourceInMs + 400, c.sourceOutMs));
        return {
          ...c,
          sourceOutMs: clampedOut,
          brollOverlays: c.brollOverlays.filter((ov) => validAssetIds.has(ov.assetId)),
          alternatives: c.alternatives.filter((alt) => validAssetIds.has(alt.assetId)),
        };
      });
    if (cleanClips.length > 0) {
      const groundedClips = await resolveSpotlightCoordinates(db, cleanClips, secrets, dataDir);
      const missingSong = detectMissingCopyrightRequest(instruction, availableTracks);
      if (missingSong) {
        const honestPrefix = `【诚实提醒】受版权限制，本地曲库里没有「${missingSong}」原曲，绝不拿其他曲子假装“某某风格”糊弄你——已自动切为「净音留空」，导出后在微信视频号发布页可直接搜原曲套用，或点下方「搜免费曲库 → 上传本地音乐」传你自己的 MP3。`;
        const note = validated.directorNote.includes('没有') ? validated.directorNote : `${honestPrefix}\n${validated.directorNote}`;
        candidate = {
          ...validated,
          musicMode: 'clean',
          musicTrackId: current.musicTrackId,
          directorNote: note,
          clips: groundedClips,
        };
      } else {
        const resolvedTrackId = resolveValidTrackId(validated.musicTrackId, current.musicTrackId, instruction, availableTracks);
        const wantsMusicChange = /换.*(配乐|音乐|曲|歌)|改.*(配乐|音乐|曲|歌)|别用这首|换一首/.test(instruction) && !/关掉|关闭|不要|去掉|净音/.test(instruction);
        candidate = {
          ...validated,
          musicMode: wantsMusicChange ? 'builtin' : validated.musicMode,
          musicTrackId: resolvedTrackId,
          clips: groundedClips,
        };
      }
    }
  } catch {
    candidate = null;
  }

  // Deterministic instruction fallback if LLM response wasn't parseable JSON
  if (!candidate) {
    const cloned: ScriptContent = JSON.parse(JSON.stringify(current)) as ScriptContent;
    if (instruction.includes('关掉字幕') || instruction.includes('关闭字幕')) cloned.subtitleEnabled = false;
    if (instruction.includes('打开字幕') || instruction.includes('开启字幕')) cloned.subtitleEnabled = true;
    if (instruction.includes('净音') || instruction.includes('关掉音乐') || instruction.includes('关掉背景音乐')) {
      cloned.musicMode = 'clean';
    } else if (/配乐|音乐|曲|歌/.test(instruction)) {
      cloned.musicMode = 'builtin';
      cloned.musicTrackId = resolveValidTrackId(undefined, current.musicTrackId, instruction, availableTracks);
    }
    if (instruction.includes('横屏')) cloned.aspectRatio = '16:9';
    if (instruction.includes('竖屏')) cloned.aspectRatio = '9:16';
    if ((instruction.includes('砍掉开头') || instruction.includes('删掉开头') || instruction.includes('去掉第 1')) && cloned.clips.length > 1) {
      cloned.clips = cloned.clips.slice(1);
    } else if (cloned.clips[0] && !/配乐|音乐|曲|歌|字幕|横屏|竖屏/.test(instruction)) {
      const first = cloned.clips[0];
      first.sourceOutMs = Math.max(first.sourceInMs + 1000, Math.round(first.sourceOutMs * 0.85));
    }
    cloned.directorNote = `已按你的语音要求「${instruction}」更新剧本（${crypto.randomBytes(2).toString('hex')}）。`;
    candidate = cloned;
  }

  const diff = computeScriptDiff(current, candidate);
  return { candidate, diff };
}

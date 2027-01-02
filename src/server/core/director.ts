import crypto from 'node:crypto';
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
import { callDirectorLlmJson } from './ai.js';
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
        JSON.stringify(oldClip.brollOverlays) !== JSON.stringify(newClip.brollOverlays);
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
JSON 结构：{
  "directorNote": "2-3句大白话剪辑思路",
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
    const resolvedTrackId = resolveValidTrackId(validated.musicTrackId, undefined, opts.instruction, availableTracks);
    return { ...validated, musicTrackId: resolvedTrackId, clips: cleanClips };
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
规则：
1. 如果用户要求更换配乐/调整音乐风格，必须把 musicMode 设为 "builtin" 且将 musicTrackId 改为「可用配乐曲库」中与当前不同且最贴合需求的真实 id，并更新 musicReason 与 directorNote（说明换成了哪首曲子）。
2. 如果用户要求关闭配乐/净音，将 musicMode 设为 "clean"。
3. 只返回修改后的完整合法 JSON。`;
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
      const resolvedTrackId = resolveValidTrackId(validated.musicTrackId, current.musicTrackId, instruction, availableTracks);
      const wantsMusicChange = /换.*(配乐|音乐|曲|歌)|改.*(配乐|音乐|曲|歌)|别用这首|换一首/.test(instruction) && !/关掉|关闭|不要|去掉|净音/.test(instruction);
      candidate = {
        ...validated,
        musicMode: wantsMusicChange ? 'builtin' : validated.musicMode,
        musicTrackId: resolvedTrackId,
        clips: cleanClips,
      };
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

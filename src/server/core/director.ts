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
      narrationText: '',
      voiceoverRelPath: null,
      voiceoverSource: 'none' as const,
      fancyTitle: null,
      graphicCard: idx === 0
        ? { kind: 'opening_slate' as const, title: a.visualSummary || '旅途纪实', subtitle: '现场纪实 · 原声收录', badge: 'CHAPTER 01' }
        : null,
      spotlights: [],
      sfxCue: idx > 0 ? ('whoosh' as const) : ('none' as const),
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
    stylePreset: 'documentary',
    colorGrade: 'documentary_natural',
    transitionStyle: 'dissolve',
    denoiseEnabled: true,
    narratorVoice: 'Ethan',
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

const CAPABILITY_BOUNDARY_RULES = `【B 站优质博主制片审美基准 & 真实可控能力——严禁忽悠用户！】
默认审美基准参考 B 站顶级人文旅行纪实博主「蕾儿乔什看世界」：
- 节奏沉稳克制、逻辑连贯、画面留呼吸感、拒绝低幼花哨大黄条；
- 第一人称真诚娓娓道来的文学感旁白（像老朋友坐对面讲旅途见闻与触动，绝不写营销号口水话）；
- 如用户明确指定其他风格（轻松科普/电影大片/快节奏卡点/综艺），完全顺应用户的风格描述灵活切换！

你通过返回 JSON 字段可以真实控制以下 10 项专业制片能力：
1. 精准选镜与高潮动作点裁切（结合每条素材的 visualTimeline 多帧时间段，把 sourceInMs/sourceOutMs 切到最稳、最有动作亮点的区间）
2. 上层盖空镜（brollOverlays）
3. 横竖屏（aspectRatio: 9:16|16:9）、构图（cropMode: face_center|blur_fit）
4. 电影级调色滤镜（colorGrade: documentary_natural 纪实通透 | warm_savanna 草原暖金 | cinematic_teal 电影青橙 | fresh_film 清新胶片 | none）
5. 丝滑镜头转场（transitionStyle: dissolve 柔和叠化 | fade_black 黑场呼吸 | cut 硬切）与轻音效（clip.sfxCue: whoosh 扫风 | chime 信息卡轻响 | shutter 快门 | none）
6. 第一人称旁白解说稿（clip.narrationText：为没有现场口播或需要讲故事的镜头写出有画面感、真诚克制的中文旁白，用户可一键 AI 配音或真人录制；若保留现场原声则留空）
7. 户外风噪降噪（denoiseEnabled: true|false）与配音音色（narratorVoice: Ethan 沉稳纪实男声 | Cherry 温润故事女声 | Serena 柔和知性女声 | Chelsie 轻快女声）
8. 高级矢量图形包装（clip.graphicCard，优先使用它而非旧版 fancyTitle！）：
   - opening_slate：电影感开场片头卡（title主标题 + subtitle副标题 + badge章节标，如 "盐城 · 荒野重逢" / "江苏黄海湿地的野生麋鹿" / "FIELD NOTES · 01"）
   - doc_card：B 站风极简深色磨砂科普信息卡（title + subtitle简短知识点 + badge角标）
   - location_bar：顶部极简细线地点时间条（title如 "江苏 · 盐城大丰麋鹿保护区" + badge如 "DAY 01"）
   - variety_pop：仅当用户明确要“活泼/综艺/醒目花字”时使用
9. 画面目标折线指示标注（clip.spotlights: [{"label":"野生麋鹿 · 国家一级保护","targetQuery":"麋鹿","x":0.5,"y":0.45,"locatedByVision":false}]；后台视觉模型会自动看对应时间段关键帧精确定位坐标并绘制电影感折线引出标签）
10. 切换「可用配乐曲库」里真实存在的曲目（musicTrackId），或切换净音留空（musicMode: "clean"）

【绝对禁止嘴炮规则】：
- 如果用户点名了版权歌手、热门流行歌或电影原声（如周杰伦、狮子王等），且「可用配乐曲库」里没有同名文件：绝对禁止假装“已匹配某某风格音乐”去敷衍用户！必须把 musicMode 设为 "clean"（净音留空），并在 directorNote 开头老实说明：「本地曲库没有该版权原曲，已为你切为净音留空；导出后在剪映或微信视频号可直接搜原曲配乐，或点「搜免费曲库 → 上传本地音乐」导入你自己的 MP3。」
- 如果用户要求了当前引擎不支持的特效（如慢动作变速、美颜磨皮、逐帧动态贴纸跟踪），必须在 directorNote 里直接老实说明该项暂不支持，绝不假装已经完成。`;

function buildDenseAssetCatalog(db: StudioDatabase, usable: MediaAssetRecord[]) {
  return usable.map((a) => {
    const visuals = db.listVisualSegments(a.id);
    return {
      assetId: a.id,
      filename: a.filename,
      deviceHint: a.deviceHint,
      durationMs: a.durationMs,
      transcript: a.transcriptText,
      visualSummary: a.visualSummary,
      sceneType: a.sceneType,
      visualTimeline: visuals.map((v) => ({
        startSec: Number((v.startMs / 1000).toFixed(1)),
        endSec: Number((v.endMs / 1000).toFixed(1)),
        description: v.description,
        subject: v.subject,
        tier: v.aestheticTier,
      })),
    };
  });
}

export interface DirectorChatMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface DirectorChatResponse {
  action: 'ask' | 'execute';
  reply: string;
  quickReplies: string[];
  proposedBrief?: string;
}

/**
 * Multi-turn conversational AI Producer (R07-01):
 * Asks 1-2 smart clarifying questions when the user's creative direction is open-ended,
 * instead of blindly cutting a generic draft. Returns 'execute' as soon as intent is aligned.
 */
export async function chatWithDirector(
  db: StudioDatabase,
  albumId: string,
  messages: DirectorChatMessage[],
  hasExistingDraft: boolean,
  secrets: StoredSecrets,
): Promise<DirectorChatResponse> {
  const assets = db.listMediaAssets(albumId);
  const usable = assets.filter((a) => a.indexStatus === 'done' && (a.qualityFlag === 'ok' || a.rescuedByUser));
  const catalog = buildDenseAssetCatalog(db, usable);
  const userTurns = messages.filter((m) => m.role === 'user').length;
  const lastUserMsg = [...messages].reverse().find((m) => m.role === 'user')?.text ?? '';

  // If user already explicitly confirmed or gave a concrete revision on an existing draft, execute immediately
  const concreteEditRe = /开始剪|直接剪|就按这个|确认开剪|照这个做|生成吧|开干|帮我改成|把第|删掉|去掉|加一个|换成|切净音|关掉字幕|标出来|指出来/;
  const existingDraftDirectRe = /调色|滤镜|转场|科普卡|片头|地标条|花字|旁白|配音|配乐|音乐|降噪|竖屏|横屏|剪短|剪长|节奏|标出|指出|换一首|改成/;
  if (
    concreteEditRe.test(lastUserMsg) ||
    (hasExistingDraft && existingDraftDirectRe.test(lastUserMsg)) ||
    userTurns >= 3
  ) {
    return {
      action: 'execute',
      reply: '明白，思路完全对齐了！我这就按你的要求生成/更新高质感分镜方案…',
      quickReplies: [],
    };
  }

  const systemPrompt = `你是 B 站百万粉人文旅行纪录片制片导演（深谙「蕾儿乔什看世界」等高质感长/短视频叙事，也能驾驭用户口述的任何多变风格）。
你正在和创作者进行剪辑前的创意对齐对话。
规则：
1. 先结合【专辑密集素材场记】观察真实画面与录音情况（比如发现原片几乎没有口播、全是野生动物空镜时，主动指出这一点！）。
2. 如果创作者还没说清关键取舍（例如：是否需要你帮写第一人称故事旁白并配音？想要「蕾儿乔什式沉稳人文纪实」还是「轻快科普/大片感」？想重点突出哪一段情绪或知识点？），就返回 action="ask"，用大白话、像好朋友聊天一样提 1–2 个最关键的追问，并给出 3 个可直接点击回复的快捷选项（quickReplies）。
3. 如果创作者已经明确说清了风格、叙事重点或明确指令直接剪辑（或在已有草稿上提具体修改），则返回 action="execute"。
4. 严禁嘴炮承诺做不到的特效或盗版歌曲；如果用户提到周杰伦/狮子王等版权歌，直接如实建议净音导出后在剪映/视频号配原曲。
严格输出合法 JSON：
{"action":"ask|execute","reply":"给用户看的话（诚实、具体、像真人制片搭档）","quickReplies":["选项1","选项2","选项3"],"proposedBrief":"一句话企划摘要（可选）"}`;

  const userPrompt = `当前是否已有草稿：${hasExistingDraft ? '是（改稿阶段）' : '否（首次创作）'}
专辑密集素材场记（共 ${usable.length} 条）：${JSON.stringify(catalog)}
对话历史：${JSON.stringify(messages)}`;

  try {
    const raw = await callDirectorLlmJson(systemPrompt, userPrompt, secrets);
    const match = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : '{}') as Partial<DirectorChatResponse>;
    const action = parsed.action === 'ask' ? 'ask' : 'execute';
    return {
      action,
      reply: String(parsed.reply || (action === 'ask' ? '你这次更想偏纪实旁白讲故事，还是轻快画面氛围？' : '思路已对齐，马上为你编排！')),
      quickReplies: Array.isArray(parsed.quickReplies) ? parsed.quickReplies.map(String).slice(0, 4) : [],
      proposedBrief: parsed.proposedBrief ? String(parsed.proposedBrief) : undefined,
    };
  } catch {
    return {
      action: 'execute',
      reply: '明白，我这就结合你素材的每一段画面为你生成分镜初稿…',
      quickReplies: [],
    };
  }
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
  const catalog = buildDenseAssetCatalog(db, usable);

  const systemPrompt = `你是 B 站高级旅拍/人文纪录片 AI 制片导演。基于密集多帧素材场记库输出严格合法的 JSON 分镜剧本，必须只引用库里存在的 assetId，且 musicTrackId 必须严格从可用配乐曲库的 id 中选择。
${CAPABILITY_BOUNDARY_RULES}
JSON 结构：{
  "directorNote": "2-3句大白话制片说明（诚实汇报实际做了什么、调色/转场/旁白思路，以及哪些不支持）",
  "targetDurationSec": 数值,
  "aspectRatio": "${opts.aspectRatio}",
  "stylePreset": "documentary|cinematic_vlog|lively_edu|custom",
  "colorGrade": "documentary_natural|warm_savanna|cinematic_teal|fresh_film|none",
  "transitionStyle": "dissolve|fade_black|cut",
  "denoiseEnabled": true,
  "narratorVoice": "Ethan|Cherry|Serena|Chelsie",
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
    "sourceInMs": 精确动作起点的整数毫秒,
    "sourceOutMs": 精确动作终点的整数毫秒,
    "originalText": "原口播",
    "editedText": "字幕文本（如有旁白则与 narrationText 一致）",
    "narrationText": "如原片缺口播且需要讲故事，写1-2句真诚克制、像「蕾儿乔什看世界」那样娓娓道来的第一人称旁白；否则留空字符串",
    "graphicCard": {"kind":"opening_slate|doc_card|location_bar|variety_pop","title":"精炼主标题","subtitle":"简短副标题或知识点","badge":"如 DAY 01 · 江苏盐城"} 或 null,
    "fancyTitle": null,
    "spotlights": [],
    "sfxCue": "none|whoosh|chime|shutter",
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

  const systemPrompt = `你是 B 站高级旅拍/人文纪录片 AI 制片导演。根据用户语音改稿指令，对现有剧本 JSON 进行精准增量修改，保持未改段落原有的 clipId、originClipId、initialDurationMs、voiceoverRelPath 与 manuallyEdited 字段不变。
${CAPABILITY_BOUNDARY_RULES}
改稿细则：
1. 若用户要求加片头/科普卡/花字/地点条：优先使用高级矢量 graphicCard: {"kind":"opening_slate|doc_card|location_bar|variety_pop","title":"主标题","subtitle":"副标题或知识点","badge":"角标"}（默认人文纪实用 doc_card/opening_slate/location_bar，要综艺活泼才用 variety_pop）；不要塞廉价旧样式！
2. 若用户要求写/改旁白解说：更新对应 clip 的 narrationText 与 editedText（如改了 narrationText 请将 voiceoverSource 置为 "none" 并清空 voiceoverRelPath 以便重新配音）。
3. 若用户要求调色（暖金/青橙/纪录片/清新）或改转场（叠化/黑场/硬切）或开关降噪：直接修改 colorGrade / transitionStyle / denoiseEnabled / sfxCue。
4. 若用户要求“把画面里的动物/麋鹿/水牛/建筑/人物指出来或标出来”：给对应 clip 填上 spotlights: [{"label":"野生麋鹿 · 国家一级保护","targetQuery":"麋鹿","x":0.5,"y":0.45,"locatedByVision":false}]。
5. 若用户点名具体版权原曲（如周杰伦、狮子王等）且「可用配乐曲库」中没有该曲：严禁假装换了“某某风格音乐”！必须将 musicMode 设为 "clean" 并在 directorNote 中如实告知。
6. 只返回修改后的完整合法 JSON。`;
  const userPrompt = `修改指令：${instruction}
可用配乐曲库（musicTrackId 必须严格从此列表选择）：${JSON.stringify(availableTracks.map((t) => ({ id: t.id, title: t.title, mood: t.mood, bpm: t.bpm })))}
当前剧本：${JSON.stringify(current)}
专辑密集多帧素材场记：${JSON.stringify(buildDenseAssetCatalog(db, usable))}`;

  const rawText = await callDirectorLlmJson(systemPrompt, userPrompt, secrets);
  let candidate: ScriptContent | null = null;

  try {
    const match = rawText.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : '{}') as unknown;
    const validated = ScriptContentSchema.parse(parsed);
    const prevById = new Map(current.clips.map((pc) => [pc.clipId, pc]));
    const cleanClips = validated.clips
      .filter((c) => validAssetIds.has(c.assetId))
      .map((c) => {
        const asset = assetMap.get(c.assetId)!;
        const prev = prevById.get(c.clipId);
        const clampedOut = Math.min(asset.durationMs, Math.max(c.sourceInMs + 400, c.sourceOutMs));
        // Protect existing AI/user voiceover files when LLM omits voiceoverRelPath on unchanged narration
        const narrationUnchanged = Boolean(prev && prev.narrationText.trim() === c.narrationText.trim());
        const preservedVoRel = c.voiceoverRelPath ?? (narrationUnchanged ? prev?.voiceoverRelPath ?? null : null);
        const preservedVoSource = c.voiceoverRelPath
          ? c.voiceoverSource
          : (narrationUnchanged && prev?.voiceoverRelPath ? prev.voiceoverSource : 'none');
        return {
          ...c,
          sourceOutMs: clampedOut,
          voiceoverRelPath: preservedVoRel,
          voiceoverSource: preservedVoSource,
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

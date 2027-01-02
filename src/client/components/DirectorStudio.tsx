import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Loader2, Mic, Music, Pause, Play, RefreshCw, Search, Send, Sparkles, Square, Volume2, VolumeX } from 'lucide-react';
import type {
  AspectRatio,
  CleanPace,
  ColorGrade,
  DiffSummary,
  MediaAssetRecord,
  MusicMode,
  MusicTrack,
  NarratorVoice,
  ScriptClip,
  ScriptContent,
  TransitionStyle,
} from '../../shared/schema';
import { api, type AlbumDetail, type DraftDetail } from '../api';
import { MusicLibraryModal } from './MusicLibraryModal';

interface Props {
  albumDetail: AlbumDetail;
  draftDetail: DraftDetail | null;
  musicTracks: MusicTrack[];
  onDraftChanged: (draftId: string) => Promise<void>;
  onMusicTracksChanged?: () => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  onOpenExport?: () => void;
  onToast: (msg: string) => void;
}

interface ChatItem {
  id: string;
  role: 'user' | 'ai';
  meta: string;
  text: string;
}

function splitClauses(text: string): string[] {
  const parts = text.split(/([。！？!?，,])/).filter(Boolean);
  const merged: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    merged.push((parts[i] ?? '') + (parts[i + 1] ?? ''));
  }
  return merged.length > 0 ? merged : [text];
}

function computeClipDurMs(clip: ScriptClip): number {
  if (clip.keepRanges.length > 0) {
    return clip.keepRanges.reduce((sum, r) => sum + Math.max(0, r.endMs - r.startMs), 0);
  }
  return Math.max(0, clip.sourceOutMs - clip.sourceInMs);
}

function subtractRelativeRange(
  ranges: Array<{ startMs: number; endMs: number }>,
  delStartRel: number,
  delEndRel: number,
): Array<{ startMs: number; endMs: number }> {
  const out: Array<{ startMs: number; endMs: number }> = [];
  let acc = 0;
  for (const r of ranges) {
    const rLen = Math.max(0, r.endMs - r.startMs);
    const rStartRel = acc;
    const rEndRel = acc + rLen;
    acc = rEndRel;
    if (delEndRel <= rStartRel || delStartRel >= rEndRel) {
      out.push(r);
      continue;
    }
    const cutStart = Math.max(rStartRel, delStartRel) - rStartRel;
    const cutEnd = Math.min(rEndRel, delEndRel) - rStartRel;
    if (cutStart >= 250) {
      out.push({ startMs: r.startMs, endMs: Math.round(r.startMs + cutStart) });
    }
    if (rLen - cutEnd >= 250) {
      out.push({ startMs: Math.round(r.startMs + cutEnd), endMs: r.endMs });
    }
  }
  return out;
}

function formatSec(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

const COLOR_GRADE_CSS: Record<ColorGrade, string> = {
  none: 'none',
  documentary_natural: 'contrast(1.06) saturate(1.08) brightness(1.01)',
  warm_savanna: 'contrast(1.08) saturate(1.14) sepia(0.14) brightness(1.02)',
  cinematic_teal: 'contrast(1.12) saturate(1.10) hue-rotate(-5deg)',
  fresh_film: 'contrast(1.03) saturate(1.06) brightness(1.04)',
};

const COLOR_GRADE_LABELS: Array<{ id: ColorGrade; label: string }> = [
  { id: 'documentary_natural', label: '纪实通透' },
  { id: 'warm_savanna', label: '草原暖金' },
  { id: 'cinematic_teal', label: '电影青橙' },
  { id: 'fresh_film', label: '清新胶片' },
  { id: 'none', label: '原片色彩' },
];

const TRANSITION_LABELS: Array<{ id: TransitionStyle; label: string }> = [
  { id: 'dissolve', label: '柔和叠化' },
  { id: 'fade_black', label: '黑场呼吸' },
  { id: 'cut', label: '干脆硬切' },
];

const NARRATOR_VOICE_LABELS: Array<{ id: NarratorVoice; label: string }> = [
  { id: 'Ethan', label: 'Ethan·沉稳男声' },
  { id: 'Serena', label: 'Serena·知性女声' },
  { id: 'Cherry', label: 'Cherry·温暖女声' },
  { id: 'Chelsie', label: 'Chelsie·叙事女声' },
];

interface TimelineSlice {
  clipIdx: number;
  rangeIdx: number;
  clip: ScriptClip;
  sourceStartSec: number;
  sourceEndSec: number;
  timelineStartSec: number;
  timelineEndSec: number;
}

export const DirectorStudio: React.FC<Props> = ({
  albumDetail,
  draftDetail,
  musicTracks,
  onDraftChanged,
  onMusicTracksChanged,
  onBusyChange,
  onOpenExport,
  onToast,
}) => {
  const [refineTab, setRefineTab] = useState<'script' | 'cards'>('script');
  const [selectedClipIdx, setSelectedClipIdx] = useState(0);
  const [activeSliceIdx, setActiveSliceIdx] = useState(0);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [instruction, setInstruction] = useState('');
  const [tier, setTier] = useState<'short' | 'long'>('long');
  const [aspect, setAspect] = useState<AspectRatio>('9:16');
  const [musicMode, setMusicMode] = useState<MusicMode>('builtin');
  const [cleanPace, setCleanPace] = useState<CleanPace>('calm');
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [auditioningBgm, setAuditioningBgm] = useState(false);
  const [musicLibOpen, setMusicLibOpen] = useState(false);
  const [placingSpotlightIdx, setPlacingSpotlightIdx] = useState<{ clipIdx: number; spotIdx: number } | null>(null);
  const [editingClipId, setEditingClipId] = useState<string | null>(null);
  const [editingNarrationClipId, setEditingNarrationClipId] = useState<string | null>(null);
  const [ttsBusyClipId, setTtsBusyClipId] = useState<string | null>(null);
  const [ttsAllBusy, setTtsAllBusy] = useState(false);
  const [recordingClipId, setRecordingClipId] = useState<string | null>(null);
  const [uploadVoTargetClipId, setUploadVoTargetClipId] = useState<string | null>(null);
  const [auditioningVoClipId, setAuditioningVoClipId] = useState<string | null>(null);
  const [chatItems, setChatItems] = useState<ChatItem[]>([]);
  const [dialogHistory, setDialogHistory] = useState<Array<{ role: 'user' | 'assistant'; text: string }>>([]);
  const [pendingQuickReplies, setPendingQuickReplies] = useState<string[]>([]);
  const [proposedBrief, setProposedBrief] = useState<string>('');
  const [pendingConflict, setPendingConflict] = useState<{
    instruction: string;
    diff: DiffSummary;
    candidate: ScriptContent;
  } | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const blurBgRef = useRef<HTMLVideoElement | null>(null);
  const bgmRef = useRef<HTMLAudioElement | null>(null);
  const voRef = useRef<HTMLAudioElement | null>(null);
  const voPreviewAudioRef = useRef<HTMLAudioElement | null>(null);
  const voFileInputRef = useRef<HTMLInputElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<BlobPart[]>([]);
  const pendingSeekSecRef = useRef<number | null>(null);
  const isPlayingRef = useRef(false);
  const isSecureVoiceContext = typeof window !== 'undefined' && Boolean(window.isSecureContext);

  const script = draftDetail?.version.content ?? null;
  const assetsById = useMemo(
    () => new Map<string, MediaAssetRecord>(albumDetail.assets.map((a) => [a.id, a])),
    [albumDetail.assets],
  );

  // Build exact virtual timeline from kept ranges (respects AI trims, sentence deletions & B-roll overlays)
  const timelineSlices = useMemo<TimelineSlice[]>(() => {
    if (!script) return [];
    const out: TimelineSlice[] = [];
    let cursor = 0;
    script.clips.forEach((clip, clipIdx) => {
      const ranges = clip.keepRanges.length > 0
        ? clip.keepRanges
        : [{ startMs: clip.sourceInMs, endMs: clip.sourceOutMs }];
      ranges.forEach((r, rangeIdx) => {
        const durSec = Math.max(0.3, (r.endMs - r.startMs) / 1000);
        const overlay = rangeIdx === 0 ? clip.brollOverlays[0] : undefined;
        const sourceStartSec = overlay ? overlay.sourceInMs / 1000 : r.startMs / 1000;
        const sourceEndSec = overlay
          ? Math.min(overlay.sourceOutMs / 1000, sourceStartSec + durSec)
          : r.endMs / 1000;
        out.push({
          clipIdx,
          rangeIdx,
          clip,
          sourceStartSec: Math.max(0, sourceStartSec),
          sourceEndSec: Math.max(sourceStartSec + 0.3, sourceEndSec),
          timelineStartSec: cursor,
          timelineEndSec: cursor + durSec,
        });
        cursor += durSec;
      });
    });
    return out;
  }, [script]);

  const totalDurSec = timelineSlices.length > 0 ? timelineSlices[timelineSlices.length - 1]!.timelineEndSec : 0;
  const safeSliceIdx = Math.min(activeSliceIdx, Math.max(0, timelineSlices.length - 1));
  const activeSlice = timelineSlices[safeSliceIdx] ?? null;
  const activeClip = activeSlice?.clip ?? script?.clips[selectedClipIdx] ?? script?.clips[0] ?? null;

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  useEffect(() => {
    isPlayingRef.current = playing;
  }, [playing]);

  useEffect(() => {
    if (draftDetail) {
      setChatItems([
        {
          id: 'init-u',
          role: 'user',
          meta: `创作指令 · v${draftDetail.version.versionNo}`,
          text: draftDetail.version.instruction || '生成初稿剧本',
        },
        {
          id: 'init-a',
          role: 'ai',
          meta: `AI 导演 · 共 ${draftDetail.version.content.clips.length} 段镜头`,
          text: draftDetail.version.content.directorNote || '初稿已就绪，可直接语音告诉我怎么改。',
        },
      ]);
      setSelectedClipIdx(0);
      setActiveSliceIdx(0);
      setPlayheadSec(0);
      setPlaying(false);
      isPlayingRef.current = false;
      videoRef.current?.pause();
      bgmRef.current?.pause();
      voRef.current?.pause();
    }
  }, [draftDetail?.draft.id, draftDetail?.version.versionNo]);

  const handleVoicePress = () => {
    // Non-HTTPS LAN mobile browser: smoothly focus text input to invoke native Android keyboard dictation!
    if (!isSecureVoiceContext) {
      inputRef.current?.focus();
      onToast('局域网手机端请直接点键盘麦克风语音听写');
      return;
    }
    const SpeechRec = (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown }).SpeechRecognition
      || (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
    if (!SpeechRec) {
      inputRef.current?.focus();
      onToast('当前浏览器不支持原生录音，请直接语音输入法或打字');
      return;
    }
    setListening(true);
    const rec = new SpeechRec() as {
      lang: string;
      interimResults: boolean;
      onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
      onerror: (ev?: { error?: string }) => void;
      onend: () => void;
      start: () => void;
    };
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const spoken = ev.results[0]?.[0]?.transcript ?? '';
      if (spoken) setInstruction((prev) => (prev ? `${prev} ${spoken}` : spoken));
    };
    rec.onerror = (ev) => {
      setListening(false);
      inputRef.current?.focus();
      if (ev?.error === 'not-allowed') {
        onToast('请允许浏览器使用麦克风，或直接用系统听写/打字');
      } else {
        onToast('浏览器在线语音暂不可用，可按 Mac 键盘听写键（连按两下 Fn）或用手机语音输入');
      }
    };
    rec.onend = () => setListening(false);
    rec.start();
  };

  const executeDirectorCut = async (finalInstruction: string) => {
    const cleanText = finalInstruction.trim();
    if (!cleanText) return;
    setPendingQuickReplies([]);
    setProposedBrief('');
    setDialogHistory([]);
    if (!draftDetail) {
      const res = await api.generateDraft(albumDetail.album.id, {
        instruction: cleanText,
        tier,
        aspectRatio: aspect,
        musicMode,
        cleanPace,
      });
      setInstruction('');
      await onDraftChanged(res.draft.id);
      onToast('AI 导演初稿已生成（含解说文案、矢量包装与调色）');
    } else {
      const res = await api.reviseDraft(draftDetail.draft.id, { instruction: cleanText });
      setInstruction('');
      if (res.status === 'requires_confirmation' && res.diff && res.candidate) {
        setPendingConflict({ instruction: cleanText, diff: res.diff, candidate: res.candidate });
        onToast('检测到会改动你手工微调的片段，请确认是否应用');
      } else {
        await onDraftChanged(draftDetail.draft.id);
        onToast('已按指令刷新剧本与包装');
      }
    }
  };

  const handleSubmitInstruction = async (e?: React.FormEvent, overrideText?: string, skipClarify = false) => {
    e?.preventDefault();
    const text = (overrideText ?? instruction).trim();
    if (!text || busy) return;
    setBusy(true);
    setPendingQuickReplies([]);
    try {
      if (skipClarify) {
        await executeDirectorCut(text);
        return;
      }

      const nextHistory: Array<{ role: 'user' | 'assistant'; text: string }> = [
        ...dialogHistory,
        { role: 'user', text },
      ];
      setChatItems((prev) => [
        ...prev,
        { id: `u-${Date.now()}`, role: 'user', meta: '我的想法', text },
      ]);
      setInstruction('');
      setDialogHistory(nextHistory);

      const chatRes = await api.directorChat(albumDetail.album.id, {
        messages: nextHistory,
        hasExistingDraft: Boolean(draftDetail),
      });

      if (chatRes.action === 'ask') {
        const updatedHistory: Array<{ role: 'user' | 'assistant'; text: string }> = [
          ...nextHistory,
          { role: 'assistant', text: chatRes.reply },
        ];
        setDialogHistory(updatedHistory);
        setChatItems((prev) => [
          ...prev,
          { id: `a-${Date.now()}`, role: 'ai', meta: 'AI 制片导演 · 先对齐风格', text: chatRes.reply },
        ]);
        setPendingQuickReplies(chatRes.quickReplies ?? []);
        setProposedBrief(chatRes.proposedBrief || nextHistory.filter((m) => m.role === 'user').map((m) => m.text).join('；'));
        return;
      }

      if (chatRes.reply) {
        setChatItems((prev) => [
          ...prev,
          { id: `a-${Date.now()}`, role: 'ai', meta: 'AI 制片导演 · 开始执行', text: chatRes.reply },
        ]);
      }
      const combinedBrief = chatRes.proposedBrief
        || nextHistory.filter((m) => m.role === 'user').map((m) => m.text).join('；');
      await executeDirectorCut(combinedBrief);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '导演处理失败');
    } finally {
      setBusy(false);
    }
  };

  const confirmConflictApply = async () => {
    if (!draftDetail || !pendingConflict) return;
    setBusy(true);
    try {
      await api.reviseDraft(draftDetail.draft.id, {
        instruction: pendingConflict.instruction,
        forceApply: true,
        candidate: pendingConflict.candidate,
      });
      setPendingConflict(null);
      await onDraftChanged(draftDetail.draft.id);
      onToast('已保留旧版快照并应用新改动');
    } finally {
      setBusy(false);
    }
  };

  const persistScriptMutation = async (next: ScriptContent, summary: string) => {
    if (!draftDetail) return;
    await api.saveManualEdit(draftDetail.draft.id, next, summary);
    await onDraftChanged(draftDetail.draft.id);
  };

  const handleDeleteClause = async (clipIdx: number, clauseIdx: number) => {
    if (!script) return;
    const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
    const clip = next.clips[clipIdx];
    if (!clip) return;
    const clauses = splitClauses(clip.editedText);
    if (clauses.length <= 1) {
      onToast('只剩最后一句，如需删除整段请在卡片视图移除');
      return;
    }
    const fullChars = Math.max(1, clauses.reduce((s, c) => s + c.length, 0));
    const startChars = clauses.slice(0, clauseIdx).reduce((s, c) => s + c.length, 0);
    const removed = clauses.splice(clauseIdx, 1);
    const delChars = removed[0]?.length ?? 1;

    const baseRanges = clip.keepRanges.length > 0
      ? clip.keepRanges
      : [{ startMs: clip.sourceInMs, endMs: clip.sourceOutMs }];
    const currentEffectiveMs = computeClipDurMs(clip);
    const delStartRel = (startChars / fullChars) * currentEffectiveMs;
    const delEndRel = ((startChars + delChars) / fullChars) * currentEffectiveMs;
    const nextRanges = subtractRelativeRange(baseRanges, delStartRel, delEndRel);
    if (nextRanges.length === 0) {
      onToast('剩余时长过短，无法继续删减');
      return;
    }
    clip.editedText = clauses.join('');
    clip.keepRanges = nextRanges;
    clip.manuallyEdited = true;
    await persistScriptMutation(next, `文稿删字：${removed[0]?.slice(0, 12) ?? ''}`);
    onToast('已删去该句并同步裁切视频与盖画面');
  };

  const handleSwapOverlay = async (clipIdx: number) => {
    if (!script) return;
    const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
    const clip = next.clips[clipIdx];
    if (!clip) return;
    const pool = clip.alternatives.length > 0
      ? clip.alternatives
      : albumDetail.assets.filter((a) => a.id !== clip.assetId && a.indexStatus === 'done').map((a) => ({
          assetId: a.id,
          label: `${a.filename} · ${a.visualSummary || '备选画面'}`,
          sourceInMs: 0,
          sourceOutMs: Math.min(a.durationMs, 5000),
          sceneType: a.sceneType || '旅拍',
        }));
    if (pool.length === 0) {
      onToast('当前专辑暂无更多备选镜头');
      return;
    }
    const curId = clip.brollOverlays[0]?.assetId ?? clip.assetId;
    const curPos = pool.findIndex((p) => p.assetId === curId);
    const picked = pool[(curPos + 1) % pool.length]!;
    if (clip.kind === 'aroll') {
      // RULE-11: Only swap upper B-roll visual; NEVER alter underlying A-roll audio!
      clip.brollOverlays = [{
        overlayId: `ov-${Date.now()}`,
        assetId: picked.assetId,
        assetLabel: picked.label,
        offsetMs: 0,
        durationMs: Math.min(clip.sourceOutMs - clip.sourceInMs, picked.sourceOutMs - picked.sourceInMs),
        sourceInMs: picked.sourceInMs,
        sourceOutMs: picked.sourceOutMs,
        cropMode: clip.cropMode,
      }];
      clip.manuallyEdited = true;
      await persistScriptMutation(next, `换盖画面：${picked.label}`);
      onToast(`已替换盖画面为 ${picked.label}（口播人声不变）`);
    } else {
      clip.assetId = picked.assetId;
      clip.sourceInMs = picked.sourceInMs;
      clip.sourceOutMs = picked.sourceOutMs;
      clip.replacedViaAlternative = true;
      clip.manuallyEdited = true;
      await persistScriptMutation(next, `换空镜：${picked.label}`);
      onToast(`已替换为备选空镜：${picked.label}`);
    }
  };

  const handleToggleCrop = async (clipIdx: number) => {
    if (!script) return;
    const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
    const clip = next.clips[clipIdx];
    if (!clip) return;
    clip.cropMode = clip.cropMode === 'face_center' ? 'blur_fit' : 'face_center';
    clip.manuallyEdited = true;
    await persistScriptMutation(next, '切换构图模式');
  };

  const handleToggleMuteVideoOnly = async (clipIdx: number) => {
    if (!script) return;
    const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
    const clip = next.clips[clipIdx];
    if (!clip) return;
    clip.muteVideoOnly = !clip.muteVideoOnly;
    clip.manuallyEdited = true;
    await persistScriptMutation(next, clip.muteVideoOnly ? '设为静音留画面' : '恢复声画同切');
  };

  const handleAdjustOutPoint = async (clipIdx: number, deltaMs: number) => {
    if (!script) return;
    const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
    const clip = next.clips[clipIdx];
    if (!clip) return;
    const asset = assetsById.get(clip.assetId);
    const maxDur = asset?.durationMs ?? clip.sourceOutMs + 2000;
    clip.sourceOutMs = Math.min(maxDur, Math.max(clip.sourceInMs + 500, clip.sourceOutMs + deltaMs));
    clip.manuallyEdited = true;
    await persistScriptMutation(next, `微调出点 ${deltaMs > 0 ? '+' : ''}${deltaMs / 1000}s`);
  };

  const handleToggleGlobal = async (
    patch: Partial<
      Pick<
        ScriptContent,
        'aspectRatio' | 'musicMode' | 'subtitleEnabled' | 'musicTrackId' | 'colorGrade' | 'transitionStyle' | 'denoiseEnabled' | 'narratorVoice'
      >
    >,
  ) => {
    if (!script) return;
    const next: ScriptContent = { ...script, ...patch };
    await persistScriptMutation(next, '更新全局成片设置');
  };

  const handleGenerateClipTts = async (clip: ScriptClip) => {
    if (!draftDetail || !script) return;
    const textToSpeak = (clip.narrationText || clip.editedText || '').trim();
    if (!textToSpeak) {
      onToast('这一段还没有旁白文案，请先点「写旁白」填一句解说');
      return;
    }
    setTtsBusyClipId(clip.clipId);
    try {
      await api.generateClipTts(draftDetail.draft.id, clip.clipId, {
        text: textToSpeak,
        voice: script.narratorVoice || 'Ethan',
      });
      await onDraftChanged(draftDetail.draft.id);
      onToast('AI 旁白已生成并挂入该镜头');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'AI 配旁白失败');
    } finally {
      setTtsBusyClipId(null);
    }
  };

  const handleGenerateAllTts = async () => {
    if (!draftDetail || !script) return;
    setTtsAllBusy(true);
    try {
      const res = await api.generateAllTts(draftDetail.draft.id, {
        voice: script.narratorVoice || 'Ethan',
      });
      await onDraftChanged(draftDetail.draft.id);
      if (res.count === 0 && (res.skippedUserRecordCount ?? 0) > 0) {
        onToast(`所有旁白镜头都已保留你的真人录音（${res.skippedUserRecordCount} 段），未被覆盖`);
      } else if ((res.skippedUserRecordCount ?? 0) > 0) {
        onToast(`已为 ${res.count} 段生成 AI 旁白，并保留了 ${res.skippedUserRecordCount} 段你的真人录音`);
      } else {
        onToast(`已为 ${res.count} 段镜头生成 AI 纪录片旁白`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '批量配旁白失败');
    } finally {
      setTtsAllBusy(false);
    }
  };

  const handleAuditionClipVo = (clip: ScriptClip) => {
    if (!clip.voiceoverRelPath) return;
    if (auditioningVoClipId === clip.clipId && voPreviewAudioRef.current) {
      voPreviewAudioRef.current.pause();
      setAuditioningVoClipId(null);
      return;
    }
    videoRef.current?.pause();
    bgmRef.current?.pause();
    voRef.current?.pause();
    setPlaying(false);
    setAuditioningBgm(false);
    if (voPreviewAudioRef.current) {
      voPreviewAudioRef.current.pause();
    }
    const url = `/media/voiceover/${albumDetail.album.id}/${encodeURIComponent(clip.voiceoverRelPath.split('/').pop() || '')}`;
    const audio = new Audio(url);
    voPreviewAudioRef.current = audio;
    setAuditioningVoClipId(clip.clipId);
    audio.onended = () => setAuditioningVoClipId(null);
    audio.onerror = () => {
      setAuditioningVoClipId(null);
      onToast('试听旁白失败，请检查音量或重新生成');
    };
    void audio.play().catch(() => {
      setAuditioningVoClipId(null);
      onToast('浏览器阻止了音频播放，请再点一次试听');
    });
  };

  const handleClearClipVo = async (clipIdx: number) => {
    if (!script) return;
    if (voPreviewAudioRef.current) {
      voPreviewAudioRef.current.pause();
      setAuditioningVoClipId(null);
    }
    const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
    const target = next.clips[clipIdx];
    if (!target) return;
    target.voiceoverRelPath = null;
    target.voiceoverSource = 'none';
    target.manuallyEdited = true;
    await persistScriptMutation(next, `移除旁白配音：${target.title || target.clipId}`);
    onToast('已移除该段旁白配音，恢复原片声音');
  };

  const handleToggleRecordClipVo = async (clip: ScriptClip) => {
    if (!draftDetail) return;
    // Stop active recording if clicking the same clip
    if (recordingClipId === clip.clipId && mediaRecorderRef.current) {
      mediaRecorderRef.current.stop();
      return;
    }

    // Non-HTTPS LAN mobile browser or missing MediaRecorder: use native file/audio capture
    const canLiveRecord =
      typeof window !== 'undefined' &&
      Boolean(window.isSecureContext) &&
      typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof MediaRecorder !== 'undefined';

    if (!canLiveRecord) {
      setUploadVoTargetClipId(clip.clipId);
      setTimeout(() => voFileInputRef.current?.click(), 10);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordChunksRef.current = [];
      const mr = new MediaRecorder(stream);
      mediaRecorderRef.current = mr;
      setRecordingClipId(clip.clipId);
      onToast('开始录音，念完这句再点一次「停录」即可自动降噪保存');

      mr.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordChunksRef.current.push(ev.data);
      };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        mediaRecorderRef.current = null;
        setRecordingClipId(null);
        const blob = new Blob(recordChunksRef.current, { type: mr.mimeType || 'audio/webm' });
        if (blob.size < 200) {
          onToast('录音时间太短，未保存');
          return;
        }
        setTtsBusyClipId(clip.clipId);
        try {
          await api.uploadClipVoiceover(draftDetail.draft.id, clip.clipId, blob, 'voiceover.webm');
          await onDraftChanged(draftDetail.draft.id);
          onToast('真人旁白已自动降噪响度对齐并挂入该镜头');
        } catch (err) {
          onToast(err instanceof Error ? err.message : '保存录音失败');
        } finally {
          setTtsBusyClipId(null);
        }
      };
      mr.start();
    } catch {
      setUploadVoTargetClipId(clip.clipId);
      setTimeout(() => voFileInputRef.current?.click(), 10);
    }
  };

  const handleVoiceoverFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !draftDetail || !uploadVoTargetClipId) return;
    const targetId = uploadVoTargetClipId;
    setUploadVoTargetClipId(null);
    setTtsBusyClipId(targetId);
    try {
      await api.uploadClipVoiceover(draftDetail.draft.id, targetId, file, file.name || 'voiceover.m4a');
      await onDraftChanged(draftDetail.draft.id);
      onToast('真人旁白已自动降噪响度对齐并挂入该镜头');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '上传旁白失败');
    } finally {
      setTtsBusyClipId(null);
    }
  };

  const handlePlaceSpotlightClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!placingSpotlightIdx || !script) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.min(0.92, Math.max(0.08, (e.clientX - rect.left) / rect.width));
    const y = Math.min(0.76, Math.max(0.14, (e.clientY - rect.top) / rect.height));
    const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
    const targetClip = next.clips[placingSpotlightIdx.clipIdx];
    const targetSpot = targetClip?.spotlights?.[placingSpotlightIdx.spotIdx];
    if (targetClip && targetSpot) {
      targetSpot.x = Number(x.toFixed(3));
      targetSpot.y = Number(y.toFixed(3));
      targetSpot.locatedByVision = true;
      targetClip.manuallyEdited = true;
      setPlacingSpotlightIdx(null);
      await persistScriptMutation(next, `微调指示点位置：${targetSpot.label}`);
      onToast(`已将「${targetSpot.label}」指示点移到你点击的位置`);
    }
  };

  // Resolve active display asset (upper B-roll overlay if present, else main clip)
  const displayAssetId = activeSlice?.rangeIdx === 0 && activeClip?.brollOverlays[0]
    ? activeClip.brollOverlays[0].assetId
    : activeClip?.assetId ?? null;
  const displayAsset = displayAssetId ? assetsById.get(displayAssetId) ?? null : null;
  const proxyUrl = displayAsset?.proxyRelPath ? `/media/proxy/${albumDetail.album.id}/${displayAsset.proxyRelPath.split('/').pop()}` : null;
  const curTrack = musicTracks.find((t) => t.id === script?.musicTrackId) ?? musicTracks[0];
  const effectiveMusicMode = script?.musicMode ?? musicMode;
  const bgmUrl = effectiveMusicMode === 'builtin' && curTrack ? `/media/music/${encodeURIComponent(curTrack.id)}` : null;
  const activeVoUrl = activeClip?.voiceoverRelPath
    ? `/media/voiceover/${albumDetail.album.id}/${encodeURIComponent(activeClip.voiceoverRelPath.split('/').pop() || '')}`
    : null;
  const activeColorFilter = COLOR_GRADE_CSS[script?.colorGrade ?? 'documentary_natural'] ?? 'none';
  const facePos = `${Math.round((displayAsset?.faceCenterX ?? 0.5) * 100)}% ${Math.round((displayAsset?.faceCenterY ?? 0.45) * 100)}%`;

  // Keep preview voiceover synchronized with active clip playback
  useEffect(() => {
    const vo = voRef.current;
    if (!vo) return;
    if (!playing || !activeVoUrl) {
      vo.pause();
      return;
    }
    vo.volume = 1.0;
    try {
      const offsetInSlice = activeSlice ? Math.max(0, playheadSec - activeSlice.timelineStartSec) : 0;
      vo.currentTime = offsetInSlice;
    } catch { /* ignore */ }
    void vo.play().catch(() => {});
  }, [playing, activeVoUrl, safeSliceIdx]);

  // Seek video cleanly whenever active slice or proxyUrl changes
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !activeSlice) return;
    const targetSec = pendingSeekSecRef.current ?? activeSlice.sourceStartSec;
    if (vid.readyState >= 1) {
      pendingSeekSecRef.current = null;
      if (Math.abs(vid.currentTime - targetSec) > 0.12) {
        try { vid.currentTime = targetSec; } catch { /* ignore */ }
      }
      if (blurBgRef.current && blurBgRef.current.readyState >= 1) {
        try { blurBgRef.current.currentTime = targetSec; } catch { /* ignore */ }
      }
      if (isPlayingRef.current) {
        void vid.play().catch(() => {});
        void blurBgRef.current?.play().catch(() => {});
      }
    } else {
      pendingSeekSecRef.current = targetSec;
    }
  }, [safeSliceIdx, proxyUrl, draftDetail?.version.versionNo]);

  // Keep preview BGM synchronized with video playback and mode toggles
  useEffect(() => {
    const audio = bgmRef.current;
    if (!audio) return;
    audio.volume = 0.65;
    if ((!playing && !auditioningBgm) || effectiveMusicMode !== 'builtin' || !bgmUrl) {
      audio.pause();
    } else {
      void audio.play().catch(() => {
        // Browser autoplay policy fallback
      });
    }
  }, [playing, auditioningBgm, effectiveMusicMode, bgmUrl]);

  const jumpToClip = (clipIdx: number) => {
    const targetSliceIdx = timelineSlices.findIndex((s) => s.clipIdx === clipIdx);
    const idx = targetSliceIdx >= 0 ? targetSliceIdx : 0;
    const slice = timelineSlices[idx];
    setSelectedClipIdx(clipIdx);
    setActiveSliceIdx(idx);
    if (slice) {
      pendingSeekSecRef.current = slice.sourceStartSec;
      setPlayheadSec(slice.timelineStartSec);
    }
  };

  const handleScrub = (targetTimelineSec: number) => {
    if (timelineSlices.length === 0) return;
    const clamped = Math.max(0, Math.min(totalDurSec, targetTimelineSec));
    let idx = timelineSlices.findIndex((s) => clamped >= s.timelineStartSec && clamped <= s.timelineEndSec);
    if (idx < 0) idx = timelineSlices.length - 1;
    const slice = timelineSlices[idx]!;
    const offsetInSlice = Math.max(0, clamped - slice.timelineStartSec);
    const sourceSec = Math.min(slice.sourceEndSec - 0.05, slice.sourceStartSec + offsetInSlice);

    pendingSeekSecRef.current = sourceSec;
    setActiveSliceIdx(idx);
    setSelectedClipIdx(slice.clipIdx);
    setPlayheadSec(clamped);

    // If staying on the same clip/file, seek video immediately for instant tactile feedback
    const vid = videoRef.current;
    if (vid && idx === safeSliceIdx && vid.readyState >= 1) {
      pendingSeekSecRef.current = null;
      try { vid.currentTime = sourceSec; } catch { /* ignore */ }
      if (blurBgRef.current && blurBgRef.current.readyState >= 1) {
        try { blurBgRef.current.currentTime = sourceSec; } catch { /* ignore */ }
      }
    }
    if (bgmRef.current && bgmRef.current.duration > 0) {
      try { bgmRef.current.currentTime = clamped % bgmRef.current.duration; } catch { /* ignore */ }
    }
    if (voRef.current && idx === safeSliceIdx && voRef.current.readyState >= 1) {
      try {
        if (offsetInSlice < voRef.current.duration) {
          voRef.current.currentTime = offsetInSlice;
          if (isPlayingRef.current) void voRef.current.play().catch(() => {});
        } else {
          voRef.current.pause();
        }
      } catch { /* ignore */ }
    }
  };

  const advanceToNextSliceOrStop = () => {
    if (safeSliceIdx < timelineSlices.length - 1) {
      const nextIdx = safeSliceIdx + 1;
      const nextSlice = timelineSlices[nextIdx]!;
      pendingSeekSecRef.current = nextSlice.sourceStartSec;
      setActiveSliceIdx(nextIdx);
      setSelectedClipIdx(nextSlice.clipIdx);
      setPlayheadSec(nextSlice.timelineStartSec);
    } else {
      videoRef.current?.pause();
      blurBgRef.current?.pause();
      bgmRef.current?.pause();
      voRef.current?.pause();
      setPlayheadSec(totalDurSec);
      isPlayingRef.current = false;
      setPlaying(false);
    }
  };

  const togglePlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (!playing) {
      setAuditioningBgm(false);
      // If at the end of the timeline, restart cleanly from 00:00
      if (totalDurSec > 0 && playheadSec >= totalDurSec - 0.15 && timelineSlices[0]) {
        const first = timelineSlices[0];
        pendingSeekSecRef.current = first.sourceStartSec;
        setActiveSliceIdx(0);
        setSelectedClipIdx(first.clipIdx);
        setPlayheadSec(0);
        if (safeSliceIdx === 0 && vid.readyState >= 1) {
          pendingSeekSecRef.current = null;
          try { vid.currentTime = first.sourceStartSec; } catch { /* ignore */ }
        }
        if (bgmRef.current) {
          try { bgmRef.current.currentTime = 0; } catch { /* ignore */ }
        }
      } else if (activeSlice && vid.readyState >= 1) {
        if (vid.currentTime < activeSlice.sourceStartSec - 0.15 || vid.currentTime >= activeSlice.sourceEndSec - 0.1) {
          try { vid.currentTime = activeSlice.sourceStartSec; } catch { /* ignore */ }
        }
      }
      vid.volume = activeVoUrl ? 0.22 : effectiveMusicMode === 'builtin' ? 0.78 : 1.0;
      isPlayingRef.current = true;
      setPlaying(true);
      void vid.play().catch(() => {});
      void blurBgRef.current?.play().catch(() => {});
      if (voRef.current && activeVoUrl) {
        voRef.current.volume = 1.0;
        void voRef.current.play().catch(() => {});
      }
      if (bgmRef.current && effectiveMusicMode === 'builtin' && bgmUrl) {
        bgmRef.current.volume = activeVoUrl ? 0.35 : 0.6;
        void bgmRef.current.play().catch(() => {
          onToast('当前手机内置浏览器不支持同时播两轨，请点「导出成片」后收听完整混音效果');
        });
      }
    } else {
      vid.pause();
      blurBgRef.current?.pause();
      bgmRef.current?.pause();
      voRef.current?.pause();
      isPlayingRef.current = false;
      setPlaying(false);
    }
  };

  const toggleAuditionBgm = () => {
    const audio = bgmRef.current;
    if (!audio || !bgmUrl) return;
    if (auditioningBgm) {
      audio.pause();
      setAuditioningBgm(false);
    } else {
      videoRef.current?.pause();
      setPlaying(false);
      audio.volume = 0.8;
      audio.currentTime = 0;
      void audio.play().then(() => {
        setAuditioningBgm(true);
      }).catch(() => {
        onToast('试听失败，请检查手机是否静音');
      });
    }
  };

  return (
    <main className="studio-workspace">
      {/* 左栏：语音优先 AI 导演面板 */}
      <section className="panel">
        <div className="panel-head">
          <div className="panel-title">
            <Mic size={16} strokeWidth={1.8} /> AI 导演
          </div>
          <span className="tabular-nums" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
            {draftDetail ? `v${draftDetail.version.versionNo}` : '待生成初稿'}
          </span>
        </div>

        <div className="chat-stream">
          {!draftDetail && (
            <div className="msg ai">
              <div className="msg-meta">语音导演已就绪</div>
              本专辑共有 {albumDetail.assets.filter((a) => a.indexStatus === 'done').length} 条已建库素材。直接按住下方说话，告诉我今天想剪什么话题、想要 35 秒短视频还是 5 分钟 Vlog！
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                <button type="button" className={`seg-tab ${tier === 'long' ? 'active' : ''}`} style={{ border: '1px solid var(--border-struct)' }} onClick={() => setTier('long')}>
                  5 分钟 Vlog
                </button>
                <button type="button" className={`seg-tab ${tier === 'short' ? 'active' : ''}`} style={{ border: '1px solid var(--border-struct)' }} onClick={() => setTier('short')}>
                  35 秒短视频
                </button>
                <button type="button" className={`seg-tab ${musicMode === 'builtin' ? 'active' : ''}`} style={{ border: '1px solid var(--border-struct)' }} onClick={() => setMusicMode('builtin')}>
                  内置配乐
                </button>
                <button type="button" className={`seg-tab ${musicMode === 'clean' ? 'active' : ''}`} style={{ border: '1px solid var(--border-struct)' }} onClick={() => setMusicMode('clean')}>
                  净音留空
                </button>
                {musicMode === 'clean' && (
                  <button type="button" className="seg-tab active" style={{ border: '1px solid var(--border-struct)' }} onClick={() => setCleanPace(cleanPace === 'calm' ? 'brisk' : 'calm')}>
                    节奏：{cleanPace === 'calm' ? '舒缓' : '轻快'}
                  </button>
                )}
              </div>
            </div>
          )}

          {chatItems.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              <div className="msg-meta">{m.meta}</div>
              {m.text}
            </div>
          ))}

          {!busy && (pendingQuickReplies.length > 0 || proposedBrief) && (
            <div className="quick-reply-box">
              {pendingQuickReplies.map((qr, i) => (
                <button
                  key={`${qr}-${i}`}
                  type="button"
                  className="quick-reply-pill"
                  onClick={() => void handleSubmitInstruction(undefined, qr, false)}
                >
                  {qr}
                </button>
              ))}
              <button
                type="button"
                className="quick-reply-go"
                onClick={() => void handleSubmitInstruction(undefined, proposedBrief || '按我们刚聊的方向开剪', true)}
              >
                直接按此开剪 →
              </button>
            </div>
          )}

          {busy && (
            <div className="msg ai" style={{ display: 'flex', alignItems: 'center', gap: 8, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)' }}>
              <Loader2 size={15} className="spin" style={{ color: 'var(--accent)', flexShrink: 0 }} />
              <span>AI 制片导演正在精读多帧镜头、编排解说与包装（约 5–15 秒）…</span>
            </div>
          )}

          {draftDetail && !busy && onOpenExport && (
            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 10px', borderRadius: 10, background: 'var(--bg-canvas)', border: '1px dashed var(--border-strong)' }}>
              <span>当前是第 v{draftDetail.version.versionNo} 版剪辑初稿，满意后点右侧导出 MP4。</span>
              <button type="button" className="btn-subtle" onClick={onOpenExport}>去导出</button>
            </div>
          )}

          {pendingConflict && (
            <div className="diff-card" data-testid="conflict-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>
                <span>本轮改动摘要</span>
                <span className="tabular-nums" style={{ color: 'var(--accent)' }}>
                  {formatSec(pendingConflict.diff.beforeDurationSec)} → {formatSec(pendingConflict.diff.afterDurationSec)}
                </span>
              </div>
              <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                {pendingConflict.diff.bullets.map((b, i) => <li key={i}>{b}</li>)}
              </ul>
              <div className="diff-warn">
                将影响你手工调整过的片段：{pendingConflict.diff.conflictedTitles.join('、')}。确认应用会自动保存旧版快照。
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn-primary" style={{ height: 30, fontSize: 12 }} onClick={confirmConflictApply}>确认应用改动</button>
                <button className="btn-ghost" style={{ height: 30, fontSize: 12 }} onClick={() => setPendingConflict(null)}>保留旧版</button>
              </div>
            </div>
          )}
        </div>

        <form className="voice-dock-wrap" onSubmit={handleSubmitInstruction}>
          <div className="voice-dock-row">
            <input
              ref={inputRef}
              className="text-input"
              style={{ height: 38 }}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder={isSecureVoiceContext ? '语音转写或输入指令…' : '点键盘麦克风语音听写或打字…'}
            />
            <button className="icon-btn" type="submit" disabled={busy || !instruction.trim()} aria-label="发送指令">
              <Send size={15} />
            </button>
          </div>
          <div className="voice-dock-row">
            <button
              type="button"
              className={`voice-hold-btn ${listening ? 'recording' : ''}`}
              disabled={busy}
              onClick={handleVoicePress}
            >
              <Mic size={16} strokeWidth={2} />
              <span>
                {busy
                  ? 'AI 导演编排中…'
                  : listening
                    ? '正在聆听…'
                    : isSecureVoiceContext
                      ? '按住说话，告诉导演怎么改'
                      : '点此呼出手机键盘语音听写'}
              </span>
            </button>
            <button type="button" className="icon-btn" onClick={() => inputRef.current?.focus()} aria-label="聚焦输入">
              <Keyboard size={16} />
            </button>
          </div>
        </form>
      </section>

      {/* 中栏：微信视频号取景监视器（唯一设计签名） */}
      <section className="monitor-col">
        <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12.5 }}>
          <span style={{ fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span>成片监视器</span>
            {draftDetail && (
              <span
                className="tabular-nums"
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  color: 'var(--accent)',
                  background: 'var(--accent-soft)',
                  padding: '2px 7px',
                  borderRadius: 99,
                }}
              >
                v{draftDetail.version.versionNo} · 第 {Math.min(selectedClipIdx + 1, Math.max(1, script?.clips.length ?? 1))}/{script?.clips.length ?? 0} 段
              </span>
            )}
          </span>
          <div className="seg-tabs">
            <button
              className={`seg-tab ${(script?.aspectRatio ?? aspect) === '9:16' ? 'active' : ''}`}
              onClick={() => (script ? handleToggleGlobal({ aspectRatio: '9:16' }) : setAspect('9:16'))}
            >
              9:16 竖屏
            </button>
            <button
              className={`seg-tab ${(script?.aspectRatio ?? aspect) === '16:9' ? 'active' : ''}`}
              onClick={() => (script ? handleToggleGlobal({ aspectRatio: '16:9' }) : setAspect('16:9'))}
            >
              16:9 横屏
            </button>
          </div>
        </div>

        <div
          className={`monitor-frame ${(script?.aspectRatio ?? aspect) === '16:9' ? 'landscape' : ''}`}
          style={placingSpotlightIdx ? { cursor: 'crosshair', outline: '2px solid #f59e0b' } : undefined}
          onClick={(e) => { if (placingSpotlightIdx) void handlePlaceSpotlightClick(e); }}
        >
          {proxyUrl ? (
            <>
              {activeClip?.cropMode === 'blur_fit' && (
                <video ref={blurBgRef} className="monitor-video blur-bg" src={proxyUrl} muted playsInline />
              )}
              <video
                ref={videoRef}
                className={`monitor-video ${activeClip?.cropMode === 'blur_fit' ? 'blur-fg' : ''}`}
                style={{
                  ...(activeClip?.cropMode === 'face_center' ? { objectPosition: facePos } : {}),
                  filter: activeColorFilter,
                }}
                src={proxyUrl}
                muted={activeClip?.muteVideoOnly}
                playsInline
                onLoadedMetadata={() => {
                  const vid = videoRef.current;
                  if (!vid || !activeSlice) return;
                  const targetSec = pendingSeekSecRef.current ?? activeSlice.sourceStartSec;
                  pendingSeekSecRef.current = null;
                  try { vid.currentTime = targetSec; } catch { /* ignore */ }
                  if (blurBgRef.current && blurBgRef.current.readyState >= 1) {
                    try { blurBgRef.current.currentTime = targetSec; } catch { /* ignore */ }
                  }
                  if (isPlayingRef.current) {
                    vid.volume = activeVoUrl ? 0.22 : effectiveMusicMode === 'builtin' ? 0.78 : 1.0;
                    void vid.play().catch(() => {});
                    void blurBgRef.current?.play().catch(() => {});
                  }
                }}
                onTimeUpdate={() => {
                  const vid = videoRef.current;
                  if (!vid || !activeSlice || vid.seeking || pendingSeekSecRef.current !== null) return;
                  const rel = Math.max(0, vid.currentTime - activeSlice.sourceStartSec);
                  setPlayheadSec(Math.min(activeSlice.timelineEndSec, activeSlice.timelineStartSec + rel));
                  if (isPlayingRef.current && vid.currentTime >= activeSlice.sourceEndSec - 0.08) {
                    advanceToNextSliceOrStop();
                  }
                }}
                onEnded={() => {
                  if (isPlayingRef.current) {
                    advanceToNextSliceOrStop();
                  }
                }}
              />
              {bgmUrl && <audio ref={bgmRef} src={bgmUrl} loop preload="auto" />}
              {activeVoUrl && <audio ref={voRef} src={activeVoUrl} preload="auto" />}
            </>
          ) : (
            <svg className="monitor-video" viewBox="0 0 360 640" preserveAspectRatio="xMidYMid slice">
              <defs>
                <linearGradient id="studioSky" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#192d3d" />
                  <stop offset="45%" stopColor="#4e6e7c" />
                  <stop offset="74%" stopColor="#e39c58" />
                  <stop offset="100%" stopColor="#3b2b27" />
                </linearGradient>
              </defs>
              <rect width="360" height="640" fill="url(#studioSky)" />
              <circle cx="248" cy="236" r="34" fill="#fff2cf" opacity="0.82" />
              <path d="M0 410 L95 295 L182 365 L278 260 L360 340 L360 640 L0 640 Z" fill="#2c333b" opacity="0.85" />
              <path d="M278 260 L246 312 L274 306 L310 326 L360 340 L278 260 Z" fill="#f3b673" opacity="0.68" />
            </svg>
          )}

          {activeClip?.brollOverlays[0] && (
            <div className={`broll-pill-live ${activeClip?.graphicCard?.title ? 'has-card' : ''}`}>
              盖画面 · {activeClip.brollOverlays[0].assetLabel}
            </div>
          )}

          {activeClip?.graphicCard?.title ? (
            <div className={`editorial-card-overlay kind-${activeClip.graphicCard.kind || 'doc_card'}`}>
              {activeClip.graphicCard.badge && (
                <div className="editorial-card-badge">{activeClip.graphicCard.badge}</div>
              )}
              <div className="editorial-card-title">{activeClip.graphicCard.title}</div>
              {activeClip.graphicCard.subtitle && (
                <div className="editorial-card-sub">{activeClip.graphicCard.subtitle}</div>
              )}
            </div>
          ) : activeClip?.fancyTitle?.text ? (
            <div className={`fancy-title-overlay style-${activeClip.fancyTitle.style || 'banner_yellow'}`}>
              {activeClip.fancyTitle.style === 'location_pill' ? `📍 ${activeClip.fancyTitle.text}` : activeClip.fancyTitle.text}
            </div>
          ) : null}

          {activeClip?.spotlights && activeClip.spotlights.map((sp, spIdx) => (
            <div
              key={`${sp.label}-${spIdx}`}
              className="spotlight-pin"
              style={{ left: `${Math.round(sp.x * 100)}%`, top: `${Math.round(sp.y * 100)}%` }}
              title="点「调位置」后轻点画面可移动此指示点"
            >
              <span className="spotlight-tag">{sp.label}</span>
              <span className="spotlight-stem" />
              <span className="spotlight-dot" />
            </div>
          ))}

          {placingSpotlightIdx && (
            <div className="spotlight-place-hint">
              轻点画面中目标的位置即可移动指示点
            </div>
          )}

          <div className="safe-guide-right" aria-hidden="true"><span /><span /><span /></div>
          <div className="safe-guide-bottom" aria-hidden="true">视频号标题防遮挡区</div>

          {(script?.subtitleEnabled ?? true) &&
            (activeClip?.narrationText || activeClip?.editedText) &&
            (!activeClip?.muteVideoOnly || Boolean(activeClip?.narrationText)) && (
              <div className="subtitle-overlay">
                {(activeClip?.narrationText || activeClip?.editedText || '').slice(0, 32)}
              </div>
            )}
        </div>

        <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              className="icon-btn"
              style={{ borderRadius: '50%', background: 'var(--ink-primary)', color: 'var(--bg-surface)', border: 'none' }}
              onClick={togglePlay}
              aria-label="播放预览"
            >
              {playing ? <Pause size={14} /> : <Play size={14} />}
            </button>
            <input
              type="range"
              className="timeline-scrubber"
              aria-label="拖动预演进度条"
              min={0}
              max={Math.max(0.1, Number(totalDurSec.toFixed(2)))}
              step={0.1}
              value={Math.min(Math.max(0, playheadSec), Math.max(0.1, totalDurSec))}
              disabled={!script || totalDurSec <= 0}
              onChange={(e) => handleScrub(Number(e.target.value))}
            />
            <span className="tabular-nums" style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-secondary)', whiteSpace: 'nowrap' }}>
              {formatSec(playheadSec)} / {formatSec(totalDurSec)}
            </span>
          </div>

          <div className="audio-bar">
            <div className="audio-meta">
              <Music size={15} style={{ flexShrink: 0 }} />
              {effectiveMusicMode === 'clean' ? (
                <span>
                  净音留空 · {(script?.cleanPace ?? cleanPace) === 'calm' ? '舒缓' : '轻快'}（视频号配歌）
                </span>
              ) : (
                <select
                  aria-label="选择背景配乐"
                  value={curTrack?.id ?? ''}
                  onChange={(e) => {
                    if (script) void handleToggleGlobal({ musicTrackId: e.target.value });
                  }}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--ink-primary)',
                    fontSize: 12.5,
                    fontWeight: 600,
                    fontFamily: 'var(--font-sans)',
                    minWidth: 0,
                    maxWidth: '100%',
                    cursor: 'pointer',
                    outline: 'none',
                  }}
                >
                  {musicTracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      《{t.title}》({t.mood})
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="audio-mode-btn"
                onClick={() => setMusicLibOpen(true)}
                style={{ color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
              >
                <Search size={12} /> 搜免费曲库
              </button>
              {effectiveMusicMode === 'builtin' && bgmUrl && (
                <button
                  type="button"
                  className="audio-mode-btn"
                  onClick={toggleAuditionBgm}
                >
                  {auditioningBgm ? '停试听' : '试听配乐'}
                </button>
              )}
              <button
                className="audio-mode-btn"
                onClick={() => {
                  const nextMode: MusicMode = (script?.musicMode ?? musicMode) === 'builtin' ? 'clean' : 'builtin';
                  setAuditioningBgm(false);
                  if (script) void handleToggleGlobal({ musicMode: nextMode });
                  else setMusicMode(nextMode);
                }}
              >
                {(script?.musicMode ?? musicMode) === 'builtin' ? '切净音' : '切配乐'}
              </button>
              <button
                className="audio-mode-btn"
                onClick={() => script && void handleToggleGlobal({ subtitleEnabled: !script.subtitleEnabled })}
              >
                {(script?.subtitleEnabled ?? true) ? '字幕开' : '字幕关'}
              </button>
            </div>
          </div>

          {script && (
            <div className="film-craft-bar">
              <div className="film-craft-row">
                <label className="craft-chip">
                  <span>调色</span>
                  <select
                    aria-label="画面调色风格"
                    value={script.colorGrade ?? 'documentary_natural'}
                    onChange={(e) => void handleToggleGlobal({ colorGrade: e.target.value as ColorGrade })}
                  >
                    {COLOR_GRADE_LABELS.map((c) => (
                      <option key={c.id} value={c.id}>{c.label}</option>
                    ))}
                  </select>
                </label>
                <label className="craft-chip">
                  <span>转场</span>
                  <select
                    aria-label="镜头转场风格"
                    value={script.transitionStyle ?? 'dissolve'}
                    onChange={(e) => void handleToggleGlobal({ transitionStyle: e.target.value as TransitionStyle })}
                  >
                    {TRANSITION_LABELS.map((t) => (
                      <option key={t.id} value={t.id}>{t.label}</option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className={`audio-mode-btn ${script.denoiseEnabled !== false ? 'active-chip' : ''}`}
                  onClick={() => void handleToggleGlobal({ denoiseEnabled: !(script.denoiseEnabled !== false) })}
                >
                  {script.denoiseEnabled !== false ? '风噪降噪开' : '降噪关'}
                </button>
              </div>
              <div className="film-craft-row">
                <label className="craft-chip">
                  <span>旁白声</span>
                  <select
                    aria-label="AI旁白音色"
                    value={script.narratorVoice ?? 'Ethan'}
                    onChange={(e) => void handleToggleGlobal({ narratorVoice: e.target.value as NarratorVoice })}
                  >
                    {NARRATOR_VOICE_LABELS.map((v) => (
                      <option key={v.id} value={v.id}>{v.label}</option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="audio-mode-btn craft-tts-btn"
                  disabled={ttsAllBusy}
                  onClick={() => void handleGenerateAllTts()}
                >
                  {ttsAllBusy ? <Loader2 size={12} className="spin" /> : <Sparkles size={12} />}
                  {ttsAllBusy ? '全片配音中…' : '一键全片 AI 配旁白'}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 右栏：极简精修台（文稿删字 + 分镜双层卡片） */}
      <section className="panel">
        <div className="panel-head">
          <div className="seg-tabs">
            <button className={`seg-tab ${refineTab === 'script' ? 'active' : ''}`} onClick={() => setRefineTab('script')}>
              文稿删字剪片
            </button>
            <button className={`seg-tab ${refineTab === 'cards' ? 'active' : ''}`} onClick={() => setRefineTab('cards')}>
              分镜卡片微调
            </button>
          </div>
          <span className="tabular-nums" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
            {script ? `${script.clips.length} 段` : '0 段'}
          </span>
        </div>

        <div className="refine-body">
          {!script ? (
            <div style={{ textAlign: 'center', padding: '56px 20px', color: 'var(--ink-secondary)', fontSize: 13.5 }}>
              <Sparkles size={22} style={{ color: 'var(--accent)', marginBottom: 8 }} />
              <div>在左侧语音告诉 AI 导演你的想法后，分镜文稿与备选镜头会立即出现在这里。</div>
            </div>
          ) : refineTab === 'script' ? (
            script.clips.map((clip, idx) => (
              <div
                key={clip.clipId}
                className={`script-block ${idx === selectedClipIdx ? 'active-play' : ''}`}
                onClick={() => jumpToClip(idx)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--ink-muted)' }}>
                  <span className="tabular-nums">
                    {String(idx + 1).padStart(2, '0')} · {clip.kind === 'aroll' ? '口播主段' : '风景空镜'} · {(computeClipDurMs(clip) / 1000).toFixed(1)}s
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {clip.kind === 'aroll' && (
                      <button
                        type="button"
                        className="btn-subtle"
                        style={{ height: 24, fontSize: 11.5 }}
                        onClick={(e) => { e.stopPropagation(); void handleToggleMuteVideoOnly(idx); }}
                      >
                        {clip.muteVideoOnly ? <VolumeX size={12} /> : <Volume2 size={12} />}
                        {clip.muteVideoOnly ? '仅留画面' : '声画同切'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="broll-attach"
                      onClick={(e) => { e.stopPropagation(); void handleSwapOverlay(idx); }}
                    >
                      <RefreshCw size={11} />
                      {clip.brollOverlays[0] ? `换盖画面：${clip.brollOverlays[0].assetLabel.slice(0, 14)}` : '换画面'}
                    </button>
                  </div>
                </div>

                {editingClipId === clip.clipId ? (
                  <div style={{ display: 'flex', gap: 6 }} onClick={(e) => e.stopPropagation()}>
                    <input
                      className="text-input"
                      style={{ height: 34 }}
                      defaultValue={clip.editedText}
                      onBlur={(e) => {
                        const val = e.target.value;
                        setEditingClipId(null);
                        if (val !== clip.editedText) {
                          const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
                          next.clips[idx]!.editedText = val;
                          next.clips[idx]!.manuallyEdited = true;
                          void persistScriptMutation(next, '修正字幕错别字');
                        }
                      }}
                      autoFocus
                    />
                  </div>
                ) : (
                  <div style={{ fontSize: 14.5, lineHeight: 1.65 }}>
                    {clip.editedText ? (
                      <>
                        {splitClauses(clip.editedText).map((cl, cIdx) => (
                          <span
                            key={cIdx}
                            className="clause"
                            title="点击删掉此句"
                            onClick={(e) => { e.stopPropagation(); void handleDeleteClause(idx, cIdx); }}
                          >
                            {cl}
                          </span>
                        ))}
                        <button
                          type="button"
                          className="btn-subtle"
                          style={{ height: 22, fontSize: 11, marginLeft: 8 }}
                          onClick={(e) => { e.stopPropagation(); setEditingClipId(clip.clipId); }}
                        >
                          改错字
                        </button>
                      </>
                    ) : (
                      <span style={{ color: 'var(--ink-secondary)', fontSize: 13 }}>[纯画面空镜] {clip.title}</span>
                    )}
                  </div>
                )}

                {/* 双模式旁白解说区（AI 配音 + 真人录音） */}
                <div className="narration-box" onClick={(e) => e.stopPropagation()}>
                  <div className="narration-head">
                    <span className="narration-label">
                      旁白解说
                      {clip.voiceoverRelPath && (
                        <>
                          <em className={`vo-badge ${clip.voiceoverSource === 'user_record' ? 'is-user' : 'is-ai'}`}>
                            {clip.voiceoverSource === 'user_record' ? '✓ 真人旁白' : '✓ AI旁白'}
                          </em>
                          <button
                            type="button"
                            className="btn-subtle"
                            style={{ height: 20, fontSize: 10.5, padding: '0 6px' }}
                            onClick={() => handleAuditionClipVo(clip)}
                          >
                            {auditioningVoClipId === clip.clipId ? '停听' : '▶ 试听'}
                          </button>
                          <button
                            type="button"
                            className="btn-subtle"
                            style={{ height: 20, fontSize: 10.5, padding: '0 6px', color: 'var(--ink-muted)' }}
                            onClick={() => void handleClearClipVo(idx)}
                          >
                            删音
                          </button>
                        </>
                      )}
                    </span>
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn-subtle"
                        style={{ height: 22, fontSize: 11 }}
                        onClick={() => setEditingNarrationClipId(editingNarrationClipId === clip.clipId ? null : clip.clipId)}
                      >
                        {clip.narrationText ? '改旁白' : '+ 写旁白'}
                      </button>
                      <button
                        type="button"
                        className="btn-subtle"
                        style={{ height: 22, fontSize: 11, color: 'var(--accent)' }}
                        disabled={ttsBusyClipId === clip.clipId}
                        onClick={() => void handleGenerateClipTts(clip)}
                      >
                        {ttsBusyClipId === clip.clipId ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                        AI配这句
                      </button>
                      <button
                        type="button"
                        className={`btn-subtle ${recordingClipId === clip.clipId ? 'recording-pill' : ''}`}
                        style={{ height: 22, fontSize: 11 }}
                        disabled={ttsBusyClipId === clip.clipId}
                        onClick={() => void handleToggleRecordClipVo(clip)}
                      >
                        {recordingClipId === clip.clipId ? <Square size={10} /> : <Mic size={11} />}
                        {recordingClipId === clip.clipId ? '停录保存' : '自己录'}
                      </button>
                    </div>
                  </div>
                  {editingNarrationClipId === clip.clipId ? (
                    <textarea
                      className="text-input"
                      style={{ minHeight: 54, padding: '6px 8px', fontSize: 12.5, lineHeight: 1.5, marginTop: 4 }}
                      defaultValue={clip.narrationText || ''}
                      placeholder="写一句像纪录片博主那样真诚、有画面感的旁白…"
                      onBlur={(e) => {
                        const val = e.target.value.trim();
                        setEditingNarrationClipId(null);
                        if (val !== (clip.narrationText || '')) {
                          const next: ScriptContent = JSON.parse(JSON.stringify(script)) as ScriptContent;
                          next.clips[idx]!.narrationText = val;
                          next.clips[idx]!.manuallyEdited = true;
                          void persistScriptMutation(next, '编辑旁白解说词');
                        }
                      }}
                      autoFocus
                    />
                  ) : clip.narrationText ? (
                    <div className="narration-text">{clip.narrationText}</div>
                  ) : null}
                </div>

                {(clip.graphicCard?.title || clip.fancyTitle?.text || (clip.spotlights && clip.spotlights.length > 0) || (clip.sfxCue && clip.sfxCue !== 'none')) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                    {clip.graphicCard?.title && (
                      <span className="editorial-tag-pill">
                        {clip.graphicCard.kind === 'opening_slate'
                          ? '片头大卡'
                          : clip.graphicCard.kind === 'location_bar'
                            ? '地标条'
                            : clip.graphicCard.kind === 'variety_pop'
                              ? '花字'
                              : '科普卡'}
                        ：{clip.graphicCard.title}
                      </span>
                    )}
                    {!clip.graphicCard?.title && clip.fancyTitle?.text && (
                      <span style={{ fontSize: 11.5, fontWeight: 700, padding: '2px 8px', borderRadius: 6, background: '#fef3c7', color: '#92400e' }}>
                        花字：{clip.fancyTitle.text}
                      </span>
                    )}
                    {clip.sfxCue && clip.sfxCue !== 'none' && (
                      <span className="sfx-tag-pill">
                        音效：{clip.sfxCue === 'whoosh' ? '扫风转场' : clip.sfxCue === 'chime' ? '清脆弹出' : '快门定格'}
                      </span>
                    )}
                    {clip.spotlights?.map((sp, spIdx) => (
                      <button
                        key={`${sp.label}-${spIdx}`}
                        type="button"
                        className="btn-subtle"
                        style={{ height: 22, fontSize: 11, background: '#fef9c3', borderColor: '#f59e0b', color: '#854d0e' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          jumpToClip(idx);
                          setPlacingSpotlightIdx({ clipIdx: idx, spotIdx: spIdx });
                          onToast(`请直接点击监视器画面里「${sp.label}」所在位置`);
                        }}
                      >
                        ◉ 指向「{sp.label}」· 调位置
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))
          ) : (
            script.clips.map((clip: ScriptClip, idx) => (
              <div
                key={clip.clipId}
                className={`shot-card ${idx === selectedClipIdx ? 'active-play' : ''}`}
                onClick={() => jumpToClip(idx)}
              >
                <div className="shot-thumb">
                  <span>{clip.deviceHint === 'dji' ? 'DJI' : '手机'} · {clip.brollOverlays[0] ? '盖画面' : clip.kind === 'aroll' ? '口播' : '空镜'}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{clip.title}</strong>
                    <span className="tabular-nums" style={{ fontSize: 12, color: 'var(--ink-muted)', fontWeight: 600 }}>
                      {(computeClipDurMs(clip) / 1000).toFixed(1)}s
                    </span>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {clip.brollOverlays[0] ? `上层盖画面：${clip.brollOverlays[0].assetLabel}` : (clip.editedText || '纯风景空镜')}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button className="btn-subtle" onClick={(e) => { e.stopPropagation(); void handleSwapOverlay(idx); }}>
                      {clip.kind === 'aroll' ? '换盖画面' : '换备选镜头'}
                    </button>
                    <button className="btn-subtle" onClick={(e) => { e.stopPropagation(); void handleToggleCrop(idx); }}>
                      {clip.cropMode === 'face_center' ? '构图：人脸居中' : '构图：背景模糊'}
                    </button>
                    <button className="btn-subtle tabular-nums" onClick={(e) => { e.stopPropagation(); void handleAdjustOutPoint(idx, -500); }}>
                      -0.5s
                    </button>
                    <button className="btn-subtle tabular-nums" onClick={(e) => { e.stopPropagation(); void handleAdjustOutPoint(idx, 500); }}>
                      +0.5s
                    </button>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      <input
        ref={voFileInputRef}
        type="file"
        accept="audio/*"
        style={{ display: 'none' }}
        onChange={(e) => void handleVoiceoverFileSelected(e)}
      />

      <MusicLibraryModal
        open={musicLibOpen}
        onClose={() => setMusicLibOpen(false)}
        onTrackApplied={async (track) => {
          if (onMusicTracksChanged) await onMusicTracksChanged();
          setMusicMode('builtin');
          if (script) {
            await handleToggleGlobal({ musicMode: 'builtin', musicTrackId: track.id });
          }
        }}
        onToast={onToast}
      />
    </main>
  );
};

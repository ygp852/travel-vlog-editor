import { z } from 'zod';

export const AspectRatioSchema = z.enum(['9:16', '16:9']);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;

export const MusicModeSchema = z.enum(['builtin', 'clean']);
export type MusicMode = z.infer<typeof MusicModeSchema>;

export const CleanPaceSchema = z.enum(['brisk', 'calm']);
export type CleanPace = z.infer<typeof CleanPaceSchema>;

export const CropModeSchema = z.enum(['face_center', 'blur_fit']);
export type CropMode = z.infer<typeof CropModeSchema>;

export const KeepRangeSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().positive(),
});
export type KeepRange = z.infer<typeof KeepRangeSchema>;

export const BrollOverlaySchema = z.object({
  overlayId: z.string().min(1),
  assetId: z.string().min(1),
  assetLabel: z.string().default(''),
  offsetMs: z.number().int().nonnegative(),
  durationMs: z.number().int().positive(),
  sourceInMs: z.number().int().nonnegative(),
  sourceOutMs: z.number().int().positive(),
  cropMode: CropModeSchema.default('face_center'),
});
export type BrollOverlay = z.infer<typeof BrollOverlaySchema>;

export const AlternativeShotSchema = z.object({
  assetId: z.string().min(1),
  label: z.string(),
  sourceInMs: z.number().int().nonnegative(),
  sourceOutMs: z.number().int().positive(),
  sceneType: z.string().default(''),
});
export type AlternativeShot = z.infer<typeof AlternativeShotSchema>;

export const FancyTitleStyleSchema = z.enum(['banner_yellow', 'location_pill', 'cinematic_top']);
export type FancyTitleStyle = z.infer<typeof FancyTitleStyleSchema>;

export const FancyTitleSchema = z.object({
  text: z.string().min(1),
  style: FancyTitleStyleSchema.default('banner_yellow'),
});
export type FancyTitle = z.infer<typeof FancyTitleSchema>;

export const GraphicCardKindSchema = z.enum(['opening_slate', 'doc_card', 'location_bar', 'variety_pop']);
export type GraphicCardKind = z.infer<typeof GraphicCardKindSchema>;

export const GraphicCardSchema = z.object({
  kind: GraphicCardKindSchema.default('doc_card'),
  title: z.string().min(1),
  subtitle: z.string().default(''),
  badge: z.string().default(''),
});
export type GraphicCard = z.infer<typeof GraphicCardSchema>;

export const StylePresetSchema = z.enum(['documentary', 'cinematic_vlog', 'lively_edu', 'custom']);
export type StylePreset = z.infer<typeof StylePresetSchema>;

export const ColorGradeSchema = z.enum(['none', 'documentary_natural', 'warm_savanna', 'cinematic_teal', 'fresh_film']);
export type ColorGrade = z.infer<typeof ColorGradeSchema>;

export const TransitionStyleSchema = z.enum(['cut', 'dissolve', 'fade_black']);
export type TransitionStyle = z.infer<typeof TransitionStyleSchema>;

export const SfxCueSchema = z.enum(['none', 'whoosh', 'chime', 'shutter']);
export type SfxCue = z.infer<typeof SfxCueSchema>;

export const NarratorVoiceSchema = z.enum(['Ethan', 'Cherry', 'Serena', 'Chelsie']);
export type NarratorVoice = z.infer<typeof NarratorVoiceSchema>;

export const SpotlightCalloutSchema = z.object({
  label: z.string().min(1),
  targetQuery: z.string().default(''),
  x: z.number().min(0.08).max(0.92).default(0.5),
  y: z.number().min(0.14).max(0.76).default(0.45),
  locatedByVision: z.boolean().default(false),
});
export type SpotlightCallout = z.infer<typeof SpotlightCalloutSchema>;

export const ScriptClipSchema = z.object({
  clipId: z.string().min(1),
  originClipId: z.string().min(1),
  kind: z.enum(['aroll', 'broll']),
  assetId: z.string().min(1),
  title: z.string().default(''),
  deviceHint: z.enum(['dji', 'phone', 'mixed']).default('phone'),
  sourceInMs: z.number().int().nonnegative(),
  sourceOutMs: z.number().int().positive(),
  keepRanges: z.array(KeepRangeSchema).default([]),
  muteVideoOnly: z.boolean().default(false),
  originalText: z.string().default(''),
  editedText: z.string().default(''),
  narrationText: z.string().default(''),
  voiceoverRelPath: z.string().nullable().optional(),
  voiceoverSource: z.enum(['none', 'ai_tts', 'user_record']).default('none'),
  fancyTitle: FancyTitleSchema.nullable().optional(),
  graphicCard: GraphicCardSchema.nullable().optional(),
  spotlights: z.array(SpotlightCalloutSchema).default([]),
  sfxCue: SfxCueSchema.default('none'),
  cropMode: CropModeSchema.default('face_center'),
  brollOverlays: z.array(BrollOverlaySchema).default([]),
  alternatives: z.array(AlternativeShotSchema).default([]),
  manuallyEdited: z.boolean().default(false),
  replacedViaAlternative: z.boolean().default(false),
  replacedManually: z.boolean().default(false),
  initialDurationMs: z.number().int().positive().optional(),
  initialSourceInMs: z.number().int().nonnegative().optional(),
  initialSourceOutMs: z.number().int().positive().optional(),
});
export type ScriptClip = z.infer<typeof ScriptClipSchema>;

export const ScriptContentSchema = z.object({
  directorNote: z.string().default(''),
  targetDurationSec: z.number().positive(),
  aspectRatio: AspectRatioSchema.default('9:16'),
  stylePreset: StylePresetSchema.default('documentary'),
  colorGrade: ColorGradeSchema.default('documentary_natural'),
  transitionStyle: TransitionStyleSchema.default('dissolve'),
  denoiseEnabled: z.boolean().default(true),
  narratorVoice: NarratorVoiceSchema.default('Ethan'),
  musicMode: MusicModeSchema.default('builtin'),
  musicTrackId: z.string().default('warm-plateau'),
  musicReason: z.string().default(''),
  cleanPace: CleanPaceSchema.default('calm'),
  subtitleEnabled: z.boolean().default(true),
  clips: z.array(ScriptClipSchema),
});
export type ScriptContent = z.infer<typeof ScriptContentSchema>;

export const DiffSummarySchema = z.object({
  beforeDurationSec: z.number(),
  afterDurationSec: z.number(),
  addedCount: z.number().int(),
  removedCount: z.number().int(),
  replacedCount: z.number().int(),
  bullets: z.array(z.string()),
  conflictedClipIds: z.array(z.string()),
  conflictedTitles: z.array(z.string()),
});
export type DiffSummary = z.infer<typeof DiffSummarySchema>;

export interface MusicTrack {
  id: string;
  title: string;
  mood: '轻松' | '温暖' | '治愈' | '燃动';
  bpm: number;
  filename: string;
}

export interface SafeSettingsView {
  dataDir: string;
  directorProvider: 'deepseek' | 'custom';
  directorKeyMasked: string;
  directorKeyConfigured: boolean;
  directorBaseUrl: string;
  directorModel: string;
  multimodalProvider: 'dashscope' | 'doubao' | 'custom';
  multimodalKeyMasked: string;
  multimodalKeyConfigured: boolean;
  multimodalBaseUrl: string;
  multimodalAsrModel: string;
  multimodalVlModel: string;
  localAsrFallback: boolean;
  costAlertThresholdCny: number;
  lanEnabled: boolean;
  lanPasscodeConfigured: boolean;
  lanAccessUrls: string[];
  jianyingDraftDir: string;
  hostPlatform: string;
  isMacOrWin: boolean;
  directorVerified: boolean;
  multimodalVerified: boolean;
}

export interface AlbumSummary {
  id: string;
  title: string;
  status: 'empty' | 'indexing' | 'partial_ready' | 'ready';
  assetCount: number;
  indexedCount: number;
  failedCount: number;
  rejectedCount: number;
  totalDurationMs: number;
  draftCount: number;
  exportCount: number;
  latestRetainRate: number | null;
  latestActiveEditSec: number | null;
  isSample: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SourceRootRecord {
  id: string;
  albumId: string;
  label: string;
  rootPath: string;
  deviceHint: 'dji' | 'phone' | 'mixed';
  clockOffsetSec: number;
  existsOnDisk?: boolean;
}

export interface MediaAssetRecord {
  id: string;
  albumId: string;
  sourceRootId: string;
  relPath: string;
  filename: string;
  fileSize: number;
  durationMs: number;
  contentFingerprint: string;
  fps: number;
  width: number;
  height: number;
  capturedAt: string;
  proxyRelPath: string | null;
  audioRelPath: string | null;
  lrfStatus: 'reused' | 'fallback_audio' | 'fallback_proxy' | 'none';
  qualityFlag: 'ok' | 'black' | 'shaky' | 'overexposed';
  rescuedByUser: boolean;
  indexStatus: 'pending' | 'done' | 'failed';
  errorMsg: string | null;
  deviceHint?: 'dji' | 'phone' | 'mixed';
  transcriptText?: string;
  visualSummary?: string;
  sceneType?: string;
  faceCenterX?: number;
  faceCenterY?: number;
  keyframeRelPath?: string | null;
}

export interface ScriptDraftSummary {
  id: string;
  albumId: string;
  title: string;
  tier: 'short' | 'long';
  currentVersion: number;
  updatedAt: string;
}

export interface EvalMetricRecord {
  id: string;
  albumId: string;
  draftId: string;
  draftTier: 'short' | 'long';
  directRetainRate: number;
  altHitRate: number;
  activeEditSec: number;
  exportPath: string;
  createdAt: string;
}

export interface JobRecord {
  id: string;
  albumId: string;
  draftId: string | null;
  type: 'index' | 'export';
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  stage: string;
  progress: number;
  completedItems: number;
  totalItems: number;
  estimatedCostCny: number;
  errorMsg: string | null;
  resultJson: string | null;
  updatedAt: string;
}

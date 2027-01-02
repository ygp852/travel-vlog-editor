import type {
  AlbumSummary,
  AspectRatio,
  CleanPace,
  DiffSummary,
  EvalMetricRecord,
  JobRecord,
  MediaAssetRecord,
  MusicMode,
  MusicTrack,
  SafeSettingsView,
  ScriptContent,
  ScriptDraftSummary,
  SourceRootRecord,
} from '../shared/schema';

export interface AuthStatus {
  requireAuth: boolean;
  authenticated: boolean;
  isLoopback: boolean;
}

export interface SettingsBundle {
  settings: SafeSettingsView;
  preferences: {
    preferredAspectRatio: AspectRatio;
    preferredMusicMode: MusicMode;
    frequentDeletedScenes: Record<string, number>;
    updatedAt: string;
  };
  costLogs: Array<{
    id: string;
    operation: string;
    provider: string;
    estimatedCostCny: number;
    note: string;
    createdAt: string;
  }>;
  musicTracks: MusicTrack[];
}

export interface AlbumDetail {
  album: AlbumSummary;
  sourceRoots: SourceRootRecord[];
  assets: MediaAssetRecord[];
  drafts: ScriptDraftSummary[];
  latestIndexJob: JobRecord | null;
  latestExportJob: JobRecord | null;
  evalMetrics: EvalMetricRecord[];
}

export interface DraftDetail {
  draft: ScriptDraftSummary & { activeEditSec: number };
  version: {
    id: string;
    versionNo: number;
    instruction: string;
    diffJson: string | null;
    content: ScriptContent;
    createdAt: string;
  };
  versions: Array<{ versionNo: number; instruction: string; createdAt: string }>;
}

export interface FreeMusicSearchItem {
  id: string;
  title: string;
  artist: string;
  durationSec: number;
  source: 'incompetech' | 'openverse';
  licenseLabel: string;
  audioUrl: string;
  tags: string;
}

export class ApiRequestError extends Error {
  status: number;
  payload: Record<string, unknown>;
  constructor(status: number, message: string, payload: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiRequestError(res.status, String(data.error ?? data.message ?? `请求失败 (${res.status})`), data);
  }
  return data as T;
}

export const api = {
  getHealth: () => req<{ ok: boolean; bootId?: string }>('/api/health'),
  getAuthStatus: () => req<AuthStatus>('/api/auth/status'),
  loginLan: (passcode: string) => req<{ ok: boolean }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ passcode }) }),
  selfUpdate: () =>
    req<{ ok: boolean; updated: boolean; restarting: boolean; commit?: string; message: string }>('/api/system/self-update', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getSettings: () => req<SettingsBundle>('/api/settings'),
  updateSettings: (patch: Record<string, unknown>) =>
    req<{ ok: boolean; settings: SafeSettingsView }>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  testConnection: (payload: { target: 'director' | 'multimodal'; apiKey?: string; baseUrl?: string; model?: string; provider?: string }) =>
    req<{ ok: boolean; message: string; settings: SafeSettingsView }>('/api/settings/test-connection', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  clearPreferences: () => req<{ ok: boolean }>('/api/settings/preferences/clear', { method: 'POST' }),

  listAlbums: () => req<{ albums: AlbumSummary[] }>('/api/albums'),
  createAlbum: (title: string) => req<{ ok: boolean; album: AlbumSummary }>('/api/albums', { method: 'POST', body: JSON.stringify({ title }) }),
  deleteSampleAlbums: () => req<{ ok: boolean; removed: number }>('/api/albums/samples', { method: 'DELETE' }),
  getAlbumDetail: (albumId: string) => req<AlbumDetail>(`/api/albums/${albumId}`),
  deleteAlbum: (albumId: string) => req<{ ok: boolean }>(`/api/albums/${albumId}`, { method: 'DELETE' }),

  addSourceRoot: (albumId: string, payload: { label: string; rootPath: string; deviceHint: 'dji' | 'phone' | 'mixed' }) =>
    req<{ ok: boolean; sourceRoot: SourceRootRecord; scan: { addedCount: number; skippedDuplicates: number; failedFiles: Array<{ filename: string; reason: string }> } }>(
      `/api/albums/${albumId}/source-roots`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  rescanSourceRoot: (albumId: string, rootId: string) =>
    req<{ ok: boolean; scan: { addedCount: number; skippedDuplicates: number } }>(
      `/api/albums/${albumId}/source-roots/${rootId}/rescan`,
      { method: 'POST' },
    ),
  updateClockOffset: (rootId: string, clockOffsetSec: number) =>
    req<{ ok: boolean; sourceRoot: SourceRootRecord }>(`/api/source-roots/${rootId}/clock-offset`, {
      method: 'PUT',
      body: JSON.stringify({ clockOffsetSec }),
    }),
  rebindSourceRoot: (rootId: string, newRootPath: string) =>
    req<{ ok: boolean; reboundCount: number }>(`/api/source-roots/${rootId}/rebind`, {
      method: 'POST',
      body: JSON.stringify({ newRootPath }),
    }),
  rescueAsset: (assetId: string) => req<{ ok: boolean; asset: MediaAssetRecord }>(`/api/assets/${assetId}/rescue`, { method: 'POST' }),

  startIndexing: (albumId: string, opts?: { confirmCost?: boolean; retryFailedOnly?: boolean; reanalyzeVisuals?: boolean }) =>
    req<{ ok: boolean; status: string; jobId?: string }>(`/api/albums/${albumId}/index`, {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),
  getJob: (jobId: string) => req<{ job: JobRecord }>(`/api/jobs/${jobId}`),
  cancelJob: (jobId: string) => req<{ ok: boolean }>(`/api/jobs/${jobId}/cancel`, { method: 'POST' }),

  directorChat: (
    albumId: string,
    payload: { messages: Array<{ role: 'user' | 'assistant'; text: string }>; hasExistingDraft: boolean },
  ) =>
    req<{ ok: boolean; action: 'ask' | 'execute'; reply: string; quickReplies: string[]; proposedBrief?: string }>(
      `/api/albums/${albumId}/director/chat`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  generateClipTts: (draftId: string, clipId: string, payload: { text?: string; voice?: string }) =>
    req<{ ok: boolean; voiceoverRelPath: string; durationMs: number; version: DraftDetail['version'] }>(
      `/api/drafts/${draftId}/clips/${clipId}/tts`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  generateAllTts: (draftId: string, payload: { voice?: string }) =>
    req<{ ok: boolean; count: number; skippedUserRecordCount?: number; version: DraftDetail['version'] }>(
      `/api/drafts/${draftId}/tts-all`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  uploadClipVoiceover: async (
    draftId: string,
    clipId: string,
    file: Blob,
    filename = 'voiceover.webm',
  ): Promise<{ ok: boolean; voiceoverRelPath: string; durationMs: number; version: DraftDetail['version'] }> => {
    const form = new FormData();
    form.append('file', file, filename);
    const res = await fetch(`/api/drafts/${draftId}/clips/${clipId}/voiceover`, {
      method: 'POST',
      credentials: 'include',
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiRequestError(res.status, String(data.error ?? data.message ?? `保存录音失败 (${res.status})`), data);
    }
    return data as { ok: boolean; voiceoverRelPath: string; durationMs: number; version: DraftDetail['version'] };
  },
  generateDraft: (
    albumId: string,
    payload: { title?: string; instruction: string; tier: 'short' | 'long'; aspectRatio: AspectRatio; musicMode: MusicMode; cleanPace: CleanPace },
  ) => req<{ ok: boolean; draft: ScriptDraftSummary; version: DraftDetail['version'] }>(`/api/albums/${albumId}/drafts/generate`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  getDraft: (draftId: string) => req<DraftDetail>(`/api/drafts/${draftId}`),
  reviseDraft: (draftId: string, payload: { instruction?: string; forceApply?: boolean; candidate?: ScriptContent }) =>
    req<{
      ok: boolean;
      status: 'applied' | 'requires_confirmation';
      diff?: DiffSummary;
      candidate?: ScriptContent;
      version?: DraftDetail['version'];
    }>(`/api/drafts/${draftId}/revise`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  saveManualEdit: (draftId: string, content: ScriptContent, summary?: string) =>
    req<{ ok: boolean; version: DraftDetail['version']; activeEditSec: number }>(`/api/drafts/${draftId}/manual-edit`, {
      method: 'PUT',
      body: JSON.stringify({ content, summary }),
    }),
  rollbackDraft: (draftId: string, targetVersionNo?: number) =>
    req<{ ok: boolean; version: DraftDetail['version'] }>(`/api/drafts/${draftId}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ targetVersionNo }),
    }),

  startExport: (draftId: string) =>
    req<{ ok: boolean; jobId: string }>(`/api/drafts/${draftId}/export`, { method: 'POST', body: JSON.stringify({}) }),
  exportJianying: (draftId: string) =>
    req<{ ok: boolean; draftFolder: string; draftJsonPath: string }>(`/api/drafts/${draftId}/export-jianying`, { method: 'POST' }),

  searchFreeMusic: (q: string) =>
    req<{ ok: boolean; query: string; translatedQuery: string; items: FreeMusicSearchItem[] }>(
      `/api/music/search?q=${encodeURIComponent(q)}`,
    ),
  downloadFreeMusic: (payload: { audioUrl: string; title: string }) =>
    req<{ ok: boolean; track: MusicTrack; musicTracks: MusicTrack[] }>('/api/music/download', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  uploadMusicFile: async (file: File): Promise<{ ok: boolean; track: MusicTrack; musicTracks: MusicTrack[] }> => {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch('/api/music/upload', {
      method: 'POST',
      credentials: 'include',
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiRequestError(res.status, String(data.error ?? data.message ?? `上传失败 (${res.status})`), data);
    }
    return data as { ok: boolean; track: MusicTrack; musicTracks: MusicTrack[] };
  },
};

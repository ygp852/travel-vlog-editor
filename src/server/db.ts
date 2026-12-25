import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type {
  AlbumSummary,
  EvalMetricRecord,
  JobRecord,
  MediaAssetRecord,
  ScriptContent,
  ScriptDraftSummary,
  SourceRootRecord,
} from '../shared/schema.js';

export interface TranscriptSegmentRow {
  id: string;
  assetId: string;
  startMs: number;
  endMs: number;
  text: string;
  wordsJson: string;
  isSilence: boolean;
}

export interface VisualSegmentRow {
  id: string;
  assetId: string;
  startMs: number;
  endMs: number;
  description: string;
  sceneType: string;
  subject: string;
  aestheticTier: 'high' | 'mid' | 'low';
  hasFace: boolean;
  faceCenterX: number;
  faceCenterY: number;
  keyframeRelPath: string | null;
}

export interface ScriptVersionRow {
  id: string;
  draftId: string;
  versionNo: number;
  instruction: string;
  diffJson: string | null;
  content: ScriptContent;
  createdAt: string;
}

export interface UserPreferences {
  preferredAspectRatio: '9:16' | '16:9';
  preferredMusicMode: 'builtin' | 'clean';
  frequentDeletedScenes: Record<string, number>;
  updatedAt: string;
}

export interface CostLogRow {
  id: string;
  albumId: string | null;
  operation: string;
  provider: string;
  estimatedCostCny: number;
  note: string;
  createdAt: string;
}

export class StudioDatabase {
  private db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
    this.recoverInterruptedJobs();
  }

  close(): void {
    this.db.close();
  }

  isWalEnabled(): boolean {
    const row = this.db.pragma('journal_mode', { simple: true }) as string;
    return String(row).toLowerCase() === 'wal';
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS albums (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'empty',
        is_sample INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS source_roots (
        id TEXT PRIMARY KEY,
        album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        root_path TEXT NOT NULL,
        device_hint TEXT NOT NULL DEFAULT 'mixed',
        clock_offset_sec INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_assets (
        id TEXT PRIMARY KEY,
        album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
        source_root_id TEXT NOT NULL REFERENCES source_roots(id) ON DELETE CASCADE,
        rel_path TEXT NOT NULL,
        filename TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        content_fingerprint TEXT NOT NULL,
        fps REAL NOT NULL DEFAULT 30,
        width INTEGER NOT NULL DEFAULT 1920,
        height INTEGER NOT NULL DEFAULT 1080,
        captured_at TEXT NOT NULL,
        proxy_rel_path TEXT,
        audio_rel_path TEXT,
        lrf_status TEXT NOT NULL DEFAULT 'none',
        quality_flag TEXT NOT NULL DEFAULT 'ok',
        rescued_by_user INTEGER NOT NULL DEFAULT 0,
        index_status TEXT NOT NULL DEFAULT 'pending',
        error_msg TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(album_id, content_fingerprint)
      );

      CREATE TABLE IF NOT EXISTS transcript_segments (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        text TEXT NOT NULL,
        words_json TEXT NOT NULL DEFAULT '[]',
        is_silence INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS visual_segments (
        id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        description TEXT NOT NULL,
        scene_type TEXT NOT NULL,
        subject TEXT NOT NULL,
        aesthetic_tier TEXT NOT NULL DEFAULT 'mid',
        has_face INTEGER NOT NULL DEFAULT 0,
        face_center_x REAL NOT NULL DEFAULT 0.5,
        face_center_y REAL NOT NULL DEFAULT 0.45,
        keyframe_rel_path TEXT
      );

      CREATE TABLE IF NOT EXISTS script_drafts (
        id TEXT PRIMARY KEY,
        album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'long',
        current_version INTEGER NOT NULL DEFAULT 1,
        active_edit_sec INTEGER NOT NULL DEFAULT 0,
        last_activity_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS script_versions (
        id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL REFERENCES script_drafts(id) ON DELETE CASCADE,
        version_no INTEGER NOT NULL,
        instruction TEXT NOT NULL DEFAULT '',
        diff_json TEXT,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
        draft_id TEXT,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        completed_items INTEGER NOT NULL DEFAULT 0,
        total_items INTEGER NOT NULL DEFAULT 0,
        estimated_cost_cny REAL NOT NULL DEFAULT 0,
        error_msg TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eval_metrics (
        id TEXT PRIMARY KEY,
        album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
        draft_id TEXT NOT NULL,
        draft_tier TEXT NOT NULL,
        direct_retain_rate REAL NOT NULL,
        alt_hit_rate REAL NOT NULL,
        active_edit_sec INTEGER NOT NULL,
        export_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cost_logs (
        id TEXT PRIMARY KEY,
        album_id TEXT,
        operation TEXT NOT NULL,
        provider TEXT NOT NULL,
        estimated_cost_cny REAL NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }

  private recoverInterruptedJobs(): void {
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE jobs SET status = 'paused', stage = '服务重启，已中断（可续跑）', updated_at = ? WHERE type = 'index' AND status = 'running'`).run(now);
    this.db.prepare(`UPDATE jobs SET status = 'cancelled', stage = '服务重启，已清理中止', updated_at = ? WHERE type = 'export' AND status = 'running'`).run(now);
  }

  // ---- Albums ----
  listAlbums(): AlbumSummary[] {
    const rows = this.db.prepare(`SELECT * FROM albums ORDER BY created_at DESC`).all() as Array<{
      id: string;
      title: string;
      status: AlbumSummary['status'];
      is_sample: number;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((a) => {
      const stats = this.db.prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN index_status = 'done' THEN 1 ELSE 0 END) as done_cnt,
          SUM(CASE WHEN index_status = 'failed' THEN 1 ELSE 0 END) as fail_cnt,
          SUM(CASE WHEN quality_flag != 'ok' AND rescued_by_user = 0 THEN 1 ELSE 0 END) as rej_cnt,
          COALESCE(SUM(duration_ms), 0) as total_dur
        FROM media_assets WHERE album_id = ?
      `).get(a.id) as { total: number; done_cnt: number | null; fail_cnt: number | null; rej_cnt: number | null; total_dur: number };

      const draftRow = this.db.prepare(`SELECT COUNT(*) as cnt FROM script_drafts WHERE album_id = ?`).get(a.id) as { cnt: number };
      const exportRow = this.db.prepare(`SELECT COUNT(*) as cnt FROM eval_metrics WHERE album_id = ?`).get(a.id) as { cnt: number };
      const latestEval = this.db.prepare(`
        SELECT direct_retain_rate, active_edit_sec FROM eval_metrics WHERE album_id = ? ORDER BY created_at DESC LIMIT 1
      `).get(a.id) as { direct_retain_rate: number; active_edit_sec: number } | undefined;

      return {
        id: a.id,
        title: a.title,
        status: a.status,
        assetCount: stats.total,
        indexedCount: stats.done_cnt ?? 0,
        failedCount: stats.fail_cnt ?? 0,
        rejectedCount: stats.rej_cnt ?? 0,
        totalDurationMs: stats.total_dur,
        draftCount: draftRow.cnt,
        exportCount: exportRow.cnt,
        latestRetainRate: latestEval ? latestEval.direct_retain_rate : null,
        latestActiveEditSec: latestEval ? latestEval.active_edit_sec : null,
        isSample: a.is_sample === 1,
        createdAt: a.created_at,
        updatedAt: a.updated_at,
      };
    });
  }

  getAlbum(albumId: string): AlbumSummary | null {
    return this.listAlbums().find((a) => a.id === albumId) ?? null;
  }

  createAlbum(title: string, isSample = false): AlbumSummary {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO albums (id, title, status, is_sample, created_at, updated_at) VALUES (?, ?, 'empty', ?, ?, ?)`)
      .run(id, title.trim(), isSample ? 1 : 0, now, now);
    return this.getAlbum(id)!;
  }

  updateAlbumStatus(albumId: string, status: AlbumSummary['status']): void {
    this.db.prepare(`UPDATE albums SET status = ?, updated_at = ? WHERE id = ?`).run(status, new Date().toISOString(), albumId);
  }

  renameAlbum(albumId: string, title: string): void {
    this.db.prepare(`UPDATE albums SET title = ?, updated_at = ? WHERE id = ?`).run(title.trim(), new Date().toISOString(), albumId);
  }

  deleteAlbum(albumId: string): void {
    this.db.prepare(`DELETE FROM albums WHERE id = ?`).run(albumId);
  }

  deleteSampleAlbums(): number {
    const res = this.db.prepare(`DELETE FROM albums WHERE is_sample = 1`).run();
    return res.changes;
  }

  // ---- Source Roots ----
  listSourceRoots(albumId: string): SourceRootRecord[] {
    const rows = this.db.prepare(`SELECT * FROM source_roots WHERE album_id = ? ORDER BY created_at ASC`).all(albumId) as Array<{
      id: string;
      album_id: string;
      label: string;
      root_path: string;
      device_hint: 'dji' | 'phone' | 'mixed';
      clock_offset_sec: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      albumId: r.album_id,
      label: r.label,
      rootPath: r.root_path,
      deviceHint: r.device_hint,
      clockOffsetSec: r.clock_offset_sec,
      existsOnDisk: fs.existsSync(r.root_path),
    }));
  }

  getSourceRoot(rootId: string): SourceRootRecord | null {
    const r = this.db.prepare(`SELECT * FROM source_roots WHERE id = ?`).get(rootId) as {
      id: string;
      album_id: string;
      label: string;
      root_path: string;
      device_hint: 'dji' | 'phone' | 'mixed';
      clock_offset_sec: number;
    } | undefined;
    if (!r) return null;
    return {
      id: r.id,
      albumId: r.album_id,
      label: r.label,
      rootPath: r.root_path,
      deviceHint: r.device_hint,
      clockOffsetSec: r.clock_offset_sec,
      existsOnDisk: fs.existsSync(r.root_path),
    };
  }

  addSourceRoot(albumId: string, label: string, rootPath: string, deviceHint: 'dji' | 'phone' | 'mixed' = 'mixed'): SourceRootRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO source_roots (id, album_id, label, root_path, device_hint, clock_offset_sec, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`)
      .run(id, albumId, label.trim() || '素材目录', rootPath, deviceHint, now);
    return this.getSourceRoot(id)!;
  }

  updateSourceRootPath(rootId: string, newRootPath: string): void {
    this.db.prepare(`UPDATE source_roots SET root_path = ? WHERE id = ?`).run(newRootPath, rootId);
  }

  updateSourceRootClockOffset(rootId: string, clockOffsetSec: number): void {
    this.db.prepare(`UPDATE source_roots SET clock_offset_sec = ? WHERE id = ?`).run(Math.trunc(clockOffsetSec), rootId);
  }

  // ---- Media Assets ----
  upsertMediaAsset(input: {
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
    lrfStatus?: MediaAssetRecord['lrfStatus'];
    proxyRelPath?: string | null;
    audioRelPath?: string | null;
    qualityFlag?: MediaAssetRecord['qualityFlag'];
    indexStatus?: MediaAssetRecord['indexStatus'];
    errorMsg?: string | null;
  }): { asset: MediaAssetRecord; inserted: boolean } {
    const existing = this.db.prepare(`SELECT id FROM media_assets WHERE album_id = ? AND content_fingerprint = ?`)
      .get(input.albumId, input.contentFingerprint) as { id: string } | undefined;
    if (existing) {
      return { asset: this.getMediaAsset(existing.id)!, inserted: false };
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO media_assets (
        id, album_id, source_root_id, rel_path, filename, file_size, duration_ms, content_fingerprint,
        fps, width, height, captured_at, proxy_rel_path, audio_rel_path, lrf_status, quality_flag,
        rescued_by_user, index_status, error_msg, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(
      id,
      input.albumId,
      input.sourceRootId,
      input.relPath,
      input.filename,
      input.fileSize,
      input.durationMs,
      input.contentFingerprint,
      input.fps,
      input.width,
      input.height,
      input.capturedAt,
      input.proxyRelPath ?? null,
      input.audioRelPath ?? null,
      input.lrfStatus ?? 'none',
      input.qualityFlag ?? 'ok',
      input.indexStatus ?? 'pending',
      input.errorMsg ?? null,
      now,
    );
    return { asset: this.getMediaAsset(id)!, inserted: true };
  }

  getMediaAsset(assetId: string): MediaAssetRecord | null {
    const row = this.db.prepare(`
      SELECT m.*, sr.device_hint, sr.clock_offset_sec
      FROM media_assets m
      JOIN source_roots sr ON sr.id = m.source_root_id
      WHERE m.id = ?
    `).get(assetId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.hydrateAsset(row);
  }

  listMediaAssets(albumId: string): MediaAssetRecord[] {
    const rows = this.db.prepare(`
      SELECT m.*, sr.device_hint, sr.clock_offset_sec
      FROM media_assets m
      JOIN source_roots sr ON sr.id = m.source_root_id
      WHERE m.album_id = ?
    `).all(albumId) as Array<Record<string, unknown>>;

    const hydrated = rows.map((r) => this.hydrateAsset(r));
    // Sort by adjusted capturedAt (capturedAt + clockOffsetSec)
    hydrated.sort((a, b) => {
      const ta = new Date(a.capturedAt).getTime();
      const tb = new Date(b.capturedAt).getTime();
      return ta - tb;
    });
    return hydrated;
  }

  private hydrateAsset(r: Record<string, unknown>): MediaAssetRecord {
    const assetId = String(r.id);
    const offsetSec = Number(r.clock_offset_sec ?? 0);
    const baseTime = new Date(String(r.captured_at)).getTime();
    const adjustedIso = Number.isFinite(baseTime) ? new Date(baseTime + offsetSec * 1000).toISOString() : String(r.captured_at);

    const tRows = this.db.prepare(`SELECT text FROM transcript_segments WHERE asset_id = ? AND is_silence = 0 ORDER BY start_ms ASC`)
      .all(assetId) as Array<{ text: string }>;
    const vRow = this.db.prepare(`SELECT description, scene_type, face_center_x, face_center_y, keyframe_rel_path FROM visual_segments WHERE asset_id = ? ORDER BY start_ms ASC LIMIT 1`)
      .get(assetId) as { description: string; scene_type: string; face_center_x: number; face_center_y: number; keyframe_rel_path: string | null } | undefined;

    return {
      id: assetId,
      albumId: String(r.album_id),
      sourceRootId: String(r.source_root_id),
      relPath: String(r.rel_path),
      filename: String(r.filename),
      fileSize: Number(r.file_size),
      durationMs: Number(r.duration_ms),
      contentFingerprint: String(r.content_fingerprint),
      fps: Number(r.fps),
      width: Number(r.width),
      height: Number(r.height),
      capturedAt: adjustedIso,
      proxyRelPath: r.proxy_rel_path ? String(r.proxy_rel_path) : null,
      audioRelPath: r.audio_rel_path ? String(r.audio_rel_path) : null,
      lrfStatus: String(r.lrf_status) as MediaAssetRecord['lrfStatus'],
      qualityFlag: String(r.quality_flag) as MediaAssetRecord['qualityFlag'],
      rescuedByUser: Number(r.rescued_by_user) === 1,
      indexStatus: String(r.index_status) as MediaAssetRecord['indexStatus'],
      errorMsg: r.error_msg ? String(r.error_msg) : null,
      deviceHint: String(r.device_hint ?? 'mixed') as 'dji' | 'phone' | 'mixed',
      transcriptText: tRows.map((x) => x.text).join(' ').trim(),
      visualSummary: vRow?.description ?? '',
      sceneType: vRow?.scene_type ?? '',
      faceCenterX: vRow?.face_center_x ?? 0.5,
      faceCenterY: vRow?.face_center_y ?? 0.45,
      keyframeRelPath: vRow?.keyframe_rel_path ?? null,
    };
  }

  updateMediaAsset(assetId: string, patch: Partial<{
    proxyRelPath: string | null;
    audioRelPath: string | null;
    lrfStatus: MediaAssetRecord['lrfStatus'];
    qualityFlag: MediaAssetRecord['qualityFlag'];
    rescuedByUser: boolean;
    indexStatus: MediaAssetRecord['indexStatus'];
    errorMsg: string | null;
  }>): void {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (patch.proxyRelPath !== undefined) { sets.push('proxy_rel_path = ?'); vals.push(patch.proxyRelPath); }
    if (patch.audioRelPath !== undefined) { sets.push('audio_rel_path = ?'); vals.push(patch.audioRelPath); }
    if (patch.lrfStatus !== undefined) { sets.push('lrf_status = ?'); vals.push(patch.lrfStatus); }
    if (patch.qualityFlag !== undefined) { sets.push('quality_flag = ?'); vals.push(patch.qualityFlag); }
    if (patch.rescuedByUser !== undefined) { sets.push('rescued_by_user = ?'); vals.push(patch.rescuedByUser ? 1 : 0); }
    if (patch.indexStatus !== undefined) { sets.push('index_status = ?'); vals.push(patch.indexStatus); }
    if (patch.errorMsg !== undefined) { sets.push('error_msg = ?'); vals.push(patch.errorMsg); }
    if (sets.length === 0) return;
    vals.push(assetId);
    this.db.prepare(`UPDATE media_assets SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  replaceTranscriptSegments(assetId: string, segments: Omit<TranscriptSegmentRow, 'id' | 'assetId'>[]): void {
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM transcript_segments WHERE asset_id = ?`).run(assetId);
      const ins = this.db.prepare(`
        INSERT INTO transcript_segments (id, asset_id, start_ms, end_ms, text, words_json, is_silence)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of segments) {
        ins.run(crypto.randomUUID(), assetId, s.startMs, s.endMs, s.text, s.wordsJson, s.isSilence ? 1 : 0);
      }
    });
    tx();
  }

  listTranscriptSegments(assetId: string): TranscriptSegmentRow[] {
    const rows = this.db.prepare(`SELECT * FROM transcript_segments WHERE asset_id = ? ORDER BY start_ms ASC`).all(assetId) as Array<{
      id: string;
      asset_id: string;
      start_ms: number;
      end_ms: number;
      text: string;
      words_json: string;
      is_silence: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      assetId: r.asset_id,
      startMs: r.start_ms,
      endMs: r.end_ms,
      text: r.text,
      wordsJson: r.words_json,
      isSilence: r.is_silence === 1,
    }));
  }

  replaceVisualSegments(assetId: string, segments: Omit<VisualSegmentRow, 'id' | 'assetId'>[]): void {
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM visual_segments WHERE asset_id = ?`).run(assetId);
      const ins = this.db.prepare(`
        INSERT INTO visual_segments (id, asset_id, start_ms, end_ms, description, scene_type, subject, aesthetic_tier, has_face, face_center_x, face_center_y, keyframe_rel_path)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of segments) {
        ins.run(
          crypto.randomUUID(),
          assetId,
          s.startMs,
          s.endMs,
          s.description,
          s.sceneType,
          s.subject,
          s.aestheticTier,
          s.hasFace ? 1 : 0,
          s.faceCenterX,
          s.faceCenterY,
          s.keyframeRelPath,
        );
      }
    });
    tx();
  }

  listVisualSegments(assetId: string): VisualSegmentRow[] {
    const rows = this.db.prepare(`SELECT * FROM visual_segments WHERE asset_id = ? ORDER BY start_ms ASC`).all(assetId) as Array<{
      id: string;
      asset_id: string;
      start_ms: number;
      end_ms: number;
      description: string;
      scene_type: string;
      subject: string;
      aesthetic_tier: 'high' | 'mid' | 'low';
      has_face: number;
      face_center_x: number;
      face_center_y: number;
      keyframe_rel_path: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      assetId: r.asset_id,
      startMs: r.start_ms,
      endMs: r.end_ms,
      description: r.description,
      sceneType: r.scene_type,
      subject: r.subject,
      aestheticTier: r.aesthetic_tier,
      hasFace: r.has_face === 1,
      faceCenterX: r.face_center_x,
      faceCenterY: r.face_center_y,
      keyframeRelPath: r.keyframe_rel_path,
    }));
  }

  // ---- Script Drafts & Versions (keep latest 10 versions) ----
  listDrafts(albumId: string): ScriptDraftSummary[] {
    const rows = this.db.prepare(`SELECT * FROM script_drafts WHERE album_id = ? ORDER BY updated_at DESC`).all(albumId) as Array<{
      id: string;
      album_id: string;
      title: string;
      tier: 'short' | 'long';
      current_version: number;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      albumId: r.album_id,
      title: r.title,
      tier: r.tier,
      currentVersion: r.current_version,
      updatedAt: r.updated_at,
    }));
  }

  getDraftMeta(draftId: string): (ScriptDraftSummary & { activeEditSec: number; lastActivityAt: string | null }) | null {
    const r = this.db.prepare(`SELECT * FROM script_drafts WHERE id = ?`).get(draftId) as {
      id: string;
      album_id: string;
      title: string;
      tier: 'short' | 'long';
      current_version: number;
      active_edit_sec: number;
      last_activity_at: string | null;
      updated_at: string;
    } | undefined;
    if (!r) return null;
    return {
      id: r.id,
      albumId: r.album_id,
      title: r.title,
      tier: r.tier,
      currentVersion: r.current_version,
      activeEditSec: r.active_edit_sec,
      lastActivityAt: r.last_activity_at,
      updatedAt: r.updated_at,
    };
  }

  createDraftWithInitialVersion(albumId: string, title: string, tier: 'short' | 'long', instruction: string, content: ScriptContent): {
    draft: ScriptDraftSummary;
    version: ScriptVersionRow;
  } {
    const draftId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO script_drafts (id, album_id, title, tier, current_version, active_edit_sec, last_activity_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)
      `).run(draftId, albumId, title, tier, now, now, now);
      this.db.prepare(`
        INSERT INTO script_versions (id, draft_id, version_no, instruction, diff_json, content_json, created_at)
        VALUES (?, ?, 1, ?, NULL, ?, ?)
      `).run(versionId, draftId, instruction, JSON.stringify(content), now);
    });
    tx();
    return {
      draft: this.getDraftMeta(draftId)!,
      version: this.getLatestVersion(draftId)!,
    };
  }

  appendScriptVersion(draftId: string, instruction: string, content: ScriptContent, diffJson: string | null = null): ScriptVersionRow {
    const now = new Date().toISOString();
    let newVersionNo = 1;
    const tx = this.db.transaction(() => {
      const row = this.db.prepare(`SELECT MAX(version_no) as max_v FROM script_versions WHERE draft_id = ?`).get(draftId) as { max_v: number | null };
      newVersionNo = (row.max_v ?? 0) + 1;
      this.db.prepare(`
        INSERT INTO script_versions (id, draft_id, version_no, instruction, diff_json, content_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(crypto.randomUUID(), draftId, newVersionNo, instruction, diffJson, JSON.stringify(content), now);
      this.db.prepare(`UPDATE script_drafts SET current_version = ?, updated_at = ? WHERE id = ?`).run(newVersionNo, now, draftId);
      // Keep latest 10 versions (plus always keep v1 for retention rate baseline!)
      this.db.prepare(`
        DELETE FROM script_versions
        WHERE draft_id = ? AND version_no != 1 AND version_no NOT IN (
          SELECT version_no FROM script_versions WHERE draft_id = ? ORDER BY version_no DESC LIMIT 10
        )
      `).run(draftId, draftId);
    });
    tx();
    return this.getVersionByNo(draftId, newVersionNo)!;
  }

  getVersionByNo(draftId: string, versionNo: number): ScriptVersionRow | null {
    const r = this.db.prepare(`SELECT * FROM script_versions WHERE draft_id = ? AND version_no = ?`).get(draftId, versionNo) as {
      id: string;
      draft_id: string;
      version_no: number;
      instruction: string;
      diff_json: string | null;
      content_json: string;
      created_at: string;
    } | undefined;
    if (!r) return null;
    return {
      id: r.id,
      draftId: r.draft_id,
      versionNo: r.version_no,
      instruction: r.instruction,
      diffJson: r.diff_json,
      content: JSON.parse(r.content_json) as ScriptContent,
      createdAt: r.created_at,
    };
  }

  getLatestVersion(draftId: string): ScriptVersionRow | null {
    const meta = this.getDraftMeta(draftId);
    if (!meta) return null;
    return this.getVersionByNo(draftId, meta.currentVersion);
  }

  listVersions(draftId: string): ScriptVersionRow[] {
    const rows = this.db.prepare(`SELECT * FROM script_versions WHERE draft_id = ? ORDER BY version_no DESC`).all(draftId) as Array<{
      id: string;
      draft_id: string;
      version_no: number;
      instruction: string;
      diff_json: string | null;
      content_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      draftId: r.draft_id,
      versionNo: r.version_no,
      instruction: r.instruction,
      diffJson: r.diff_json,
      content: JSON.parse(r.content_json) as ScriptContent,
      createdAt: r.created_at,
    }));
  }

  rollbackDraftToVersion(draftId: string, targetVersionNo: number): ScriptVersionRow | null {
    const target = this.getVersionByNo(draftId, targetVersionNo);
    if (!target) return null;
    this.db.prepare(`UPDATE script_drafts SET current_version = ?, updated_at = ? WHERE id = ?`)
      .run(targetVersionNo, new Date().toISOString(), draftId);
    return target;
  }

  /**
   * Active edit timer (RULE-10 / R05-03):
   * Increments active_edit_sec by delta between consecutive interactions, pausing if idle > 120s.
   */
  recordActiveInteraction(draftId: string, nowMs: number = Date.now()): number {
    const meta = this.getDraftMeta(draftId);
    if (!meta) return 0;
    let added = 0;
    if (meta.lastActivityAt) {
      const prevMs = new Date(meta.lastActivityAt).getTime();
      const deltaSec = Math.floor((nowMs - prevMs) / 1000);
      if (deltaSec > 0 && deltaSec <= 120) {
        added = deltaSec;
      }
    }
    const nextTotal = meta.activeEditSec + added;
    this.db.prepare(`UPDATE script_drafts SET active_edit_sec = ?, last_activity_at = ? WHERE id = ?`)
      .run(nextTotal, new Date(nowMs).toISOString(), draftId);
    return nextTotal;
  }

  // ---- Jobs (with concurrency mutex) ----
  getRunningJob(albumId: string, type: 'index' | 'export', draftId?: string): JobRecord | null {
    const row = type === 'export' && draftId
      ? this.db.prepare(`SELECT * FROM jobs WHERE album_id = ? AND draft_id = ? AND type = 'export' AND status = 'running' LIMIT 1`).get(albumId, draftId)
      : this.db.prepare(`SELECT * FROM jobs WHERE album_id = ? AND type = ? AND status = 'running' LIMIT 1`).get(albumId, type);
    return row ? this.mapJob(row as Record<string, unknown>) : null;
  }

  tryStartJob(input: {
    albumId: string;
    draftId?: string | null;
    type: 'index' | 'export';
    totalItems: number;
    estimatedCostCny?: number;
    stage?: string;
  }): { started: true; job: JobRecord } | { started: false; existing: JobRecord } {
    let result: { started: true; job: JobRecord } | { started: false; existing: JobRecord };
    const tx = this.db.transaction(() => {
      const existing = this.getRunningJob(input.albumId, input.type, input.draftId ?? undefined);
      if (existing) {
        result = { started: false, existing };
        return;
      }
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO jobs (id, album_id, draft_id, type, status, stage, progress, completed_items, total_items, estimated_cost_cny, error_msg, result_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'running', ?, 0, 0, ?, ?, NULL, NULL, ?, ?)
      `).run(id, input.albumId, input.draftId ?? null, input.type, input.stage ?? '初始化中', input.totalItems, input.estimatedCostCny ?? 0, now, now);
      result = { started: true, job: this.getJob(id)! };
    });
    tx();
    return result!;
  }

  getJob(jobId: string): JobRecord | null {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(jobId) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  getLatestJob(albumId: string, type: 'index' | 'export'): JobRecord | null {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE album_id = ? AND type = ? ORDER BY created_at DESC LIMIT 1`)
      .get(albumId, type) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  updateJob(jobId: string, patch: Partial<{
    status: JobRecord['status'];
    stage: string;
    progress: number;
    completedItems: number;
    totalItems: number;
    estimatedCostCny: number;
    errorMsg: string | null;
    resultJson: string | null;
  }>): void {
    const sets: string[] = ['updated_at = ?'];
    const vals: unknown[] = [new Date().toISOString()];
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status); }
    if (patch.stage !== undefined) { sets.push('stage = ?'); vals.push(patch.stage); }
    if (patch.progress !== undefined) { sets.push('progress = ?'); vals.push(patch.progress); }
    if (patch.completedItems !== undefined) { sets.push('completed_items = ?'); vals.push(patch.completedItems); }
    if (patch.totalItems !== undefined) { sets.push('total_items = ?'); vals.push(patch.totalItems); }
    if (patch.estimatedCostCny !== undefined) { sets.push('estimated_cost_cny = ?'); vals.push(patch.estimatedCostCny); }
    if (patch.errorMsg !== undefined) { sets.push('error_msg = ?'); vals.push(patch.errorMsg); }
    if (patch.resultJson !== undefined) { sets.push('result_json = ?'); vals.push(patch.resultJson); }
    vals.push(jobId);
    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  private mapJob(r: Record<string, unknown>): JobRecord {
    return {
      id: String(r.id),
      albumId: String(r.album_id),
      draftId: r.draft_id ? String(r.draft_id) : null,
      type: String(r.type) as 'index' | 'export',
      status: String(r.status) as JobRecord['status'],
      stage: String(r.stage),
      progress: Number(r.progress),
      completedItems: Number(r.completed_items),
      totalItems: Number(r.total_items),
      estimatedCostCny: Number(r.estimated_cost_cny),
      errorMsg: r.error_msg ? String(r.error_msg) : null,
      resultJson: r.result_json ? String(r.result_json) : null,
      updatedAt: String(r.updated_at),
    };
  }

  // ---- Eval Metrics & Preferences & Cost Logs ----
  insertEvalMetric(input: Omit<EvalMetricRecord, 'id' | 'createdAt'>): EvalMetricRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO eval_metrics (id, album_id, draft_id, draft_tier, direct_retain_rate, alt_hit_rate, active_edit_sec, export_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.albumId, input.draftId, input.draftTier, input.directRetainRate, input.altHitRate, input.activeEditSec, input.exportPath, now);
    return { id, ...input, createdAt: now };
  }

  listEvalMetrics(albumId?: string): EvalMetricRecord[] {
    const rows = albumId
      ? this.db.prepare(`SELECT * FROM eval_metrics WHERE album_id = ? ORDER BY created_at DESC`).all(albumId)
      : this.db.prepare(`SELECT * FROM eval_metrics ORDER BY created_at DESC LIMIT 50`).all();
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id),
      albumId: String(r.album_id),
      draftId: String(r.draft_id),
      draftTier: String(r.draft_tier) as 'short' | 'long',
      directRetainRate: Number(r.direct_retain_rate),
      altHitRate: Number(r.alt_hit_rate),
      activeEditSec: Number(r.active_edit_sec),
      exportPath: String(r.export_path),
      createdAt: String(r.created_at),
    }));
  }

  getPreferences(): UserPreferences {
    const row = this.db.prepare(`SELECT data_json FROM preferences WHERE id = 1`).get() as { data_json: string } | undefined;
    if (!row) {
      return {
        preferredAspectRatio: '9:16',
        preferredMusicMode: 'builtin',
        frequentDeletedScenes: {},
        updatedAt: new Date().toISOString(),
      };
    }
    return JSON.parse(row.data_json) as UserPreferences;
  }

  savePreferences(prefs: UserPreferences): void {
    const now = new Date().toISOString();
    const data = { ...prefs, updatedAt: now };
    this.db.prepare(`INSERT INTO preferences (id, data_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`)
      .run(JSON.stringify(data), now);
  }

  clearPreferences(): UserPreferences {
    const fresh: UserPreferences = {
      preferredAspectRatio: '9:16',
      preferredMusicMode: 'builtin',
      frequentDeletedScenes: {},
      updatedAt: new Date().toISOString(),
    };
    this.savePreferences(fresh);
    return fresh;
  }

  addCostLog(input: { albumId?: string | null; operation: string; provider: string; estimatedCostCny: number; note?: string }): void {
    this.db.prepare(`
      INSERT INTO cost_logs (id, album_id, operation, provider, estimated_cost_cny, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(crypto.randomUUID(), input.albumId ?? null, input.operation, input.provider, input.estimatedCostCny, input.note ?? '', new Date().toISOString());
  }

  listRecentCostLogs(limit = 10): CostLogRow[] {
    const rows = this.db.prepare(`SELECT * FROM cost_logs ORDER BY created_at DESC LIMIT ?`).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      albumId: r.album_id ? String(r.album_id) : null,
      operation: String(r.operation),
      provider: String(r.provider),
      estimatedCostCny: Number(r.estimated_cost_cny),
      note: String(r.note),
      createdAt: String(r.created_at),
    }));
  }
}

import React, { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, Download, Film, FolderInput, Lock, Plus, RefreshCw, Settings, Undo2 } from 'lucide-react';
import type { AlbumSummary } from '../shared/schema';
import { api, type AlbumDetail, type DraftDetail, type SettingsBundle } from './api';
import { AlbumGrid } from './components/AlbumGrid';
import { DirectorStudio } from './components/DirectorStudio';
import { ExportModal } from './components/ExportModal';
import { ImportView } from './components/ImportView';
import { SettingsDrawer } from './components/SettingsDrawer';
import { WorkflowStepper } from './components/WorkflowStepper';

type RouteView = 'albums' | 'import' | 'studio';

export const App: React.FC = () => {
  const [authRequired, setAuthRequired] = useState(false);
  const [passcode, setPasscode] = useState('');
  const [authErr, setAuthErr] = useState('');

  const [bundle, setBundle] = useState<SettingsBundle | null>(null);
  const [albums, setAlbums] = useState<AlbumSummary[]>([]);
  const [view, setView] = useState<RouteView>('albums');
  const [selectedAlbumId, setSelectedAlbumId] = useState<string | null>(null);
  const [albumDetail, setAlbumDetail] = useState<AlbumDetail | null>(null);
  const [draftDetail, setDraftDetail] = useState<DraftDetail | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [directorBusy, setDirectorBusy] = useState(false);
  const [updatingApp, setUpdatingApp] = useState(false);
  const [toast, setToast] = useState('');

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3200);
  }, []);

  const loadCore = useCallback(async () => {
    const auth = await api.getAuthStatus();
    if (auth.requireAuth && !auth.authenticated) {
      setAuthRequired(true);
      return;
    }
    setAuthRequired(false);
    const [s, a] = await Promise.all([api.getSettings(), api.listAlbums()]);
    setBundle(s);
    setAlbums(a.albums);
  }, []);

  const loadAlbum = useCallback(async (albumId: string, preferredDraftId?: string) => {
    const detail = await api.getAlbumDetail(albumId);
    setAlbumDetail(detail);
    const targetDraftId = preferredDraftId ?? detail.drafts[0]?.id;
    if (targetDraftId) {
      const dd = await api.getDraft(targetDraftId);
      setDraftDetail(dd);
    } else {
      setDraftDetail(null);
    }
  }, []);

  useEffect(() => {
    void loadCore();
  }, [loadCore]);

  const handleLanLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthErr('');
    try {
      await api.loginLan(passcode);
      setPasscode('');
      await loadCore();
    } catch (err) {
      setAuthErr(err instanceof Error ? err.message : '口令验证失败');
    }
  };

  const handleSelectAlbum = async (album: AlbumSummary) => {
    setSelectedAlbumId(album.id);
    await loadAlbum(album.id);
    setView(album.status === 'ready' || album.status === 'partial_ready' ? 'studio' : 'import');
  };

  const handleRollback = async () => {
    if (!draftDetail) return;
    try {
      await api.rollbackDraft(draftDetail.draft.id);
      if (selectedAlbumId) await loadAlbum(selectedAlbumId, draftDetail.draft.id);
      showToast('已撤销回到上一版本');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '无法继续撤销');
    }
  };

  const handleSelfUpdate = async () => {
    if (updatingApp) return;
    setUpdatingApp(true);
    showToast('正在从 GitHub 拉取并编译最新版，请稍候 5–10 秒…');
    try {
      const before = await api.getHealth().catch(() => ({ ok: true, bootId: '' }));
      const res = await api.selfUpdate();
      showToast(res.message);
      if (res.updated && res.restarting) {
        // Wait for the newly spawned server process to answer /api/health with a fresh bootId
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1000));
          try {
            const h = await api.getHealth();
            if (h.ok && (!before.bootId || h.bootId !== before.bootId)) {
              window.location.reload();
              return;
            }
          } catch {
            // Server is momentarily closing & rebinding port; keep waiting
          }
        }
        window.location.reload();
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '检查更新失败');
    } finally {
      setUpdatingApp(false);
    }
  };

  if (authRequired) {
    return (
      <div className="app-shell" style={{ alignItems: 'center', justifyContent: 'center', padding: 20 }}>
        <form onSubmit={handleLanLogin} className="modal-box" style={{ maxWidth: 380 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 17, fontWeight: 800 }}>
            <Lock size={18} color="var(--accent)" /> 局域网访问验证
          </div>
          <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>
            请输入你在电脑端设置的同 Wi-Fi 访问口令。
          </p>
          <input
            className="text-input tabular-nums"
            type="password"
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
            placeholder="输入访问口令"
            autoFocus
          />
          {authErr && <div style={{ color: 'var(--signal-record)', fontSize: 12.5 }}>{authErr}</div>}
          <button className="btn-primary" type="submit">进入导演工作台</button>
        </form>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          {view !== 'albums' ? (
            <button
              className="icon-btn"
              onClick={() => { setView('albums'); void loadCore(); }}
              aria-label="返回专辑列表"
            >
              <ChevronLeft size={16} strokeWidth={1.8} />
            </button>
          ) : (
            <span className="brand-mark">
              <Film size={16} strokeWidth={2} />
            </span>
          )}
          <span className="brand-title">
            {view === 'albums' ? '旅拍 AI 导演' : albumDetail?.album.title ?? '旅拍 AI 导演'}
          </span>
        </div>

        {view === 'studio' && albumDetail && (
          <div className="seg-tabs hide-mobile">
            {albumDetail.drafts.map((d) => (
              <button
                key={d.id}
                className={`seg-tab ${draftDetail?.draft.id === d.id ? 'active' : ''}`}
                onClick={() => void loadAlbum(albumDetail.album.id, d.id)}
              >
                {d.title}
              </button>
            ))}
            <button
              className="seg-tab"
              onClick={() => setDraftDetail(null)}
              title="在同一专辑新建另一档位草稿"
            >
              <Plus size={13} style={{ verticalAlign: 'middle' }} /> 新版本
            </button>
          </div>
        )}

        <div className="topbar-actions">
          {view === 'albums' && (
            <>
              <button className="btn-ghost hide-mobile" disabled={updatingApp} onClick={() => void handleSelfUpdate()} title="从 GitHub 拉取最新代码并自动重启">
                <RefreshCw size={15} strokeWidth={1.8} className={updatingApp ? 'spin' : ''} /> {updatingApp ? '更新中…' : '一键更新'}
              </button>
              <button className="btn-ghost" onClick={() => setSettingsOpen(true)}>
                <Settings size={15} strokeWidth={1.8} /> 连接与目录设置
              </button>
              <button
                className="btn-primary"
                onClick={async () => {
                  const res = await api.createAlbum(`新旅拍专辑 · ${new Date().toLocaleDateString('zh-CN')}`);
                  await loadCore();
                  await handleSelectAlbum(res.album);
                }}
              >
                <Plus size={15} strokeWidth={2} /> 新建创作专辑
              </button>
            </>
          )}

          {view === 'import' && (
            <>
              <button className="btn-ghost" disabled={updatingApp} onClick={() => void handleSelfUpdate()}>
                <RefreshCw size={15} strokeWidth={1.8} className={updatingApp ? 'spin' : ''} /> {updatingApp ? '更新中…' : '更新'}
              </button>
              <button className="btn-ghost" onClick={() => setSettingsOpen(true)}>
                <Settings size={15} strokeWidth={1.8} /> 设置
              </button>
            </>
          )}

          {view === 'studio' && (
            <>
              <button className="btn-ghost" onClick={() => setView('import')}>
                <FolderInput size={15} /> 素材库
              </button>
              {draftDetail && draftDetail.version.versionNo > 1 && (
                <button className="btn-ghost" onClick={handleRollback}>
                  <Undo2 size={15} /> 撤销
                </button>
              )}
              <button
                className="btn-primary"
                disabled={!draftDetail}
                onClick={() => setExportOpen(true)}
              >
                <Download size={15} strokeWidth={2} /> 导出成片
              </button>
            </>
          )}
        </div>
      </header>

      {view !== 'albums' && albumDetail && (
        <WorkflowStepper
          view={view}
          albumDetail={albumDetail}
          draftDetail={draftDetail}
          directorBusy={directorBusy}
          onGoImport={() => setView('import')}
          onGoStudio={() => setView('studio')}
          onOpenExport={() => setExportOpen(true)}
        />
      )}

      {view === 'albums' && bundle && (
        <AlbumGrid
          albums={albums}
          dataDir={bundle.settings.dataDir}
          onSelectAlbum={handleSelectAlbum}
          onRefresh={loadCore}
          onToast={showToast}
        />
      )}

      {view === 'import' && albumDetail && (
        <ImportView
          detail={albumDetail}
          onRefresh={() => (selectedAlbumId ? loadAlbum(selectedAlbumId) : Promise.resolve())}
          onEnterStudio={() => setView('studio')}
          onToast={showToast}
        />
      )}

      {view === 'studio' && albumDetail && bundle && (
        <DirectorStudio
          albumDetail={albumDetail}
          draftDetail={draftDetail}
          musicTracks={bundle.musicTracks}
          onDraftChanged={(did) => loadAlbum(albumDetail.album.id, did)}
          onMusicTracksChanged={loadCore}
          onBusyChange={setDirectorBusy}
          onOpenExport={() => setExportOpen(true)}
          onToast={showToast}
        />
      )}

      {bundle && (
        <SettingsDrawer
          open={settingsOpen}
          bundle={bundle}
          updatingApp={updatingApp}
          onSelfUpdate={handleSelfUpdate}
          onClose={() => setSettingsOpen(false)}
          onUpdated={loadCore}
          onToast={showToast}
        />
      )}

      {bundle && albumDetail && draftDetail && (
        <ExportModal
          open={exportOpen}
          albumId={albumDetail.album.id}
          draftId={draftDetail.draft.id}
          latestExportJob={albumDetail.latestExportJob}
          settings={bundle.settings}
          onExportFinished={() => {
            void loadAlbum(albumDetail.album.id, draftDetail.draft.id);
            void loadCore();
          }}
          onClose={() => setExportOpen(false)}
          onToast={showToast}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
};

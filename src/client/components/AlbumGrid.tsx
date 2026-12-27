import React, { useState } from 'react';
import { HardDrive, Plus, Trash2 } from 'lucide-react';
import type { AlbumSummary } from '../../shared/schema';
import { api } from '../api';

interface Props {
  albums: AlbumSummary[];
  dataDir: string;
  onSelectAlbum: (album: AlbumSummary) => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}

const COVER_GRADIENTS = [
  'linear-gradient(150deg, #1d3240 0%, #496e7d 45%, #d99352 100%)',
  'linear-gradient(150deg, #2c3c36 0%, #4c7366 55%, #c29963 100%)',
  'linear-gradient(150deg, #26374a 0%, #3a668a 55%, #7ca6c4 100%)',
  'linear-gradient(150deg, #3c2f2d 0%, #7d5642 55%, #d8a675 100%)',
];

function formatDuration(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  return `${h} 小时 ${min % 60} 分`;
}

function statusMeta(a: AlbumSummary): { text: string; color: string } {
  if (a.status === 'indexing') return { text: `第 2/4 步 · 建库中 ${a.indexedCount}/${a.assetCount}`, color: 'var(--signal-broll)' };
  if (a.exportCount > 0) return { text: `已完成 · 已导出 ${a.exportCount} 条成片`, color: 'var(--signal-ok)' };
  if (a.status === 'partial_ready') return { text: `部分就绪 · ${a.failedCount} 条失败`, color: 'var(--signal-broll)' };
  if (a.status === 'ready') {
    return a.draftCount > 0
      ? { text: `第 3/4 步 · 已出 ${a.draftCount} 份初稿（待导出）`, color: 'var(--accent)' }
      : { text: '第 2/4 步 · 已建库（待进导演台）', color: 'var(--signal-ok)' };
  }
  return { text: '第 1/4 步 · 待导入素材', color: 'var(--ink-muted)' };
}

export const AlbumGrid: React.FC<Props> = ({ albums, dataDir, onSelectAlbum, onRefresh, onToast }) => {
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const hasSamples = albums.some((a) => a.isSample);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    try {
      const res = await api.createAlbum(newTitle.trim());
      setNewTitle('');
      setCreating(false);
      await onRefresh();
      onSelectAlbum(res.album);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建失败');
    }
  };

  const handleClearSamples = async () => {
    await api.deleteSampleAlbums();
    await onRefresh();
    onToast('示例专辑已清除');
  };

  return (
    <main className="page-wrap">
      <div className="page-head">
        <h1>创作专辑</h1>
        <div className="storage-pill" title={dataDir}>
          <HardDrive size={14} strokeWidth={1.8} />
          <span>数据盘：{dataDir}</span>
        </div>
      </div>

      {hasSamples && (
        <div className="sample-banner">
          <span>当前包含首次体验的中文示例专辑，你可以先点进去试手感，或随时一键清除。</span>
          <button className="btn-subtle" onClick={handleClearSamples}>
            <Trash2 size={13} /> 清除示例
          </button>
        </div>
      )}

      {creating && (
        <form onSubmit={handleCreate} className="surface-card" style={{ marginBottom: 18, display: 'flex', gap: 10, alignItems: 'center' }}>
          <input
            className="text-input"
            autoFocus
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="例如：川西新都桥 · Day 3 或 成都宽窄巷子探店"
          />
          <button className="btn-primary" type="submit">创建</button>
          <button className="btn-ghost" type="button" onClick={() => setCreating(false)}>取消</button>
        </form>
      )}

      {albums.length === 0 ? (
        <div className="surface-card" style={{ textAlign: 'center', padding: '52px 24px' }}>
          <p style={{ fontSize: 15, fontWeight: 700, margin: '0 0 8px' }}>还没有创作专辑</p>
          <p style={{ fontSize: 13.5, color: 'var(--ink-secondary)', margin: '0 0 18px' }}>
            新建一个专辑，选定存放手机与大疆视频的文件夹，让 AI 帮你把吃灰素材变成视频号成片。
          </p>
          <button className="btn-primary" onClick={() => setCreating(true)}>
            <Plus size={15} /> 新建第一个专辑
          </button>
        </div>
      ) : (
        <div className="album-grid">
          {albums.map((a, idx) => {
            const st = statusMeta(a);
            return (
              <article key={a.id} className="album-card" onClick={() => onSelectAlbum(a)}>
                <div className="album-cover" style={{ background: COVER_GRADIENTS[idx % COVER_GRADIENTS.length] }}>
                  <span>{a.assetCount > 0 ? '混合旅拍素材' : '新建专辑'}</span>
                  <span className="tabular-nums">{formatDuration(a.totalDurationMs)}</span>
                </div>
                <div className="album-body">
                  <div className="album-row1">
                    <span className="album-name">{a.title}</span>
                    <span className="tabular-nums" style={{ fontSize: 12.5, color: 'var(--ink-secondary)', fontWeight: 600, whiteSpace: 'nowrap', flexShrink: 0 }}>
                      {a.assetCount} 条
                    </span>
                  </div>
                  <div className="album-sub">
                    {a.exportCount > 0
                      ? `已导出 ${a.exportCount} 条视频号成片`
                      : a.rejectedCount > 0
                        ? `已自动初筛 ${a.rejectedCount} 条黑屏/抖动废片`
                        : '点击进入素材建库或语音导演工作台'}
                  </div>
                  <div className="album-meta">
                    <span className="status-dot">
                      <i style={{ background: st.color }} />
                      {st.text}
                    </span>
                    <span className="tabular-nums">
                      {a.latestRetainRate !== null ? `保留率 ${Math.round(a.latestRetainRate * 100)}%` : ''}
                    </span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </main>
  );
};

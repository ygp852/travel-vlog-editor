import React, { useEffect, useState } from 'react';
import { AlertTriangle, Clock, FolderPlus, Play, RefreshCw, RotateCcw, Sparkles } from 'lucide-react';
import { api, ApiRequestError, type AlbumDetail } from '../api';

interface Props {
  detail: AlbumDetail;
  onRefresh: () => Promise<void>;
  onEnterStudio: () => void;
  onToast: (msg: string) => void;
}

export const ImportView: React.FC<Props> = ({ detail, onRefresh, onEnterStudio, onToast }) => {
  const [rootPath, setRootPath] = useState('');
  const [label, setLabel] = useState('');
  const [deviceHint, setDeviceHint] = useState<'mixed' | 'dji' | 'phone'>('mixed');
  const [busy, setBusy] = useState(false);
  const [costModal, setCostModal] = useState<{
    assetCount: number;
    totalDurationSec: number;
    estimatedCostCny: number;
    isCustomPricing: boolean;
    reason: string;
  } | null>(null);
  const [rebindId, setRebindId] = useState<string | null>(null);
  const [rebindPath, setRebindPath] = useState('');

  const job = detail.latestIndexJob;
  const isIndexing = job?.status === 'running';

  useEffect(() => {
    if (!isIndexing) return;
    const timer = setInterval(() => {
      void onRefresh();
    }, 1500);
    return () => clearInterval(timer);
  }, [isIndexing, onRefresh]);

  const handleAddRoot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rootPath.trim()) return;
    setBusy(true);
    try {
      const res = await api.addSourceRoot(detail.album.id, {
        label: label.trim() || '素材目录',
        rootPath: rootPath.trim(),
        deviceHint,
      });
      setRootPath('');
      setLabel('');
      await onRefresh();
      onToast(`已扫描导入 ${res.scan.addedCount} 条新素材（跳过 ${res.scan.skippedDuplicates} 条重复）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '目录导入失败');
    } finally {
      setBusy(false);
    }
  };

  const handleStartIndex = async (confirmCost = false, retryFailedOnly = false, reanalyzeVisuals = false) => {
    setBusy(true);
    try {
      await api.startIndexing(detail.album.id, { confirmCost, retryFailedOnly, reanalyzeVisuals });
      setCostModal(null);
      await onRefresh();
      onToast(reanalyzeVisuals ? '已启动多帧深度重扫（每 3 秒看清动作高潮）' : '已启动后台双轨智能建库');
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 402 && err.payload.estimate) {
        setCostModal(err.payload.estimate as NonNullable<typeof costModal>);
      } else {
        onToast(err instanceof Error ? err.message : '启动建库失败');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClockOffset = async (rootId: string, minutes: number) => {
    try {
      await api.updateClockOffset(rootId, minutes * 60);
      await onRefresh();
      onToast('时间线已按时钟偏差重新对齐');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '校准失败');
    }
  };

  const handleRebind = async (rootId: string) => {
    if (!rebindPath.trim()) return;
    try {
      const res = await api.rebindSourceRoot(rootId, rebindPath.trim());
      setRebindId(null);
      setRebindPath('');
      await onRefresh();
      onToast(`指纹核验通过，已重绑 ${res.reboundCount} 条原片`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重绑失败');
    }
  };

  const handleRescue = async (assetId: string) => {
    await api.rescueAsset(assetId);
    await onRefresh();
    onToast('已捞回该镜头，可点建库补跑打标');
  };

  const usableReadyCount = detail.assets.filter((a) => a.indexStatus === 'done' && (a.qualityFlag === 'ok' || a.rescuedByUser)).length;
  const failedAssets = detail.assets.filter((a) => a.indexStatus === 'failed');

  return (
    <main className="page-wrap">
      <div className="page-head">
        <div>
          <h1>{detail.album.title}</h1>
          <div style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }} className="tabular-nums">
            共 {detail.assets.length} 条素材 · 已建库可用 {usableReadyCount} 条
            {failedAssets.length > 0 ? ` · ${failedAssets.length} 条失败` : ''}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            className="btn-ghost"
            disabled={busy || isIndexing || detail.assets.length === 0}
            onClick={() => handleStartIndex(false, false, false)}
          >
            <Sparkles size={15} /> {isIndexing ? '建库进行中…' : '开始智能建库'}
          </button>
          {usableReadyCount > 0 && (
            <button
              className="btn-ghost"
              disabled={busy || isIndexing}
              onClick={() => handleStartIndex(true, false, true)}
              title="按每 3 秒密集多帧重新分析已有视频，让 AI 真正看清动作高潮与稳度"
            >
              <RefreshCw size={14} /> 深度重扫多帧
            </button>
          )}
          <button
            className="btn-primary"
            disabled={usableReadyCount === 0}
            onClick={onEnterStudio}
          >
            <Play size={14} /> 进入语音导演台
          </button>
        </div>
      </div>

      {job && (job.status === 'running' || job.status === 'paused' || job.status === 'failed') && (
        <div className="surface-card" style={{ marginBottom: 18 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>
            <span>{job.stage}</span>
            <span className="tabular-nums">{job.progress}%（{job.completedItems}/{job.totalItems}）</span>
          </div>
          <div style={{ height: 6, borderRadius: 99, background: 'var(--bg-subtle)', overflow: 'hidden' }}>
            <div style={{ width: `${job.progress}%`, height: '100%', background: job.status === 'failed' ? 'var(--signal-record)' : 'var(--accent-solid)' }} />
          </div>
          {job.errorMsg && <div style={{ color: 'var(--signal-record)', fontSize: 12.5, marginTop: 8 }}>{job.errorMsg}</div>}
          {(job.status === 'paused' || failedAssets.length > 0) && (
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button className="btn-subtle" onClick={() => handleStartIndex(true, failedAssets.length > 0)}>
                <RefreshCw size={13} /> {job.status === 'paused' ? '继续建库' : '重试失败项'}
              </button>
              {usableReadyCount > 0 && (
                <button className="btn-primary" onClick={onEnterStudio}>忽略失败项继续剪辑</button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="import-grid">
        <section className="surface-card">
          <h2 className="section-title">关联原片目录（只读不移动）</h2>
          <form onSubmit={handleAddRoot} style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 18 }}>
            <input
              className="text-input"
              value={rootPath}
              onChange={(e) => setRootPath(e.target.value)}
              placeholder="输入本地文件夹或大疆 SD 卡路径，如 /Volumes/SD/DCIM"
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="text-input"
                style={{ flex: 1 }}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="备注名（如：大疆 SD 卡）"
              />
              <select
                className="text-input"
                style={{ width: 126 }}
                value={deviceHint}
                onChange={(e) => setDeviceHint(e.target.value as 'mixed' | 'dji' | 'phone')}
              >
                <option value="mixed">混合设备</option>
                <option value="dji">大疆 Action</option>
                <option value="phone">安卓手机</option>
              </select>
              <button className="btn-primary" type="submit" disabled={busy}>
                <FolderPlus size={14} /> 导入扫描
              </button>
            </div>
          </form>

          {detail.sourceRoots.map((sr) => (
            <div key={sr.id} style={{ padding: '12px 0', borderTop: '1px solid var(--border-struct)', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div>
                  <strong style={{ fontSize: 14 }}>{sr.label}</strong>
                  <div style={{ fontSize: 12, color: (sr.existsOnDisk || detail.album.isSample) ? 'var(--ink-muted)' : 'var(--signal-record)' }}>
                    {detail.album.isSample ? '内置中文示例演示素材（可一键清除）' : `${sr.rootPath}${sr.existsOnDisk ? '' : '（路径未挂载）'}`}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button className="btn-subtle" onClick={() => { setRebindId(sr.id); setRebindPath(sr.rootPath); }}>
                    换机重绑
                  </button>
                  <button
                    className="btn-subtle"
                    onClick={() => {
                      void api.rescanSourceRoot(detail.album.id, sr.id)
                        .then(async (res) => {
                          await onRefresh();
                          onToast(`增量扫描完成：新增 ${res.scan.addedCount} 条，跳过 ${res.scan.skippedDuplicates} 条`);
                        })
                        .catch((err) => onToast(err instanceof Error ? err.message : '增量扫描失败'));
                    }}
                  >
                    增量扫描
                  </button>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                <Clock size={13} />
                <span>时钟偏移校准（当前 {Math.round(sr.clockOffsetSec / 60)} 分钟）：</span>
                <button className="btn-subtle" onClick={() => handleClockOffset(sr.id, Math.round(sr.clockOffsetSec / 60) - 60)}>-1 小时</button>
                <button className="btn-subtle" onClick={() => handleClockOffset(sr.id, Math.round(sr.clockOffsetSec / 60) + 60)}>+1 小时</button>
                <button className="btn-subtle" onClick={() => handleClockOffset(sr.id, 0)}>归零</button>
              </div>
              {rebindId === sr.id && (
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  <input className="text-input" value={rebindPath} onChange={(e) => setRebindPath(e.target.value)} placeholder="输入新电脑/硬盘上的原片目录" />
                  <button className="btn-primary" onClick={() => handleRebind(sr.id)}>核验指纹并重绑</button>
                  <button className="btn-ghost" onClick={() => setRebindId(null)}>取消</button>
                </div>
              )}
            </div>
          ))}
        </section>

        <section className="surface-card">
          <h2 className="section-title">
            <span>素材时间线（共 {detail.assets.length} 条）</span>
          </h2>
          <div className="asset-list">
            {detail.assets.length === 0 && (
              <div style={{ padding: '24px 8px', textAlign: 'center', fontSize: 13, color: 'var(--ink-muted)' }}>
                {detail.sourceRoots.length > 0
                  ? '目录已关联，暂未扫描到 .mp4 / .mov 视频。把视频放进该文件夹后点左侧「增量扫描」即可。'
                  : '先在左侧填入放视频的文件夹路径并点「导入扫描」。'}
              </div>
            )}
            {detail.assets.map((a) => (
              <div key={a.id} className="asset-row">
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {a.filename}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-muted)' }} className="tabular-nums">
                    {(a.durationMs / 1000).toFixed(1)}s · {a.width}×{a.height} · {a.fps}fps
                    {a.lrfStatus === 'reused' ? ' · 已直用 .LRF' : a.lrfStatus === 'fallback_audio' ? ' · 原片补音轨' : ''}
                  </div>
                  {a.errorMsg && <div style={{ fontSize: 12, color: 'var(--signal-record)' }}>{a.errorMsg}</div>}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {a.qualityFlag !== 'ok' && !a.rescuedByUser ? (
                    <>
                      <span style={{ fontSize: 12, color: 'var(--signal-broll)', fontWeight: 600 }}>已筛废片</span>
                      <button className="btn-subtle" onClick={() => handleRescue(a.id)}>
                        <RotateCcw size={12} /> 捞回
                      </button>
                    </>
                  ) : (
                    <span className="status-dot" style={{ fontSize: 12 }}>
                      <i style={{ background: a.indexStatus === 'done' ? 'var(--signal-ok)' : a.indexStatus === 'failed' ? 'var(--signal-record)' : 'var(--ink-muted)' }} />
                      {a.indexStatus === 'done' ? '已建库' : a.indexStatus === 'failed' ? '失败' : '待建库'}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {costModal && (
        <div className="modal-mask">
          <div className="modal-box">
            <h3 style={{ margin: 0, fontSize: 17, display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={18} color="var(--signal-broll)" /> 建库费用与时长提醒
            </h3>
            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)', lineHeight: 1.6 }}>
              {costModal.reason}。本次共待处理 <strong>{costModal.assetCount}</strong> 条有效素材，总时长{' '}
              <strong className="tabular-nums">{(costModal.totalDurationSec / 60).toFixed(1)} 分钟</strong>，
              预估花费：<strong>{costModal.isCustomPricing ? '按自定义渠道计费' : `¥${costModal.estimatedCostCny.toFixed(2)}`}</strong>。
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn-ghost" onClick={() => setCostModal(null)}>先取消</button>
              <button className="btn-primary" onClick={() => handleStartIndex(true, false)}>确认开始建库</button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
};

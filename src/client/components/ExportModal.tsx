import React, { useEffect, useState } from 'react';
import { CheckCircle2, Download, Film, X } from 'lucide-react';
import type { EvalMetricRecord, JobRecord, SafeSettingsView } from '../../shared/schema';
import { api } from '../api';

interface Props {
  open: boolean;
  albumId: string;
  draftId: string;
  latestExportJob?: JobRecord | null;
  settings: SafeSettingsView;
  onExportFinished?: () => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export const ExportModal: React.FC<Props> = ({
  open,
  albumId,
  draftId,
  latestExportJob,
  settings,
  onExportFinished,
  onClose,
  onToast,
}) => {
  const [job, setJob] = useState<JobRecord | null>(latestExportJob ?? null);
  const [error, setError] = useState('');
  const [jyPath, setJyPath] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open && latestExportJob && (!job || job.id === latestExportJob.id || job.status !== 'running')) {
      setJob(latestExportJob);
    }
  }, [open, latestExportJob]);

  useEffect(() => {
    if (!open || !job || job.status !== 'running') return;
    const timer = setInterval(async () => {
      try {
        const res = await api.getJob(job.id);
        setJob(res.job);
        if (res.job.status === 'completed' || res.job.status === 'failed' || res.job.status === 'cancelled') {
          onExportFinished?.();
        }
      } catch {
        // ignore poll error
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [open, job, onExportFinished]);

  if (!open) return null;

  const handleStartExport = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api.startExport(draftId);
      const j = await api.getJob(res.jobId);
      setJob(j.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动导出失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (!job) return;
    await api.cancelJob(job.id);
    const j = await api.getJob(job.id);
    setJob(j.job);
    onToast('已取消导出并清理临时文件');
  };

  const handleExportJianying = async () => {
    setBusy(true);
    try {
      const res = await api.exportJianying(draftId);
      setJyPath(res.draftFolder);
      onToast('桌面剪映专业版草稿已生成');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '导出剪映草稿失败');
    } finally {
      setBusy(false);
    }
  };

  const parsedResult = job?.resultJson ? (JSON.parse(job.resultJson) as { exportRelPath: string; metric: EvalMetricRecord }) : null;
  const downloadUrl = parsedResult ? `/media/export/${albumId}/${parsedResult.exportRelPath.split('/').pop()}` : null;

  return (
    <div className="modal-mask" role="dialog" aria-label="导出视频号成片">
      <div className="modal-box">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 800 }}>导出微信视频号高清成片</h3>
          <button className="icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
          系统将仅读取定稿选中的高清原片，按毫秒级时间戳套底输出恒定 30fps MP4（自动人声响度归一化与防遮挡字幕）。
        </p>

        {error && (
          <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--signal-record-soft)', color: 'var(--signal-record)', fontSize: 13 }}>
            {error}
          </div>
        )}

        {job && (
          <div style={{ background: 'var(--bg-canvas)', padding: 12, borderRadius: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
              <span>{job.stage}</span>
              <span className="tabular-nums">{job.progress}%</span>
            </div>
            <div style={{ height: 6, borderRadius: 99, background: 'var(--bg-subtle)', overflow: 'hidden' }}>
              <div style={{ width: `${job.progress}%`, height: '100%', background: job.status === 'failed' ? 'var(--signal-record)' : 'var(--accent-solid)' }} />
            </div>
            {job.errorMsg && <div style={{ color: 'var(--signal-record)', fontSize: 12.5, marginTop: 6 }}>{job.errorMsg}</div>}
          </div>
        )}

        {parsedResult && (
          <div style={{ background: 'var(--signal-ok-soft)', padding: 14, borderRadius: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontWeight: 700, color: 'var(--signal-ok)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={16} /> 视频号成片已就绪
            </div>
            <div className="tabular-nums" style={{ fontSize: 12.5, color: 'var(--ink-primary)' }}>
              本次验效（{parsedResult.metric.draftTier === 'short' ? '短视频档' : '长 Vlog 档'}）：
              AI 初稿直接保留率 <strong>{Math.round(parsedResult.metric.directRetainRate * 100)}%</strong> ·
              备选命中率 <strong>{Math.round(parsedResult.metric.altHitRate * 100)}%</strong> ·
              主动操作耗时 <strong>{Math.max(1, Math.round(parsedResult.metric.activeEditSec / 60))} 分钟</strong>
            </div>
            {downloadUrl && (
              <a className="btn-primary" href={downloadUrl} download style={{ textDecoration: 'none', alignSelf: 'flex-start' }}>
                <Download size={14} /> 下载 MP4 成片
              </a>
            )}
          </div>
        )}

        {jyPath && (
          <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
            剪映草稿目录已输出至：{jyPath}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, paddingTop: 6 }}>
          {settings.isMacOrWin && settings.jianyingDraftDir ? (
            <button className="btn-ghost" disabled={busy} onClick={handleExportJianying}>
              <Film size={14} /> 导出剪映草稿
            </button>
          ) : (
            <span />
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            {job?.status === 'running' ? (
              <button className="btn-ghost" onClick={handleCancel}>取消导出</button>
            ) : (
              <button className="btn-primary" disabled={busy} onClick={handleStartExport}>
                {parsedResult ? '重新导出成片' : '开始高清套底导出'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

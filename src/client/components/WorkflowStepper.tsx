import React from 'react';
import { Check, CheckCircle2, Download, Loader2, ArrowRight } from 'lucide-react';
import type { AlbumDetail, DraftDetail } from '../api';

interface Props {
  view: 'import' | 'studio';
  albumDetail: AlbumDetail;
  draftDetail: DraftDetail | null;
  directorBusy?: boolean;
  onGoImport: () => void;
  onGoStudio: () => void;
  onOpenExport: () => void;
}

type StepState = 'done' | 'active' | 'running' | 'pending';

interface StepItem {
  num: number;
  title: string;
  sub: string;
  state: StepState;
  clickable: boolean;
  onClick?: () => void;
}

export const WorkflowStepper: React.FC<Props> = ({
  view,
  albumDetail,
  draftDetail,
  directorBusy = false,
  onGoImport,
  onGoStudio,
  onOpenExport,
}) => {
  const totalAssets = albumDetail.assets.length;
  const usableReadyCount = albumDetail.assets.filter(
    (a) => a.indexStatus === 'done' && (a.qualityFlag === 'ok' || a.rescuedByUser),
  ).length;

  const indexJob = albumDetail.latestIndexJob;
  const isIndexing = indexJob?.status === 'running';

  const exportJob = albumDetail.latestExportJob;
  const isExporting = exportJob?.status === 'running';
  const parsedExport =
    exportJob?.status === 'completed' && exportJob.resultJson
      ? (() => {
          try {
            return JSON.parse(exportJob.resultJson) as { exportRelPath?: string };
          } catch {
            return null;
          }
        })()
      : null;

  const exportFilename = parsedExport?.exportRelPath?.split('/').pop();
  const exportDownloadUrl = exportFilename
    ? `/media/export/${albumDetail.album.id}/${exportFilename}`
    : null;

  const hasExported = Boolean(exportJob?.status === 'completed' && exportDownloadUrl);
  const draftUpdatedAfterExport = Boolean(
    hasExported &&
      draftDetail &&
      exportJob &&
      new Date(draftDetail.version.createdAt).getTime() > new Date(exportJob.updatedAt).getTime() + 2000,
  );

  // Step 1: 导入素材
  const step1State: StepState = totalAssets > 0 ? 'done' : 'active';
  const step1Sub = totalAssets > 0 ? `已导入 ${totalAssets} 条` : '待关联文件夹';

  // Step 2: 智能建库
  let step2State: StepState = 'pending';
  let step2Sub = '待建库';
  if (isIndexing) {
    step2State = 'running';
    step2Sub = `建库中 ${indexJob?.progress ?? 0}%`;
  } else if (usableReadyCount > 0) {
    step2State = 'done';
    step2Sub = `已就绪 ${usableReadyCount}/${totalAssets}`;
  } else if (totalAssets > 0) {
    step2State = 'active';
    step2Sub = '待点开始建库';
  }

  // Step 3: AI 导演剪辑
  let step3State: StepState = 'pending';
  let step3Sub = '待出初稿';
  if (directorBusy) {
    step3State = 'running';
    step3Sub = '导演编排中…';
  } else if (draftDetail) {
    step3State = 'done';
    step3Sub = hasExported && !draftUpdatedAfterExport
      ? `已定稿 v${draftDetail.version.versionNo}`
      : `初稿 v${draftDetail.version.versionNo}`;
  } else if (usableReadyCount > 0) {
    step3State = 'active';
    step3Sub = '可语音出初稿';
  }

  // Step 4: 导出 MP4 成片
  let step4State: StepState = 'pending';
  let step4Sub = '未导出';
  if (isExporting) {
    step4State = 'running';
    step4Sub = `导出中 ${exportJob?.progress ?? 0}%`;
  } else if (hasExported && !draftUpdatedAfterExport) {
    step4State = 'done';
    step4Sub = '成片已完成';
  } else if (draftDetail) {
    step4State = 'active';
    step4Sub = draftUpdatedAfterExport ? '新版待导出' : '待生成 MP4';
  }

  const steps: StepItem[] = [
    {
      num: 1,
      title: '导入素材',
      sub: step1Sub,
      state: step1State,
      clickable: view !== 'import',
      onClick: onGoImport,
    },
    {
      num: 2,
      title: '智能建库',
      sub: step2Sub,
      state: step2State,
      clickable: view !== 'import',
      onClick: onGoImport,
    },
    {
      num: 3,
      title: '导演剪辑',
      sub: step3Sub,
      state: step3State,
      clickable: usableReadyCount > 0 && view !== 'studio',
      onClick: onGoStudio,
    },
    {
      num: 4,
      title: '导出成片',
      sub: step4Sub,
      state: step4State,
      clickable: Boolean(draftDetail),
      onClick: onOpenExport,
    },
  ];

  // Clear plain-Chinese status + single next action
  let statusTone: 'info' | 'warn' | 'done' = 'info';
  let statusText = '';
  let actionEl: React.ReactNode = null;

  if (totalAssets === 0) {
    statusText = '当前第 1/4 步：先填入存放视频的文件夹路径，点「导入扫描」。';
  } else if (isIndexing) {
    statusText = `当前第 2/4 步：AI 正在听看分析素材（${indexJob?.progress ?? 0}%），请稍候…`;
  } else if (usableReadyCount === 0) {
    statusText = '当前第 2/4 步：素材已导入，点「开始智能建库」让 AI 看懂画面与人声。';
  } else if (directorBusy) {
    statusText = '当前第 3/4 步：AI 导演正在编排镜头与字幕，预计 5–15 秒…';
  } else if (!draftDetail) {
    if (view === 'import') {
      statusText = `当前第 3/4 步：${usableReadyCount} 条素材已就绪，进语音导演台说出你想剪什么。`;
      actionEl = (
        <button type="button" className="btn-primary stepper-cta" onClick={onGoStudio}>
          去导演剪辑 <ArrowRight size={14} />
        </button>
      );
    } else {
      statusText = '当前第 3/4 步：在下方说出你想剪的话题，AI 会先生成可预览的初稿。';
    }
  } else if (isExporting) {
    statusText = `当前第 4/4 步：正在用高清原片合成 MP4（${exportJob?.progress ?? 0}%）…`;
    actionEl = (
      <button type="button" className="btn-primary stepper-cta" onClick={onOpenExport}>
        查看导出进度
      </button>
    );
  } else if (hasExported && !draftUpdatedAfterExport && exportDownloadUrl) {
    statusTone = 'done';
    statusText = '全部 4 步已完成！高清 MP4 成片已生成，可直接下载发视频号。';
    actionEl = (
      <a className="btn-primary stepper-cta" href={exportDownloadUrl} download style={{ textDecoration: 'none' }}>
        <Download size={14} /> 下载 MP4 成片
      </a>
    );
  } else {
    statusTone = 'warn';
    statusText = draftUpdatedAfterExport
      ? `已更新到 v${draftDetail.version.versionNo}（还没重新生成 MP4），确认满意后请重新导出。`
      : `当前第 3/4 步：初稿 v${draftDetail.version.versionNo} 已剪好，但还没生成 MP4 视频文件！可继续改，满意就导出。`;
    actionEl = (
      <button type="button" className="btn-primary stepper-cta" onClick={onOpenExport}>
        <Download size={14} /> {draftUpdatedAfterExport ? '重新导出 MP4' : '去导出 MP4 成片'}
      </button>
    );
  }

  return (
    <div className="workflow-bar" aria-label="剪辑全流程进度">
      <div className="workflow-bar-inner">
        <ol className="stepper-track">
          {steps.map((st, idx) => (
            <React.Fragment key={st.num}>
              <li className={`stepper-step state-${st.state}`}>
                <button
                  type="button"
                  className="stepper-step-btn"
                  disabled={!st.clickable}
                  onClick={st.onClick}
                >
                  <span className="stepper-badge">
                    {st.state === 'done' ? (
                      <Check size={13} strokeWidth={2.6} />
                    ) : st.state === 'running' ? (
                      <Loader2 size={13} className="spin" />
                    ) : (
                      st.num
                    )}
                  </span>
                  <span className="stepper-labels">
                    <span className="stepper-title">{st.title}</span>
                    <span className="stepper-sub tabular-nums">{st.sub}</span>
                  </span>
                </button>
              </li>
              {idx < steps.length - 1 && (
                <li
                  className={`stepper-connector ${st.state === 'done' ? 'filled' : ''}`}
                  aria-hidden="true"
                />
              )}
            </React.Fragment>
          ))}
        </ol>

        <div className={`stepper-status tone-${statusTone}`}>
          <span className="stepper-status-text">
            {statusTone === 'done' && <CheckCircle2 size={15} style={{ flexShrink: 0 }} />}
            <span>{statusText}</span>
          </span>
          {actionEl}
        </div>
      </div>
    </div>
  );
};

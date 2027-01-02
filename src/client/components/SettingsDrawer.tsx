import React, { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, FolderOpen, KeyRound, RefreshCw, ShieldCheck, Smartphone, Trash2, X } from 'lucide-react';
import type { SafeSettingsView } from '../../shared/schema';
import { api, type SettingsBundle } from '../api';

interface Props {
  open: boolean;
  bundle: SettingsBundle;
  updatingApp?: boolean;
  onSelfUpdate?: () => Promise<void>;
  onClose: () => void;
  onUpdated: () => Promise<void>;
  onToast: (msg: string) => void;
}

export const SettingsDrawer: React.FC<Props> = ({ open, bundle, updatingApp = false, onSelfUpdate, onClose, onUpdated, onToast }) => {
  const s: SafeSettingsView = bundle.settings;
  const [dataDir, setDataDir] = useState(s.dataDir);
  const [directorKey, setDirectorKey] = useState('');
  const [directorProvider, setDirectorProvider] = useState<'deepseek' | 'custom'>(s.directorProvider);
  const [directorBaseUrl, setDirectorBaseUrl] = useState(s.directorBaseUrl);
  const [directorModel, setDirectorModel] = useState(s.directorModel);
  const [directorMsg, setDirectorMsg] = useState(s.directorVerified ? '已测通 · 正常可用' : '');

  const [mmProvider, setMmProvider] = useState<'dashscope' | 'doubao' | 'custom'>(s.multimodalProvider);
  const [mmKey, setMmKey] = useState('');
  const [mmBaseUrl, setMmBaseUrl] = useState(
    s.multimodalBaseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1' ? '' : s.multimodalBaseUrl,
  );
  const [mmModel, setMmModel] = useState(s.multimodalVlModel);
  const [mmMsg, setMmMsg] = useState(s.multimodalVerified ? '已测通 · 正常可用' : '');

  const [lanEnabled, setLanEnabled] = useState(s.lanEnabled);
  const [lanPasscode, setLanPasscode] = useState('');
  const [costThreshold, setCostThreshold] = useState(String(s.costAlertThresholdCny));
  const [jianyingDir, setJianyingDir] = useState(s.jianyingDraftDir);
  const [busy, setBusy] = useState(false);

  // Sync latest server settings whenever the drawer opens (prevents stale form state)
  useEffect(() => {
    if (!open) return;
    setDataDir(s.dataDir);
    setDirectorProvider(s.directorProvider);
    setDirectorBaseUrl(s.directorBaseUrl);
    setDirectorModel(s.directorModel);
    setDirectorMsg(s.directorVerified ? '已测通 · 正常可用' : '');
    setMmProvider(s.multimodalProvider);
    setMmBaseUrl(s.multimodalBaseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1' ? '' : s.multimodalBaseUrl);
    setMmModel(s.multimodalVlModel);
    setMmMsg(s.multimodalVerified ? '已测通 · 正常可用' : '');
    setLanEnabled(s.lanEnabled);
    setCostThreshold(String(s.costAlertThresholdCny));
    setJianyingDir(s.jianyingDraftDir);
  }, [open, s]);

  if (!open) return null;

  const handleSave = async () => {
    setBusy(true);
    try {
      await api.updateSettings({
        dataDir,
        directorProvider,
        directorApiKey: directorKey || undefined,
        directorBaseUrl: directorProvider === 'custom' ? directorBaseUrl : undefined,
        directorModel: directorProvider === 'custom' ? directorModel : undefined,
        multimodalProvider: mmProvider,
        multimodalApiKey: mmKey || undefined,
        multimodalBaseUrl: mmProvider === 'dashscope'
          ? (mmBaseUrl.trim() || 'https://dashscope.aliyuncs.com/compatible-mode/v1')
          : mmProvider === 'custom'
            ? mmBaseUrl
            : undefined,
        multimodalVlModel: mmProvider === 'custom' ? mmModel : undefined,
        costAlertThresholdCny: Number(costThreshold) || 10,
        lanEnabled,
        lanPasscode: lanPasscode || undefined,
        jianyingDraftDir: jianyingDir,
      });
      setDirectorKey('');
      setMmKey('');
      setLanPasscode('');
      await onUpdated();
      onToast('配置已保存');
      onClose();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (target: 'director' | 'multimodal') => {
    setBusy(true);
    try {
      const payload = target === 'director'
        ? {
            target,
            provider: directorProvider,
            apiKey: directorKey || undefined,
            baseUrl: directorProvider === 'custom' ? directorBaseUrl : undefined,
            model: directorProvider === 'custom' ? directorModel : undefined,
          }
        : {
            target,
            provider: mmProvider,
            apiKey: mmKey || undefined,
            baseUrl: mmProvider === 'dashscope'
              ? (mmBaseUrl.trim() || 'https://dashscope.aliyuncs.com/compatible-mode/v1')
              : mmProvider === 'custom'
                ? mmBaseUrl
                : undefined,
            model: mmProvider === 'custom' ? mmModel : undefined,
          };
      const res = await api.testConnection(payload);
      if (target === 'director') {
        setDirectorMsg(res.message);
        setDirectorKey('');
      } else {
        setMmMsg(res.message);
        setMmKey('');
      }
      await onUpdated();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '连接失败';
      if (target === 'director') setDirectorMsg(`测通失败：${msg}`);
      else setMmMsg(`测通失败：${msg}`);
    } finally {
      setBusy(false);
    }
  };

  const handleClearPrefs = async () => {
    await api.clearPreferences();
    await onUpdated();
    onToast('个人剪辑偏好已清空');
  };

  return (
    <div className="drawer-mask" role="dialog" aria-label="连接与目录设置">
      <aside className="drawer">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 800 }}>连接与目录设置</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭设置">
            <X size={16} strokeWidth={1.8} />
          </button>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 700 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <FolderOpen size={15} strokeWidth={1.8} /> 数据存储根目录
            </span>
            <span style={{ fontSize: 12, color: 'var(--ink-muted)', fontWeight: 500 }}>换机直接带走此目录</span>
          </div>
          <input
            className="text-input"
            value={dataDir}
            onChange={(e) => setDataDir(e.target.value)}
            placeholder="本机或外接移动固态硬盘目录"
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 700 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <KeyRound size={15} strokeWidth={1.8} /> AI 导演账号
            </span>
            <a
              href="https://platform.deepseek.com/api_keys"
              target="_blank"
              rel="noreferrer"
              style={{ fontSize: 12, color: 'var(--accent)', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 3 }}
            >
              获取 DeepSeek Key <ExternalLink size={12} />
            </a>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="text-input"
              type="password"
              value={directorKey}
              onChange={(e) => setDirectorKey(e.target.value)}
              placeholder={s.directorKeyConfigured ? `已配置 ${s.directorKeyMasked}（留空保持不变）` : '粘贴 DeepSeek API Key'}
            />
            <button className="btn-ghost" disabled={busy} onClick={() => handleTest('director')}>
              测试连接
            </button>
          </div>
          {directorMsg && (
            <div style={{ fontSize: 12.5, fontWeight: 600, color: directorMsg.includes('失败') ? 'var(--signal-record)' : 'var(--signal-ok)', display: 'flex', alignItems: 'center', gap: 5 }}>
              <CheckCircle2 size={14} /> {directorMsg}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 700 }}>
            <span>听与看多模态账号</span>
            <a
              href="https://bailian.console.aliyun.com/"
              target="_blank"
              rel="noreferrer"
              style={{ fontSize: 12, color: 'var(--accent)', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 3 }}
            >
              开通阿里云百炼 <ExternalLink size={12} />
            </a>
          </div>
          <div className="provider-cards">
            <button
              type="button"
              className={`provider-card ${mmProvider === 'dashscope' ? 'selected' : ''}`}
              onClick={() => setMmProvider('dashscope')}
            >
              <strong style={{ display: 'block', fontSize: 13.5 }}>阿里云百炼</strong>
              <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>一账号同时管听与看</span>
            </button>
            <button
              type="button"
              className={`provider-card ${mmProvider === 'doubao' ? 'selected' : ''}`}
              onClick={() => setMmProvider('doubao')}
            >
              <strong style={{ display: 'block', fontSize: 13.5 }}>火山引擎豆包</strong>
              <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>国内直连按量计费</span>
            </button>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="text-input"
              type="password"
              value={mmKey}
              onChange={(e) => setMmKey(e.target.value)}
              placeholder={s.multimodalKeyConfigured ? `已配置 ${s.multimodalKeyMasked}（留空保持不变）` : '粘贴 API Key 后点测试连接'}
            />
            <button className="btn-ghost" disabled={busy} onClick={() => handleTest('multimodal')}>
              测试连接
            </button>
          </div>
          {mmProvider === 'dashscope' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <input
                className="text-input"
                value={mmBaseUrl}
                onChange={(e) => setMmBaseUrl(e.target.value)}
                placeholder="粘贴百炼弹窗里的「OpenAI 兼容地址」（sk-ws- 密钥必填）"
              />
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                新版百炼空间密钥（sk-ws- 开头）请把弹窗里的「OpenAI 兼容地址」贴在上面，老版保持默认即可。
              </span>
            </div>
          )}
          {mmMsg && (
            <div style={{ fontSize: 12.5, fontWeight: 600, color: mmMsg.includes('失败') ? 'var(--signal-record)' : 'var(--signal-ok)', display: 'flex', alignItems: 'center', gap: 5 }}>
              <CheckCircle2 size={14} /> {mmMsg}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 6, borderTop: '1px solid var(--border-struct)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 13, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Smartphone size={15} strokeWidth={1.8} /> 同 Wi-Fi 手机访问
            </span>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer' }}>
              <input type="checkbox" checked={lanEnabled} onChange={(e) => setLanEnabled(e.target.checked)} />
              {lanEnabled ? '已开启' : '仅本机'}
            </label>
          </div>
          {lanEnabled && (
            <>
              <input
                className="text-input tabular-nums"
                type="password"
                value={lanPasscode}
                onChange={(e) => setLanPasscode(e.target.value)}
                placeholder={s.lanPasscodeConfigured ? '已设访问口令（留空保持不变）' : '请设置至少 4 位手机访问口令'}
              />
              {s.lanAccessUrls.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--ink-secondary)', background: 'var(--bg-canvas)', padding: '8px 10px', borderRadius: 8 }}>
                  <ShieldCheck size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  手机浏览器打开：{s.lanAccessUrls[0]}
                </div>
              )}
            </>
          )}
        </div>

        {onSelfUpdate && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '10px 12px', borderRadius: 10, background: 'var(--bg-canvas)', border: '1px solid var(--border-struct)' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span style={{ fontSize: 13, fontWeight: 700 }}>软件在线一键更新</span>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>点一下自动拉取 GitHub 新版并重启，无需手敲命令</span>
            </div>
            <button
              type="button"
              className="btn-ghost"
              disabled={updatingApp}
              onClick={() => void onSelfUpdate()}
            >
              <RefreshCw size={14} className={updatingApp ? 'spin' : ''} /> {updatingApp ? '更新中…' : '立即更新'}
            </button>
          </div>
        )}

        <details style={{ borderTop: '1px solid var(--border-struct)', paddingTop: 12 }}>
          <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 700 }}>高级选项</summary>
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
              单次建库费用提醒阈值（元）
              <input className="text-input tabular-nums" style={{ marginTop: 4 }} value={costThreshold} onChange={(e) => setCostThreshold(e.target.value)} />
            </label>

            {s.isMacOrWin && (
              <label style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                桌面剪映专业版草稿目录
                <input
                  className="text-input"
                  style={{ marginTop: 4 }}
                  value={jianyingDir}
                  onChange={(e) => setJianyingDir(e.target.value)}
                  placeholder="留空则不显示剪映导出入口"
                />
              </label>
            )}

            <label style={{ fontSize: 12.5, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                checked={directorProvider === 'custom' || mmProvider === 'custom'}
                onChange={(e) => {
                  setDirectorProvider(e.target.checked ? 'custom' : 'deepseek');
                  setMmProvider(e.target.checked ? 'custom' : 'dashscope');
                }}
              />
              使用自定义 OpenAI 兼容端点
            </label>

            {(directorProvider === 'custom' || mmProvider === 'custom') && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <input className="text-input" value={directorBaseUrl} onChange={(e) => setDirectorBaseUrl(e.target.value)} placeholder="导演接口地址" />
                <input className="text-input" value={directorModel} onChange={(e) => setDirectorModel(e.target.value)} placeholder="导演模型名" />
                <input className="text-input" value={mmBaseUrl} onChange={(e) => setMmBaseUrl(e.target.value)} placeholder="多模态接口地址" />
                <input className="text-input" value={mmModel} onChange={(e) => setMmModel(e.target.value)} placeholder="视觉模型名" />
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 6 }}>
              <span style={{ fontSize: 12.5, color: 'var(--ink-secondary)' }}>
                个人偏好：{bundle.preferences.preferredAspectRatio} · {bundle.preferences.preferredMusicMode === 'clean' ? '净音留空' : '内置配乐'}
              </span>
              <button className="btn-subtle" type="button" onClick={handleClearPrefs}>
                <Trash2 size={13} /> 清空偏好
              </button>
            </div>

            {bundle.costLogs.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                最近调用预估：
                {bundle.costLogs.slice(0, 4).map((l) => (
                  <div key={l.id} className="tabular-nums">
                    {l.operation} · ¥{l.estimatedCostCny.toFixed(2)} · {l.note}
                  </div>
                ))}
              </div>
            )}
          </div>
        </details>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 'auto', paddingTop: 12 }}>
          <button className="btn-ghost" onClick={onClose}>取消</button>
          <button className="btn-primary" disabled={busy} onClick={handleSave}>保存配置</button>
        </div>
      </aside>
    </div>
  );
};

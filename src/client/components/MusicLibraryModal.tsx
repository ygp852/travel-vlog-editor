import React, { useEffect, useRef, useState } from 'react';
import { Download, Loader2, Music, Pause, Play, Search, Upload, X } from 'lucide-react';
import type { MusicTrack } from '../../shared/schema';
import { api, type FreeMusicSearchItem } from '../api';

interface Props {
  open: boolean;
  onClose: () => void;
  onTrackApplied: (track: MusicTrack) => Promise<void>;
  onToast: (msg: string) => void;
}

const QUICK_MOODS = [
  '非洲鼓点 肯尼亚草原',
  '电影史诗 壮阔',
  '轻松吉他 旅拍',
  '治愈钢琴 海边',
  '城市爵士 咖啡',
  '欢快动感 自驾',
];

function fmtDur(sec: number): string {
  if (!sec || sec <= 0) return '--:--';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const MusicLibraryModal: React.FC<Props> = ({ open, onClose, onTrackApplied, onToast }) => {
  const [query, setQuery] = useState('非洲鼓点 肯尼亚草原');
  const [translated, setTranslated] = useState('');
  const [items, setItems] = useState<FreeMusicSearchItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const runSearch = async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    setSearching(true);
    setErrMsg('');
    try {
      const res = await api.searchFreeMusic(trimmed);
      setItems(res.items);
      setTranslated(res.translatedQuery);
      if (res.items.length === 0) {
        setErrMsg('暂未搜到匹配曲目（或当前网络访问海外免费曲库较慢），可换个关键词或直接点右上角上传本地 MP3。');
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : '搜索免费曲库失败');
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    if (open && items.length === 0) {
      void runSearch(query);
    }
    if (!open) {
      audioRef.current?.pause();
      setPlayingId(null);
    }
  }, [open]);

  if (!open) return null;

  const togglePreview = (item: FreeMusicSearchItem) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playingId === item.id) {
      audio.pause();
      setPlayingId(null);
      return;
    }
    audio.src = item.audioUrl;
    audio.volume = 0.85;
    void audio.play().then(() => {
      setPlayingId(item.id);
    }).catch(() => {
      onToast('在线试听加载较慢或被拦截，可直接点「下载并使用」到本地播放');
    });
  };

  const handleDownloadAndApply = async (item: FreeMusicSearchItem) => {
    setDownloadingId(item.id);
    try {
      audioRef.current?.pause();
      setPlayingId(null);
      const res = await api.downloadFreeMusic({ audioUrl: item.audioUrl, title: item.title });
      await onTrackApplied(res.track);
      onToast(`已下载并切换配乐：《${item.title}》`);
      onClose();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '下载失败');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleUploadLocal = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploading(true);
    try {
      const res = await api.uploadMusicFile(file);
      await onTrackApplied(res.track);
      onToast(`已上传并应用配乐：《${res.track.title}》`);
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '上传音频失败');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="modal-mask" role="dialog" aria-label="免费无版权音乐库">
      <div className="modal-box" style={{ width: 'min(640px, 100%)', maxHeight: '86vh', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
            <Music size={17} color="var(--accent)" /> 免费无版权真音乐库
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              ref={fileInputRef}
              type="file"
              accept=".mp3,.m4a,.wav,audio/*"
              style={{ display: 'none' }}
              onChange={(e) => void handleUploadLocal(e)}
            />
            <button
              type="button"
              className="btn-ghost"
              style={{ height: 32, fontSize: 12.5 }}
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? <Loader2 size={13} className="spin" /> : <Upload size={13} />}
              {uploading ? '上传中…' : '上传本地音乐'}
            </button>
            <button className="icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
          </div>
        </div>

        <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
          直连 <strong>Openverse (Jamendo)</strong> 与 <strong>Incompetech (CC-BY 商用)</strong> 全球真乐器免费曲库，无需注册账号。下载一次后永久存入你电脑本地曲库。
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(query);
          }}
          style={{ display: 'flex', gap: 8 }}
        >
          <input
            className="text-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入中文风格，如：非洲鼓点、史诗大片、轻松吉他、治愈钢琴…"
          />
          <button className="btn-primary" type="submit" disabled={searching}>
            {searching ? <Loader2 size={14} className="spin" /> : <Search size={14} />}
            搜曲库
          </button>
        </form>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {QUICK_MOODS.map((m) => (
            <button
              key={m}
              type="button"
              className="btn-subtle"
              style={{ height: 26, fontSize: 11.5 }}
              onClick={() => {
                setQuery(m);
                void runSearch(m);
              }}
            >
              {m}
            </button>
          ))}
        </div>

        {translated && (
          <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            已匹配英文曲库关键词：<code>{translated}</code>（共找到 {items.length} 首）
          </div>
        )}

        <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, maxHeight: '46vh', paddingRight: 2 }}>
          {searching && (
            <div style={{ padding: '28px 0', textAlign: 'center', fontSize: 13, color: 'var(--ink-secondary)' }}>
              <Loader2 size={18} className="spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />
              正在搜索免费无版权真音乐库…
            </div>
          )}

          {!searching && errMsg && (
            <div style={{ padding: '12px', borderRadius: 10, background: 'var(--bg-canvas)', fontSize: 12.5, color: 'var(--ink-secondary)' }}>
              {errMsg}
            </div>
          )}

          {!searching && items.map((item) => (
            <div
              key={item.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '10px 12px',
                borderRadius: 10,
                border: '1px solid var(--border-struct)',
                background: 'var(--bg-canvas)',
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 13.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {item.title}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 2 }} className="tabular-nums">
                  {item.artist} · {fmtDur(item.durationSec)} · {item.licenseLabel}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ height: 32, padding: '0 10px', fontSize: 12 }}
                  onClick={() => togglePreview(item)}
                >
                  {playingId === item.id ? <Pause size={13} /> : <Play size={13} />}
                  {playingId === item.id ? '暂停' : '试听'}
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  style={{ height: 32, padding: '0 11px', fontSize: 12 }}
                  disabled={downloadingId !== null}
                  onClick={() => void handleDownloadAndApply(item)}
                >
                  {downloadingId === item.id ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                  {downloadingId === item.id ? '下载中…' : '下载并使用'}
                </button>
              </div>
            </div>
          ))}
        </div>

        <audio ref={audioRef} onEnded={() => setPlayingId(null)} />
      </div>
    </div>
  );
};

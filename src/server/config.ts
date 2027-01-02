import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SafeSettingsView } from '../shared/schema.js';
import { hashPasscode, maskSecret, verifyPasscode } from './security.js';

export interface StoredSecrets {
  directorProvider: 'deepseek' | 'custom';
  directorApiKey: string;
  directorBaseUrl: string;
  directorModel: string;
  directorVerified: boolean;

  multimodalProvider: 'dashscope' | 'doubao' | 'custom';
  multimodalApiKey: string;
  multimodalBaseUrl: string;
  multimodalAsrModel: string;
  multimodalVlModel: string;
  multimodalVerified: boolean;

  localAsrFallback: boolean;
  costAlertThresholdCny: number;
  lanEnabled: boolean;
  lanPasscodeHash: string;
  jianyingDraftDir: string;
}

const DEFAULT_SECRETS: StoredSecrets = {
  directorProvider: 'deepseek',
  directorApiKey: '',
  directorBaseUrl: 'https://api.deepseek.com/v1',
  directorModel: 'deepseek-chat',
  directorVerified: false,

  multimodalProvider: 'dashscope',
  multimodalApiKey: '',
  multimodalBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  multimodalAsrModel: 'qwen3-asr-flash',
  multimodalVlModel: 'qwen-vl-max',
  multimodalVerified: false,

  localAsrFallback: false,
  costAlertThresholdCny: 10,
  lanEnabled: false,
  lanPasscodeHash: '',
  jianyingDraftDir: '',
};

export function ensureDataDirLayout(dataDir: string): void {
  const abs = path.resolve(dataDir);
  fs.mkdirSync(abs, { recursive: true });
  for (const sub of ['proxies', 'keyframes', 'music', 'exports', 'tmp', 'voiceovers', 'sfx']) {
    fs.mkdirSync(path.join(abs, sub), { recursive: true });
  }
}

export class AppConfigManager {
  private dataDir: string;
  private readonly port: number;
  private secrets: StoredSecrets;

  constructor(initialDataDir: string, port: number) {
    this.dataDir = path.resolve(initialDataDir);
    this.port = port;
    ensureDataDirLayout(this.dataDir);
    this.secrets = this.loadSecrets();
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getPort(): number {
    return this.port;
  }

  getSecretsPath(): string {
    return path.join(this.dataDir, 'secrets.json');
  }

  getDbPath(): string {
    return path.join(this.dataDir, 'studio.db');
  }

  private loadSecrets(): StoredSecrets {
    const file = this.getSecretsPath();
    if (!fs.existsSync(file)) {
      const initial = { ...DEFAULT_SECRETS };
      this.writeSecretsFile(initial);
      return initial;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StoredSecrets>;
      const merged = { ...DEFAULT_SECRETS, ...raw };
      // Auto-migrate legacy DashScope defaults to 2026 Bailian workspace models
      if (merged.multimodalProvider === 'dashscope') {
        if (merged.multimodalVlModel === 'qwen-vl-max-latest') merged.multimodalVlModel = 'qwen-vl-max';
        if (merged.multimodalAsrModel === 'paraformer-v2') merged.multimodalAsrModel = 'qwen3-asr-flash';
      }
      return merged;
    } catch {
      return { ...DEFAULT_SECRETS };
    }
  }

  private writeSecretsFile(data: StoredSecrets): void {
    const file = this.getSecretsPath();
    fs.writeFileSync(file, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Non-POSIX filesystems may ignore chmod
    }
  }

  getSecrets(): StoredSecrets {
    return { ...this.secrets };
  }

  getRawSecretValues(): string[] {
    return [this.secrets.directorApiKey, this.secrets.multimodalApiKey].filter((v) => v.trim().length > 0);
  }

  updateSecrets(patch: Partial<Omit<StoredSecrets, 'lanPasscodeHash'>> & { lanPasscode?: string }): StoredSecrets {
    const next: StoredSecrets = { ...this.secrets };
    const directorPresetChanged = patch.directorProvider !== undefined && patch.directorProvider !== this.secrets.directorProvider;
    const mmPresetChanged = patch.multimodalProvider !== undefined && patch.multimodalProvider !== this.secrets.multimodalProvider;

    if (patch.directorProvider !== undefined) {
      next.directorProvider = patch.directorProvider;
      if (directorPresetChanged && patch.directorProvider === 'deepseek') {
        if (patch.directorBaseUrl === undefined) next.directorBaseUrl = 'https://api.deepseek.com/v1';
        if (patch.directorModel === undefined) next.directorModel = 'deepseek-chat';
      }
    }
    if (patch.directorApiKey !== undefined && patch.directorApiKey.trim() !== '') {
      const trimmed = patch.directorApiKey.trim();
      if (trimmed !== this.secrets.directorApiKey) {
        next.directorApiKey = trimmed;
        next.directorVerified = false;
      }
    }
    if (patch.directorBaseUrl !== undefined) next.directorBaseUrl = patch.directorBaseUrl.trim();
    if (patch.directorModel !== undefined) next.directorModel = patch.directorModel.trim();
    if (patch.directorVerified !== undefined) next.directorVerified = patch.directorVerified;

    if (patch.multimodalProvider !== undefined) {
      next.multimodalProvider = patch.multimodalProvider;
      if (mmPresetChanged && patch.multimodalProvider === 'dashscope') {
        if (patch.multimodalBaseUrl === undefined) next.multimodalBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
        if (patch.multimodalAsrModel === undefined) next.multimodalAsrModel = 'qwen3-asr-flash';
        if (patch.multimodalVlModel === undefined) next.multimodalVlModel = 'qwen-vl-max';
      } else if (mmPresetChanged && patch.multimodalProvider === 'doubao') {
        if (patch.multimodalBaseUrl === undefined) next.multimodalBaseUrl = 'https://ark.cn-beijing.volces.com/api/v3';
        if (patch.multimodalAsrModel === undefined) next.multimodalAsrModel = 'doubao-asr';
        if (patch.multimodalVlModel === undefined) next.multimodalVlModel = 'doubao-1-5-vision-pro-32k-250115';
      }
    }
    if (patch.multimodalApiKey !== undefined && patch.multimodalApiKey.trim() !== '') {
      const trimmed = patch.multimodalApiKey.trim();
      if (trimmed !== this.secrets.multimodalApiKey) {
        next.multimodalApiKey = trimmed;
        next.multimodalVerified = false;
      }
    }
    if (patch.multimodalBaseUrl !== undefined) next.multimodalBaseUrl = patch.multimodalBaseUrl.trim();
    if (patch.multimodalAsrModel !== undefined) next.multimodalAsrModel = patch.multimodalAsrModel.trim();
    if (patch.multimodalVlModel !== undefined) next.multimodalVlModel = patch.multimodalVlModel.trim();
    if (patch.multimodalVerified !== undefined) next.multimodalVerified = patch.multimodalVerified;

    if (patch.localAsrFallback !== undefined) next.localAsrFallback = patch.localAsrFallback;
    if (patch.costAlertThresholdCny !== undefined && Number.isFinite(patch.costAlertThresholdCny) && patch.costAlertThresholdCny > 0) {
      next.costAlertThresholdCny = patch.costAlertThresholdCny;
    }
    if (patch.lanPasscode !== undefined && patch.lanPasscode.trim() !== '') {
      next.lanPasscodeHash = hashPasscode(patch.lanPasscode.trim());
    }
    if (patch.lanEnabled !== undefined) {
      next.lanEnabled = patch.lanEnabled;
    }
    if (patch.jianyingDraftDir !== undefined) {
      next.jianyingDraftDir = patch.jianyingDraftDir.trim();
    }

    this.secrets = next;
    this.writeSecretsFile(next);
    return this.getSecrets();
  }

  switchDataDir(newDir: string): void {
    const resolved = path.resolve(newDir);
    ensureDataDirLayout(resolved);
    this.dataDir = resolved;
    this.secrets = this.loadSecrets();
  }

  verifyLanPasscode(input: string): boolean {
    if (!this.secrets.lanPasscodeHash) return false;
    return verifyPasscode(input, this.secrets.lanPasscodeHash);
  }

  getLanUrls(): string[] {
    const urls: string[] = [];
    const nets = os.networkInterfaces();
    for (const ifaceList of Object.values(nets)) {
      if (!ifaceList) continue;
      for (const iface of ifaceList) {
        if (iface.family === 'IPv4' && !iface.internal) {
          urls.push(`http://${iface.address}:${this.port}`);
        }
      }
    }
    return urls;
  }

  toSafeView(): SafeSettingsView {
    const s = this.secrets;
    const platform = process.platform;
    return {
      dataDir: this.dataDir,
      directorProvider: s.directorProvider,
      directorKeyMasked: maskSecret(s.directorApiKey),
      directorKeyConfigured: s.directorApiKey.length > 0,
      directorBaseUrl: s.directorBaseUrl,
      directorModel: s.directorModel,
      multimodalProvider: s.multimodalProvider,
      multimodalKeyMasked: maskSecret(s.multimodalApiKey),
      multimodalKeyConfigured: s.multimodalApiKey.length > 0,
      multimodalBaseUrl: s.multimodalBaseUrl,
      multimodalAsrModel: s.multimodalAsrModel,
      multimodalVlModel: s.multimodalVlModel,
      localAsrFallback: s.localAsrFallback,
      costAlertThresholdCny: s.costAlertThresholdCny,
      lanEnabled: s.lanEnabled,
      lanPasscodeConfigured: s.lanPasscodeHash.length > 0,
      lanAccessUrls: this.getLanUrls(),
      jianyingDraftDir: s.jianyingDraftDir,
      hostPlatform: platform,
      isMacOrWin: platform === 'darwin' || platform === 'win32',
      directorVerified: s.directorVerified,
      multimodalVerified: s.multimodalVerified,
    };
  }
}

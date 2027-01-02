import fs from 'node:fs';
import OpenAI from 'openai';
import { z } from 'zod';
import type { StoredSecrets } from '../config.js';
import { redactSecrets } from '../security.js';

export interface CostEstimate {
  assetCount: number;
  totalDurationSec: number;
  estimatedCostCny: number;
  isCustomPricing: boolean;
  requiresConfirmation: boolean;
  reason: string;
}

/**
 * Built-in public reference pricing (CNY):
 * ASR ~ 0.015 CNY/min, Vision keyframe ~ 0.012 CNY/frame (~1 frame per 5s).
 */
export function estimateIndexingCost(
  assets: Array<{ durationMs: number; qualityFlag: string; indexStatus: string }>,
  secrets: StoredSecrets,
): CostEstimate {
  const pending = assets.filter((a) => a.indexStatus !== 'done' && a.qualityFlag === 'ok');
  const totalDurationSec = pending.reduce((sum, a) => sum + a.durationMs / 1000, 0);
  const isCustomPricing = secrets.multimodalProvider === 'custom' || secrets.localAsrFallback;

  let estimatedCostCny = 0;
  if (!isCustomPricing) {
    const minutes = totalDurationSec / 60;
    const keyframes = Math.max(pending.length, Math.ceil(totalDurationSec / 5));
    estimatedCostCny = Number((minutes * 0.015 + keyframes * 0.012).toFixed(2));
  }

  const exceedsDuration = totalDurationSec > 3 * 3600;
  const exceedsCost = !isCustomPricing && estimatedCostCny > secrets.costAlertThresholdCny;
  const requiresConfirmation = exceedsDuration || exceedsCost;

  let reason = '';
  if (exceedsDuration) {
    reason = `待建库素材总时长 ${(totalDurationSec / 3600).toFixed(1)} 小时，超过 3 小时熔断阈值`;
  } else if (exceedsCost) {
    reason = `预估费用 ¥${estimatedCostCny.toFixed(2)}，超过单次提醒阈值 ¥${secrets.costAlertThresholdCny}`;
  }

  return {
    assetCount: pending.length,
    totalDurationSec,
    estimatedCostCny,
    isCustomPricing,
    requiresConfirmation,
    reason,
  };
}

export class AiApiError extends Error {
  readonly statusCode: number;
  readonly serviceName: string;
  constructor(serviceName: string, statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.serviceName = serviceName;
  }
}

function createOpenAIClient(apiKey: string, baseURL: string): OpenAI {
  return new OpenAI({
    apiKey,
    baseURL,
    timeout: 120000,
    maxRetries: 0,
  });
}

function classifyError(serviceName: string, err: unknown, rawSecrets: string[]): AiApiError {
  const status = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: unknown }).status) : 500;
  const rawMsg = err instanceof Error ? err.message : String(err);
  const safeMsg = redactSecrets(rawMsg, rawSecrets);
  if (status === 401 || status === 403) {
    return new AiApiError(serviceName, 401, `${serviceName} 鉴权失败（API Key 无效或已过期），请到「连接与目录设置」更换并测通。`);
  }
  if (status === 429) {
    return new AiApiError(serviceName, 429, `${serviceName} 触发限流或余额不足，已暂停剩余队列，请检查额度后重试。`);
  }
  return new AiApiError(serviceName, status || 500, `${serviceName} 调用异常：${safeMsg}`);
}

export async function testDirectorConnection(secrets: StoredSecrets): Promise<{ ok: boolean; message: string }> {
  if (!secrets.directorApiKey) {
    return { ok: false, message: '请先填入 AI 导演 API Key' };
  }
  try {
    const client = createOpenAIClient(secrets.directorApiKey, secrets.directorBaseUrl);
    const res = await client.chat.completions.create({
      model: secrets.directorModel || 'deepseek-chat',
      messages: [{ role: 'user', content: '回复OK' }],
      max_tokens: 8,
    });
    const txt = res.choices[0]?.message?.content ?? '';
    return { ok: true, message: `已测通 · ${secrets.directorProvider === 'deepseek' ? 'DeepSeek' : '自定义导演模型'}正常可用${txt ? '' : ''}` };
  } catch (err) {
    const ae = classifyError('AI 导演模型', err, [secrets.directorApiKey]);
    return { ok: false, message: ae.message };
  }
}

export async function testMultimodalConnection(
  secrets: StoredSecrets,
): Promise<{ ok: boolean; message: string; resolvedModel?: string }> {
  if (!secrets.multimodalApiKey) {
    return { ok: false, message: '请先填入多模态听看 API Key' };
  }
  if (
    secrets.multimodalApiKey.startsWith('sk-ws-') &&
    secrets.multimodalBaseUrl.includes('dashscope.aliyuncs.com')
  ) {
    return {
      ok: false,
      message: '检测到新版百炼空间密钥（sk-ws- 开头），请把百炼弹窗里的「OpenAI 兼容地址」粘进下方地址框后再测通。',
    };
  }

  const client = createOpenAIClient(secrets.multimodalApiKey, secrets.multimodalBaseUrl);
  const candidates = secrets.multimodalProvider === 'dashscope'
    ? Array.from(new Set([
        secrets.multimodalVlModel && secrets.multimodalVlModel !== 'qwen-vl-max-latest'
          ? secrets.multimodalVlModel
          : 'qwen-vl-max',
        'qwen-vl-max',
        'qwen3-vl-plus',
        'qwen-vl-plus',
      ]))
    : [secrets.multimodalVlModel || 'qwen-vl-max'];

  let lastErr: unknown = null;
  for (const model of candidates) {
    try {
      await client.chat.completions.create({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 8,
      });
      return {
        ok: true,
        resolvedModel: model,
        message: `已测通 · ${secrets.multimodalProvider === 'dashscope' ? `阿里云百炼（${model}）` : secrets.multimodalProvider === 'doubao' ? '火山引擎豆包' : '自定义多模态'}正常可用`,
      };
    } catch (err) {
      lastErr = err;
      const status = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: unknown }).status) : 500;
      if (status === 401 || status === 403 || status === 429) {
        break;
      }
    }
  }
  const ae = classifyError('多模态听看服务', lastErr, [secrets.multimodalApiKey]);
  return { ok: false, message: ae.message };
}

export interface AsrSegmentResult {
  startMs: number;
  endMs: number;
  text: string;
  words: Array<{ word: string; startMs: number; endMs: number }>;
  isSilence: boolean;
}

function splitTranscriptIntoTimedSegments(fullText: string, durationMs: number): AsrSegmentResult[] {
  const cleaned = fullText.trim();
  if (!cleaned) return [];
  const rawParts = cleaned.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean);
  const parts = rawParts.length > 0 ? rawParts : [cleaned];
  const totalChars = Math.max(1, parts.reduce((sum, s) => sum + s.length, 0));
  const out: AsrSegmentResult[] = [];
  let cursorMs = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const shareMs = i === parts.length - 1
      ? Math.max(300, durationMs - cursorMs)
      : Math.max(300, Math.round((p.length / totalChars) * durationMs));
    const endMs = Math.min(durationMs, cursorMs + shareMs);
    out.push({ startMs: cursorMs, endMs: Math.max(cursorMs + 200, endMs), text: p, words: [], isSilence: false });
    cursorMs = endMs;
  }
  return out;
}

/**
 * Direct binary/base64 audio ASR (no external OSS or public URL required!).
 * Automatically adapts to Alibaba Bailian official compatible-mode `chat.completions` (`input_audio` + `qwen3-asr-flash`)
 * as well as standard OpenAI `/audio/transcriptions` multipart endpoints.
 */
export async function transcribeAudioDirect(
  audioPath: string,
  durationMs: number,
  secrets: StoredSecrets,
): Promise<AsrSegmentResult[]> {
  if (!secrets.multimodalApiKey) {
    throw new AiApiError('语音转写服务', 401, '未配置多模态 API Key');
  }
  const client = createOpenAIClient(secrets.multimodalApiKey, secrets.multimodalBaseUrl);
  const isAliyunBailian =
    secrets.multimodalBaseUrl.includes('aliyuncs.com') ||
    secrets.multimodalApiKey.startsWith('sk-ws-');

  try {
    if (isAliyunBailian) {
      const rawBuf = fs.readFileSync(audioPath);
      // Bailian direct base64 payload limit is ~10MB; cap raw buffer at 7.2MB (~40 min @ 24kbps mono)
      const safeBuf = rawBuf.length > 7_200_000 ? rawBuf.subarray(0, 7_200_000) : rawBuf;
      const b64 = safeBuf.toString('base64');
      const dataUri = `data:audio/mpeg;base64,${b64}`;
      const asrCandidates = Array.from(new Set([
        secrets.multimodalAsrModel && secrets.multimodalAsrModel !== 'paraformer-v2'
          ? secrets.multimodalAsrModel
          : 'qwen3-asr-flash',
        'qwen3-asr-flash',
        'qwen-audio-asr-latest',
      ]));

      let lastErr: unknown = null;
      for (const asrModel of asrCandidates) {
        try {
          const res = await client.chat.completions.create({
            model: asrModel,
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'input_audio',
                    input_audio: { data: dataUri },
                  },
                ] as unknown as string,
              },
            ],
            stream: false,
          });
          const text = (res.choices[0]?.message?.content ?? '').trim();
          return splitTranscriptIntoTimedSegments(text, durationMs);
        } catch (err) {
          lastErr = err;
          const status = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: unknown }).status) : 500;
          if (status === 401 || status === 403 || status === 429) {
            throw err;
          }
        }
      }
      throw lastErr;
    }

    const res = await client.audio.transcriptions.create({
      file: fs.createReadStream(audioPath),
      model: secrets.multimodalAsrModel || 'qwen3-asr-flash',
      response_format: 'verbose_json',
    } as Parameters<typeof client.audio.transcriptions.create>[0]);

    const parsed = res as unknown as {
      text?: string;
      segments?: Array<{ start?: number; end?: number; text?: string; words?: Array<{ word?: string; start?: number; end?: number }> }>;
      words?: Array<{ word?: string; start?: number; end?: number }>;
    };

    const rawSegments = parsed.segments ?? [];
    if (rawSegments.length === 0) {
      const fullText = (parsed.text ?? '').trim();
      if (!fullText) return [];
      return [{
        startMs: 0,
        endMs: durationMs,
        text: fullText,
        words: (parsed.words ?? []).map((w) => ({
          word: String(w.word ?? ''),
          startMs: Math.round(Number(w.start ?? 0) * 1000),
          endMs: Math.round(Number(w.end ?? 0) * 1000),
        })),
        isSilence: false,
      }];
    }

    const out: AsrSegmentResult[] = [];
    let prevEndMs = 0;
    for (const seg of rawSegments) {
      const startMs = Math.max(0, Math.round(Number(seg.start ?? 0) * 1000));
      const endMs = Math.max(startMs + 200, Math.round(Number(seg.end ?? (startMs / 1000 + 2)) * 1000));
      if (startMs - prevEndMs > 1500) {
        out.push({ startMs: prevEndMs, endMs: startMs, text: '', words: [], isSilence: true });
      }
      const words = (seg.words ?? []).map((w) => ({
        word: String(w.word ?? ''),
        startMs: Math.round(Number(w.start ?? startMs / 1000) * 1000),
        endMs: Math.round(Number(w.end ?? endMs / 1000) * 1000),
      }));
      out.push({ startMs, endMs, text: String(seg.text ?? '').trim(), words, isSilence: false });
      prevEndMs = endMs;
    }
    return out;
  } catch (err) {
    throw classifyError('语音转写服务', err, [secrets.multimodalApiKey]);
  }
}

const VisualTagSchema = z.object({
  description: z.string().default('旅拍画面'),
  sceneType: z.string().default('风景'),
  subject: z.string().default('旅途见闻'),
  aestheticTier: z.enum(['high', 'mid', 'low']).default('mid'),
  hasFace: z.boolean().default(false),
  faceCenterX: z.number().min(0).max(1).default(0.5),
  faceCenterY: z.number().min(0).max(1).default(0.45),
});

export type VisualTagResult = z.infer<typeof VisualTagSchema>;

export interface MultiFrameInput {
  startMs: number;
  endMs: number;
  sampleMs: number;
  jpgPath: string;
  keyframeRelPath: string;
}

export interface MultiFrameSegmentTag extends VisualTagResult {
  startMs: number;
  endMs: number;
  keyframeRelPath: string;
}

/**
 * Dense multi-frame video understanding in ONE batched VL request (3-8 frames per clip).
 * Gives the AI Director exact per-timestamp action highlights, framing stability & subject info
 * instead of guessing from a single mid-point thumbnail.
 */
export async function analyzeMultiKeyframesBase64(
  frames: MultiFrameInput[],
  filename: string,
  secrets: StoredSecrets,
): Promise<MultiFrameSegmentTag[]> {
  if (frames.length === 0) return [];
  if (frames.length === 1) {
    const f = frames[0]!;
    const one = await analyzeKeyframeBase64(f.jpgPath, filename, secrets);
    return [{ ...one, startMs: f.startMs, endMs: f.endMs, keyframeRelPath: f.keyframeRelPath }];
  }
  if (!secrets.multimodalApiKey) {
    throw new AiApiError('视觉打标服务', 401, '未配置多模态 API Key');
  }

  const client = createOpenAIClient(secrets.multimodalApiKey, secrets.multimodalBaseUrl);
  const contentParts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
    {
      type: 'text',
      text: `你正在为 B 站高品质旅拍/纪录片做密集场记分析。以下 ${frames.length} 张图按时间顺序来自同一条视频（文件名：${filename}），时间段依次为：\n` +
        frames.map((f, idx) => `图${idx + 1}: ${(f.startMs / 1000).toFixed(1)}s-${(f.endMs / 1000).toFixed(1)}s`).join('；') +
        `\n请逐图分析画面景别、主体动作、稳度与精彩程度，严格返回 JSON 数组（长度必须为 ${frames.length}）：` +
        `[{"description":"30字内具体中文场记，写清景别/动作/亮点/是否晃动","sceneType":"风景/动物/人物/街景/美食/交通","subject":"核心主体","aestheticTier":"high|mid|low","hasFace":true|false,"faceCenterX":0.5,"faceCenterY":0.45}]`,
    },
  ];

  for (const f of frames) {
    const b64 = fs.readFileSync(f.jpgPath).toString('base64');
    contentParts.push({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${b64}` },
    });
  }

  try {
    const res = await client.chat.completions.create({
      model: secrets.multimodalVlModel || 'qwen-vl-max',
      messages: [{ role: 'user', content: contentParts as unknown as string }],
      max_tokens: 900,
    });
    const text = res.choices[0]?.message?.content ?? '[]';
    const arrMatch = text.match(/\[[\s\S]*\]/);
    const parsedArr = JSON.parse(arrMatch ? arrMatch[0] : '[]') as unknown[];
    if (!Array.isArray(parsedArr) || parsedArr.length === 0) {
      throw new Error('empty_array');
    }
    return frames.map((f, idx) => {
      const rawItem = parsedArr[idx] ?? parsedArr[0] ?? {};
      const parsed = VisualTagSchema.safeParse(rawItem);
      const val = parsed.success ? parsed.data : VisualTagSchema.parse({});
      return {
        ...val,
        startMs: f.startMs,
        endMs: f.endMs,
        keyframeRelPath: f.keyframeRelPath,
      };
    });
  } catch (err) {
    if (err instanceof Error && err.message !== 'empty_array') {
      const status = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: unknown }).status) : 500;
      if (status === 401 || status === 403 || status === 429) {
        throw classifyError('视觉打标服务', err, [secrets.multimodalApiKey]);
      }
    }
    // Graceful fallback: analyze middle frame if batched multi-image call returned unparseable output
    const mid = frames[Math.floor(frames.length / 2)]!;
    const fallbackTag = await analyzeKeyframeBase64(mid.jpgPath, filename, secrets);
    return frames.map((f) => ({
      ...fallbackTag,
      startMs: f.startMs,
      endMs: f.endMs,
      keyframeRelPath: f.keyframeRelPath,
    }));
  }
}

export async function analyzeKeyframeBase64(
  jpgPath: string,
  filename: string,
  secrets: StoredSecrets,
): Promise<VisualTagResult> {
  if (!secrets.multimodalApiKey) {
    throw new AiApiError('视觉打标服务', 401, '未配置多模态 API Key');
  }
  const b64 = fs.readFileSync(jpgPath).toString('base64');
  const client = createOpenAIClient(secrets.multimodalApiKey, secrets.multimodalBaseUrl);
  try {
    const res = await client.chat.completions.create({
      model: secrets.multimodalVlModel || 'qwen-vl-max',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `请分析这张旅拍视频关键帧（文件名：${filename}），仅返回合法 JSON：{"description":"20字内中文画面描述","sceneType":"风景/美食/人物/街景/交通","subject":"核心主体","aestheticTier":"high|mid|low","hasFace":true|false,"faceCenterX":0.0到1.0,"faceCenterY":0.0到1.0}`,
            },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${b64}` },
            },
          ],
        },
      ],
      max_tokens: 240,
    });
    const text = res.choices[0]?.message?.content ?? '{}';
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : '{}') as unknown;
    return VisualTagSchema.parse(parsed);
  } catch (err) {
    if (err instanceof z.ZodError) {
      return VisualTagSchema.parse({});
    }
    throw classifyError('视觉打标服务', err, [secrets.multimodalApiKey]);
  }
}

const LocateSubjectSchema = z.object({
  found: z.boolean().default(false),
  x: z.number().min(0.08).max(0.92).default(0.5),
  y: z.number().min(0.14).max(0.76).default(0.45),
});

/**
 * On-demand single-keyframe grounding via Alibaba Bailian VL model (~1000 tokens per call, cached on clip).
 * Used only when the user explicitly asks to point out an animal/object/person in the frame.
 */
export async function locateSubjectInKeyframe(
  jpgPath: string,
  targetQuery: string,
  secrets: StoredSecrets,
): Promise<{ found: boolean; x: number; y: number }> {
  if (!secrets.multimodalApiKey || !fs.existsSync(jpgPath)) {
    return { found: false, x: 0.5, y: 0.45 };
  }
  const b64 = fs.readFileSync(jpgPath).toString('base64');
  const client = createOpenAIClient(secrets.multimodalApiKey, secrets.multimodalBaseUrl);
  try {
    const res = await client.chat.completions.create({
      model: secrets.multimodalVlModel || 'qwen-vl-max',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `请在这张旅拍画面中找出「${targetQuery}」的中心位置。仅返回合法 JSON：{"found":true或false,"x":0.08到0.92的小数,"y":0.14到0.76的小数}（x=0最左、1最右；y=0最上、1最下）。`,
            },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${b64}` },
            },
          ],
        },
      ],
      max_tokens: 96,
    });
    const text = res.choices[0]?.message?.content ?? '{}';
    const match = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : '{}') as Record<string, unknown>;
    const rawX = Number(parsed.x);
    const rawY = Number(parsed.y);
    return LocateSubjectSchema.parse({
      found: Boolean(parsed.found),
      x: Number.isFinite(rawX) ? Math.min(0.92, Math.max(0.08, rawX)) : 0.5,
      y: Number.isFinite(rawY) ? Math.min(0.76, Math.max(0.14, rawY)) : 0.45,
    });
  } catch {
    return { found: false, x: 0.5, y: 0.45 };
  }
}

export async function callDirectorLlmJson(
  systemPrompt: string,
  userPrompt: string,
  secrets: StoredSecrets,
): Promise<string> {
  if (!secrets.directorApiKey) {
    throw new AiApiError('AI 导演模型', 401, '未配置 AI 导演 API Key');
  }
  const client = createOpenAIClient(secrets.directorApiKey, secrets.directorBaseUrl);
  try {
    const res = await client.chat.completions.create({
      model: secrets.directorModel || 'deepseek-chat',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.4,
      max_tokens: 4096,
    });
    return res.choices[0]?.message?.content ?? '';
  } catch (err) {
    throw classifyError('AI 导演模型', err, [secrets.directorApiKey]);
  }
}

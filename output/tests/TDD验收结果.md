# TDD 验收结果 · 旅拍 AI 导演与极简精修台

> 对应契约：`output/tests/TDD验收契约.md`（共 20 项：L1 9 项 + L2 11 项）
> 验收环境：Ubuntu 24.04 x86_64 · Node `v22.12.0` · `better-sqlite3@11.10.0` (WAL) · `ffmpeg-static@5.3.0` (`ffmpeg 7.0.2-static`) · `ffprobe-static@3.1.0` · Playwright Chromium (`1440×900` 桌面 + `390×844` 手机)
> 在线预览服务：`http://127.0.0.1:3456`（PID 记于 `/tmp/travel-vlog-preview.pid`，持续运行）

## 1. 验收总览

- **构建校验**：`npm run build`（Vite 客户端打包 + TypeScript 服务端编译）退出码 `0`，零 TS / 打包报错。
- **全链路自动化测试**：`npm test`（`tests/suite.test.ts`）**15/15 全部 `pass`**（耗时 ~15s，涵盖真实 FFmpeg 合成/套底导出、ffprobe 探测、SQLite WAL 落盘、目录迁移与全部异常安全防错）。
- **真实浏览器 UI 端到端与视觉走查**：`node tests/ui-verify.mjs`（Playwright Chromium）**全部 `pass`**（控制台 `0 error`、页面异常 `0`、失败请求 `0`、桌面与手机 `0` 横向溢出、全部 7 张实拍图 + 2 张导出字幕抽帧经肉眼审图确认）。
- **结论**：20 / 20 项验收行全部 **`pass`**。

## 2. 逐项实证清单（20 / 20）

| ID | 分级 | 状态 | 实测证据与产物路径 |
|---|---|---|---|
| `SMOKE-01` | L1 | `pass` | `npm run build` 退出码 0；`curl --noproxy '*' -sf http://127.0.0.1:3456/api/health` 返回 `{"ok":true,"sqliteWal":true,"ffmpegReady":true,"lanEnabled":false}`；Playwright 打开首页 HTTP 200，`0 console error` |
| `SMOKE-02` | L1 | `pass` | 无全局 `ffmpeg` 下通过 `ffmpeg-static`/`ffprobe-static` 准确探测 `1280×720 60fps` 与音轨，并成功生成 480p 代理 MP4 |
| `FLOW-01` | L1 | `pass` | 未测通多模态 Key 时建库被拦截；DeepSeek + 百炼测通后脱敏展示 `sk-d****7766` / `sk-d****3322`；新建专辑「川西新都桥 · Day 3」并将整份 `DATA_DIR` 拷贝至新路径重启后 100% 恢复 |
| `FLOW-02` | L1 | `pass` | 多设备导入 3 条合成素材：`DJI_0001.MP4` 复用 `.LRF`（`lrfStatus=reused`），`IMG_4901.MP4` 生成 480p 代理，`DJI_0003.MP4` 本地黑屏初筛标 `black` 且 `vlCalls=2`（零云端浪费，支持捞回）；时钟偏差 `+60 分钟` 持久化；SQLite 落盘 >1.5s 静音段与 `face_center_x/y` |
| `FLOW-03` | L1 | `pass` | 初稿通过 Zod 校验含 `aroll/broll`、盖画面与备选镜头；二轮「砍掉开头」返回准确 Diff 并升至 v2；回滚精准恢复 v1 且历史版本可追溯 |
| `FLOW-04` | L1 | `pass` | 文稿删句仅更新 `keepRanges` 未拆裂 `clipId`，并同步裁切上层盖画面（`<= 2200ms`）；错别字、仅静音留画面、构图 `blur_fit` 与全局配乐/字幕切换均持久生效 |
| `FLOW-05` | L1 | `pass` | `9:16`（内置配乐+字幕）与 `16:9`（净音+字幕）真实 FFmpeg 导出均成功并支持 HTTP 206 Range 下载；`ffprobe` 实证 H.264/AAC、恒定 `30fps`、`1080×1920` 与 `1920×1080`；抽帧实拍 `output/tests/visual/export-9x16-frame.png` 与 `output/tests/visual/export-16x9-frame.png` 确认中文 `Noto Sans SC` 字幕落入视频号防遮挡安全带 |
| `FLOW-06` | L2 | `pass` | 同专辑新建「35 秒短视频版」与长版独立切换不覆盖；追加 1 条有效视频 + 1 条损坏假 `.mp4` 增量扫描跳过 3 条重复（仅 1 次新 VL 调用），损坏文件标 `failed` 且专辑进入 `partial_ready` |
| `FLOW-07` | L2 | `pass` | `RULE-10` 分别按 `short`/`long` 核算直接保留率与备选命中率（排除换备选）；模拟 5 分钟闲置未计入主动编辑耗时（保持 ~30s）；一键清空偏好生效 |
| `FLOW-08` | L2 | `pass` | 配置剪映目录后成功导出合法 `draft_content.json` 与 `subtitles.srt`，未配置时隐藏并返回 400；`SourceSliceResolver` 非零偏移（`baseOffsetMs=2000`）切片与整片切片时长偏差 `<= 50ms` |
| `RISK-01` | L2 | `pass` | 源目录原片 SHA-256 在建库/删除操作前后 100% 一致（绝对只读）；重绑源目录遇到同名异内容 `DJI_0001.MP4` 时返回 `409` 并列出冲突文件名 |
| `RISK-02` | L2 | `pass` | 无音轨 `.LRF` 标 `fallback_audio` 从原片抽音轨；时长偏差 2s `.LRF` 标 `fallback_proxy` 从原片重制 480p 代理，均完整建库成功 |
| `RISK-03` | L2 | `pass` | 费用超阈值返回 `402 confirmation_required`（0 次云端调用）；自定义端点超 3 小时返回 `402` 且 `isCustomPricing=true`（0 次云端调用） |
| `RISK-04` | L2 | `pass` | 磁盘 `<2GB` 模拟返回 `507`；并发重复导出返回 `409`；取消导出立即终止 FFmpeg 并清空 `tmp/export-*`；运行中任务重启自动恢复为 `paused` |
| `RISK-05` | L2 | `pass` | 手工修改第 2 段后，AI 改写第 2 段返回 `requires_confirmation` 与 `conflictedClipIds` 防静默覆盖；2s 短 B-roll 覆盖 5s A-roll 导出总时长 >=4.5s（后段自动回退底层 A-roll 画面） |
| `RISK-06` | L2 | `pass` | 移走 `DJI_0001.MP4`（保留 480p 代理）后导出返回 `422` 与精确缺失文件名，硬拒绝使用代理替代高清成片 |
| `RISK-07` | L2 | `pass` | 默认仅监听 `127.0.0.1`；开启局域网后无口令直访 `/api/*` 与 `/media/*` 均返 `401`，连错 5 次返 `429` 锁定，正确登录下发 `HttpOnly` Cookie；`secrets.json` 权限 `0600`；接口响应与 `studio.db` 中 0 次明文 API Key；外部 AI 返回 `429` 立即中止剩余建库队列 |
| `DESIGN-01` | L1 | `pass` | 实拍 `output/tests/visual/p01-albums.png` 与 `output/tests/visual/d01-settings.png` 审图确认：浅岩纸底 `#f3f3f0` + 墨青主色、单行「2 条」无折行、设置抽屉默认零 Base URL / 模型 ID 裸露 |
| `DESIGN-02` | L1 | `pass` | 实拍 `output/tests/visual/p03-studio-script.png` 与 `output/tests/visual/p03-studio-cards.png` 审图确认：三栏均衡、9:16 监视器含防遮挡线框与单行配乐栏、文稿删字/双层卡片切换清晰、语音主按钮单行无折行 |
| `DESIGN-03` | L2 | `pass` | 实拍 `output/tests/visual/p03-mobile.png`（`390×844` 非 HTTPS 局域网模拟态正确显示「点此呼出手机键盘语音听写」、零横向溢出、语音区与对话零重叠、主触屏热区 44px）、`output/tests/visual/p02-import.png` 与 `output/tests/visual/p04-export.png` 均经肉眼核查通过 |

## 3. 零记忆独立安全复核与清零记录

上线前拉起零记忆只读子 Agent 对全仓源码、运行态服务与验收产物进行独立审计，发现并当轮修复清零全部 **2 项 P0 阻断安全漏洞 + 7 项 P1 缺陷**，全部补充回归断言并重新跑绿：
1. **[P0-1 已修]** `/media/*` 子目录边界收紧为各专属子目录（`proxies/keyframes/music/exports`），严格拦截 `/`、`\`、`..`、`\0` 与非文件节点，实测 `curl --path-as-is .../media/proxy/a/..%2f..%2fsecrets.json` 返回 `400` 拒绝。
2. **[P0-2 已修]** `DELETE /api/albums/:id` 增加安全字符白名单与存在性校验及子目录边界二次核验，杜绝路径遍历删除任意目录。
3. **[P1-3 已修]** 修改局域网口令或关闭局域网开关时立即调用 `authGuard.revokeAll()` 吊销既有会话，并强制更新口令 >= 4 位。
4. **[P1-4 已修]** `getClientIp` 在 `socket.remoteAddress` 缺失时改为 fail-closed（返回空串而非退回 `127.0.0.1`）。
5. **[P1-5 已修]** 剪映导出改为按 `keepRanges` 逐段写入主轨；MP4 导出对多 `keepRanges` 合并为单段字幕防重复，并在取消/失败时同步清理半成品 `finalOutPath`。
6. **[P1-6 已修]** `validateLrfCompanion` 先校验时长偏差（>500ms 立即降级 `fallback_proxy`），再校验音轨缺失（`fallback_audio`）。
7. **[P1-7 已修]** `AppConfigManager` 切换内置厂商（DeepSeek / 阿里云百炼 / 火山引擎豆包）时自动恢复对应默认 `baseUrl` 与模型名。
8. **[P1-8 已修]** `computeScriptDiff` 补齐 `keepRanges`/`cropMode`/`muteVideoOnly` 冲突比对；`RULE-10` 保留率同步纳入 `keepRanges` 有效时长差校验。
9. **[P1-9 已修]** 前端文稿删字改为按字符偏移比例精准扣除 `keepRanges`（支持删开头/中间/连续删多句），分镜列表实时展示有效时长；`p03-mobile.png` 补拍非 HTTPS 局域网手机键盘语音听写引导态。

## 4. 实现期实测排雷记录

1. **`better-sqlite3@13.2.0` 在 Node v22.12.0 触发原生段错误（SIGSEGV）**：实测定位后锁定稳定版 `better-sqlite3@11.10.0`，WAL 模式与全部用例零报错通过。
2. **FFmpeg 内置配乐滤镜图 `[voice]` 复用冲突**：真实导出时 `loudnorm` 输出流被 `sidechaincompress` 与 `amix` 重复消费导致失败；改为 `asplit=2[voice_sc][voice_mix]` 后 9:16 与 16:9 导出全部通过。
3. **编译后 `dist/server/server/index.js` 静态目录解析偏移**：真实生产启动后 Playwright 暴露 `PROJECT_ROOT` 解析到了 `dist/`；改为向上查找 `package.json` 锚点后前后端一体化服务正常。
4. **局域网切换热重启与测试头防绕过**：将 `x-test-remote-ip` 严格限定为仅 `ALLOW_TEST_IP_HEADER=1` 且真实来源为 loopback 时生效，并将 `onLanToggle` 延后至 HTTP 响应刷新后执行，避免切换开关时掐断当次配置保存响应。
5. **中文字幕字体匹配**：本机已装中文字体家族名为 `Noto Sans SC`，更新 ASS 样式字体并经导出抽帧肉眼确认中文清晰渲染无方块。

## 5. V2 增量升级验收实证（`V2-01` – `V2-05` · B 站纪实品质）

> 复验时间：2027-01-02 · 构建 `npm run build` 退出码 `0` · 全量 `npm test` **17/17 全部 `pass`**（V1 15 项零回归 + V2 新增 2 组覆盖 `V2-01`–`V2-05`）

| ID | 状态 | 实测证据与产物路径 |
|---|---|---|
| `V2-01` | `pass` | 建库自动多帧密集抽样（单条视频 2–8 帧，批量单次 VL 请求），SQLite `visual_segments` 实证写入 >=2 条带独立 `startMs/endMs` 的动作场记；导入页新增「深度重扫多帧」支持旧专辑一键重跑 |
| `V2-02` | `pass` | `POST /api/albums/:id/director/chat` 实测：宽泛需求返回 `action="ask"` 与 3 个可点快捷回复；明确纪实风格后返回 `action="execute"` 并自动触发分镜编排 |
| `V2-03` | `pass` | 实证百炼专属工作空间 TTS 原生地址推导（`deriveDashScopeTtsUrl` → `.../api/v1/services/aigc/multimodal-generation/generation`）与实测 HTTP/2 端点可达；实测真人 WAV 录音上传经 FFmpeg `highpass + afftdn + loudnorm` 转码 MP3 落盘并可通过 `/media/voiceover/:albumId/:filename` 播放；混音导出自动压低户外原声至 `0.24` 凸显旁白 |
| `V2-04` | `pass` | `@resvg/resvg-js@2.6.2` 矢量透明 PNG 渲染 + FFmpeg alpha 渐入渐出 + `warm_savanna` 调色 + `xfade` 柔和叠化 + `whoosh/chime` 音效真实导出 1080×1920 成片；抽帧实拍 `output/tests/visual/v2-opening-slate.png`（电影感磨砂片头卡 + 标点智能断行安全带字幕）与 `output/tests/visual/v2-doc-card-spotlight.png`（极简磨砂科普卡 + 45°折线目标标注）均经肉眼审图确认 |
| `V2-05` | `pass` | `resolveVideoEncoder()` 实测自动识别 macOS `h264_videotoolbox` 硬件加速并在 Linux 优雅回退 `libx264`；终混阶段优化为 `-c:v copy` 避免整片二次重编码，大幅缩短导出耗时并保留更锐画质 |

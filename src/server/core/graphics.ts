import fs from 'node:fs';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import type { AspectRatio, FancyTitle, GraphicCard, SpotlightCallout } from '../../shared/schema.js';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getPreferredFontFamily(): string {
  if (process.platform === 'darwin') return 'PingFang SC, Hiragino Sans GB, Helvetica Neue, sans-serif';
  if (process.platform === 'win32') return 'Microsoft YaHei, Segoe UI, sans-serif';
  return 'Noto Sans SC, WenQuanYi Micro Hei, sans-serif';
}

function collectFontFiles(): string[] {
  const candidates = [
    // Linux user/system Noto Sans SC
    path.join(process.env.HOME || '/root', '.local/share/fonts/NotoSansSC-Bold.otf'),
    path.join(process.env.HOME || '/root', '.local/share/fonts/NotoSansSC-Regular.otf'),
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    // macOS native PingFang SC
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/STHeiti Medium.ttc',
    // Windows Microsoft YaHei
    'C:\\Windows\\Fonts\\msyh.ttc',
    'C:\\Windows\\Fonts\\msyhbd.ttc',
  ];
  return candidates.filter((p) => fs.existsSync(p));
}

function wrapLines(raw: string, maxChars: number, maxLines = 2): string[] {
  const clean = raw.replace(/\r?\n/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const punctRe = /[，。！？；、,!? ]/;
  const lines: string[] = [];
  let rest = clean;
  while (rest.length > 0 && lines.length < maxLines) {
    if (rest.length <= maxChars || lines.length === maxLines - 1) {
      lines.push(rest.slice(0, maxChars + 4).trim());
      break;
    }
    const minBreak = Math.max(4, Math.floor(maxChars * 0.45));
    const maxBreak = Math.min(maxChars, rest.length - 2);
    let breakAt = -1;
    for (let i = maxBreak; i >= minBreak; i--) {
      if (punctRe.test(rest[i]!)) {
        breakAt = i + 1;
        break;
      }
    }
    if (breakAt > 0) {
      lines.push(rest.slice(0, breakAt).replace(/[，,、\s]+$/, '').trim());
      rest = rest.slice(breakAt).trim();
    } else {
      const cut = Math.min(maxChars, Math.ceil(rest.length / (maxLines - lines.length)));
      lines.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
  }
  return lines.filter(Boolean);
}

/**
 * Renders a studio-grade B-station / documentary transparent overlay PNG (1080x1920 or 1920x1080)
 * using @resvg/resvg-js:
 * - Editorial documentary opening slates & frosted glass knowledge cards (「蕾儿乔什看世界」 aesthetic)
 * - 45-degree architectural elbow leader lines with glowing target rings for animal/subject spotlights
 * - Clean cinema-grade bottom subtitles in WeChat Channels safe zone
 */
export function renderClipOverlayPng(opts: {
  outPath: string;
  aspectRatio: AspectRatio;
  graphicCard?: GraphicCard | null;
  legacyFancyTitle?: FancyTitle | null;
  spotlights?: SpotlightCallout[];
  subtitleText?: string;
}): boolean {
  const hasCard = Boolean(opts.graphicCard?.title?.trim() || opts.legacyFancyTitle?.text?.trim());
  const hasSpots = Boolean(opts.spotlights && opts.spotlights.length > 0);
  const hasSub = Boolean(opts.subtitleText && opts.subtitleText.trim());
  if (!hasCard && !hasSpots && !hasSub) return false;

  const isPortrait = opts.aspectRatio === '9:16';
  const W = isPortrait ? 1080 : 1920;
  const H = isPortrait ? 1920 : 1080;
  const fontFamily = getPreferredFontFamily();
  const layers: string[] = [];

  // Normalize legacy fancyTitle into modern GraphicCard so nothing ever looks like a cheap box
  const card: GraphicCard | null = opts.graphicCard?.title?.trim()
    ? opts.graphicCard
    : opts.legacyFancyTitle?.text?.trim()
      ? {
          kind:
            opts.legacyFancyTitle.style === 'location_pill'
              ? 'location_bar'
              : opts.legacyFancyTitle.style === 'cinematic_top'
                ? 'opening_slate'
                : 'doc_card',
          title: opts.legacyFancyTitle.text.trim(),
          subtitle: '',
          badge: opts.legacyFancyTitle.style === 'location_pill' ? 'LOCATION' : 'FIELD NOTES',
        }
      : null;

  // 1. Editorial Graphic Card Layer
  if (card) {
    const title = escapeXml(card.title.trim().slice(0, 22));
    const subtitle = escapeXml((card.subtitle || '').trim().slice(0, 36));
    const badge = escapeXml((card.badge || '').trim().slice(0, 24));

    if (card.kind === 'opening_slate') {
      // Documentary cinema opening slate: dark top vignette + frosted editorial card backing + gold rule
      const cy = isPortrait ? 310 : 185;
      const boxW = isPortrait ? 860 : 940;
      const boxH = subtitle ? (isPortrait ? 250 : 216) : (isPortrait ? 188 : 164);
      const bx = (W - boxW) / 2;
      const by = cy - (isPortrait ? 132 : 114);
      layers.push(`
        <defs>
          <linearGradient id="topScrim" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#090d12" stop-opacity="0.72"/>
            <stop offset="65%" stop-color="#090d12" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#090d12" stop-opacity="0"/>
          </linearGradient>
        </defs>
        <rect x="0" y="0" width="${W}" height="${isPortrait ? 620 : 380}" fill="url(#topScrim)"/>
        <rect x="${bx}" y="${by}" width="${boxW}" height="${boxH}" rx="18" fill="#0c1219" fill-opacity="0.62" stroke="#e5c687" stroke-opacity="0.40" stroke-width="1.5"/>
        ${badge ? `<text x="${W / 2}" y="${cy - 80}" text-anchor="middle" font-family="${fontFamily}" font-size="${isPortrait ? 24 : 20}" font-weight="600" letter-spacing="6" fill="#e5c687">${badge}</text>` : ''}
        <line x1="${W / 2 - 52}" y1="${cy - 56}" x2="${W / 2 + 52}" y2="${cy - 56}" stroke="#e5c687" stroke-width="2" stroke-opacity="0.88"/>
        <text x="${W / 2}" y="${cy + 6}" text-anchor="middle" font-family="${fontFamily}" font-size="${isPortrait ? 62 : 56}" font-weight="700" letter-spacing="4" fill="#ffffff">${title}</text>
        ${subtitle ? `<text x="${W / 2}" y="${cy + 66}" text-anchor="middle" font-family="${fontFamily}" font-size="${isPortrait ? 28 : 25}" font-weight="400" letter-spacing="1.5" fill="#f1f5f9" fill-opacity="0.95">${subtitle}</text>` : ''}
      `);
    } else if (card.kind === 'location_bar') {
      // Minimalist documentary top-left location tag (hairline glass pill)
      const x = isPortrait ? 64 : 96;
      const y = isPortrait ? 156 : 72;
      const labelLen = card.title.trim().length + (card.badge ? card.badge.trim().length + 2 : 0);
      const pillW = Math.min(W - x * 2, Math.max(300, labelLen * 32 + 96));
      const pillH = 74;
      layers.push(`
        <rect x="${x}" y="${y}" width="${pillW}" height="${pillH}" rx="12" fill="#0d131a" fill-opacity="0.72" stroke="#ffffff" stroke-opacity="0.22" stroke-width="1.5"/>
        <circle cx="${x + 32}" cy="${y + pillH / 2}" r="6" fill="#e5c687"/>
        <circle cx="${x + 32}" cy="${y + pillH / 2}" r="12" fill="#e5c687" fill-opacity="0.22"/>
        <text x="${x + 58}" y="${y + 47}" font-family="${fontFamily}" font-size="30" font-weight="600" fill="#ffffff">${title}${badge ? `  ·  ` : ''}<tspan fill="#e5c687" font-size="24" font-weight="500">${badge}</tspan></text>
      `);
    } else if (card.kind === 'variety_pop') {
      // Modern designer punchy title (clean warm ivory/amber pill with subtle shadow, zero jagged ASS look)
      const pillW = Math.min(W - 140, Math.max(340, card.title.trim().length * 58 + 110));
      const pillH = 104;
      const px = (W - pillW) / 2;
      const py = isPortrait ? 170 : 72;
      layers.push(`
        <rect x="${px + 5}" y="${py + 7}" width="${pillW}" height="${pillH}" rx="20" fill="#0b0f14" fill-opacity="0.38"/>
        <rect x="${px}" y="${py}" width="${pillW}" height="${pillH}" rx="20" fill="#f6c945" stroke="#ffffff" stroke-width="2.5"/>
        <text x="${W / 2}" y="${py + 68}" text-anchor="middle" font-family="${fontFamily}" font-size="48" font-weight="800" fill="#17191c">${title}</text>
      `);
    } else {
      // Default 'doc_card': Frosted charcoal-glass editorial documentary knowledge card
      const cardW = isPortrait ? 860 : 760;
      const subLines = wrapLines(card.subtitle || '', isPortrait ? 20 : 22);
      const cardH = subLines.length > 0 ? (subLines.length === 2 ? 196 : 160) : 124;
      const x = isPortrait ? 72 : 96;
      const y = isPortrait ? 168 : 76;
      layers.push(`
        <rect x="${x}" y="${y}" width="${cardW}" height="${cardH}" rx="16" fill="#0d131a" fill-opacity="0.78" stroke="#ffffff" stroke-opacity="0.20" stroke-width="1.5"/>
        <rect x="${x + 24}" y="${y + 24}" width="5" height="${cardH - 48}" rx="2.5" fill="#e5c687"/>
        ${badge ? `<text x="${x + 48}" y="${y + 46}" font-family="${fontFamily}" font-size="22" font-weight="600" letter-spacing="3" fill="#e5c687">${badge}</text>` : ''}
        <text x="${x + 48}" y="${y + (badge ? 92 : 72)}" font-family="${fontFamily}" font-size="38" font-weight="700" fill="#ffffff">${title}</text>
        ${subLines.map((ln, idx) => `<text x="${x + 48}" y="${y + (badge ? 136 : 116) + idx * 36}" font-family="${fontFamily}" font-size="26" font-weight="400" fill="#cbd5e1">${escapeXml(ln)}</text>`).join('')}
      `);
    }
  }

  // 2. Architectural 45° Elbow Leader-Line Subject Spotlights (National Geographic / B-station documentary look)
  for (const sp of opts.spotlights ?? []) {
    if (!sp.label.trim()) continue;
    const px = Math.round(Math.min(0.84, Math.max(0.14, sp.x)) * W);
    const py = Math.round(Math.min(0.74, Math.max(0.24, sp.y)) * H);
    const dirRight = px < W * 0.56;
    const elbowX = dirRight ? px + 56 : px - 56;
    const elbowY = Math.max(120, py - 68);
    const labelText = escapeXml(sp.label.trim().slice(0, 16));
    const boxW = Math.max(220, sp.label.trim().length * 30 + 68);
    const boxH = 62;
    const endX = dirRight ? elbowX + 28 : elbowX - 28;
    const boxX = dirRight ? endX : Math.max(28, endX - boxW);
    const boxY = elbowY - boxH / 2;

    layers.push(`
      <circle cx="${px}" cy="${py}" r="22" fill="#e5c687" fill-opacity="0.24"/>
      <circle cx="${px}" cy="${py}" r="11" fill="#0d131a" fill-opacity="0.72" stroke="#e5c687" stroke-width="3"/>
      <circle cx="${px}" cy="${py}" r="4.5" fill="#ffffff"/>
      <polyline points="${px},${py} ${elbowX},${elbowY} ${endX},${elbowY}" fill="none" stroke="#e5c687" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="${boxX}" y="${boxY}" width="${boxW}" height="${boxH}" rx="10" fill="#0d131a" fill-opacity="0.82" stroke="#e5c687" stroke-opacity="0.65" stroke-width="1.5"/>
      <text x="${boxX + 22}" y="${boxY + 41}" font-family="${fontFamily}" font-size="28" font-weight="600" fill="#ffffff">${labelText}</text>
    `);
  }

  // 3. Cinema-Grade Clean Subtitles in WeChat Channels Safe Zone
  if (hasSub) {
    const cleanLen = opts.subtitleText!.trim().length;
    const isLongNarration = cleanLen > (isPortrait ? 34 : 50);
    const subLines = wrapLines(opts.subtitleText!, isPortrait ? (isLongNarration ? 20 : 18) : 26, isLongNarration ? 3 : 2);
    if (subLines.length > 0) {
      const subFontSize = isPortrait ? (isLongNarration ? 35 : 40) : 38;
      const lineGap = isPortrait ? (isLongNarration ? 48 : 54) : 50;
      // Portrait 9:16: keep strictly above bottom 24% WeChat bar and clear of right 15% icon stack
      const centerX = isPortrait ? Math.round(W * 0.45) : Math.round(W * 0.5);
      const baseY = isPortrait ? H - 470 - (subLines.length - 1) * lineGap : H - 125 - (subLines.length - 1) * lineGap;
      const maxLineChars = Math.max(...subLines.map((l) => l.length));
      const bgW = Math.min(isPortrait ? W - 180 : W - 240, maxLineChars * (subFontSize + 2) + 56);
      const bgH = subLines.length * lineGap + 24;
      const bgX = centerX - bgW / 2;
      const bgY = baseY - subFontSize - 6;

      layers.push(`
        <rect x="${bgX}" y="${bgY}" width="${bgW}" height="${bgH}" rx="12" fill="#0b0f14" fill-opacity="0.60"/>
        ${subLines.map((ln, idx) => `
          <text x="${centerX}" y="${baseY + idx * lineGap}" text-anchor="middle" font-family="${fontFamily}" font-size="${subFontSize}" font-weight="600" letter-spacing="1" fill="#ffffff">${escapeXml(ln)}</text>
        `).join('')}
      `);
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${layers.join('\n')}</svg>`;
  const fontFiles = collectFontFiles();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: W },
    font: {
      fontFiles,
      loadSystemFonts: true,
      defaultFontFamily: fontFamily.split(',')[0]!.trim(),
    },
  });
  const pngData = resvg.render().asPng();
  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  fs.writeFileSync(opts.outPath, pngData);
  return true;
}

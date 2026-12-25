import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const BASE_URL = process.env.PREVIEW_URL || 'http://127.0.0.1:3456';
const CHROME_PATH = '/home/t3svc/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome';
const VISUAL_DIR = path.resolve(import.meta.dirname, '..', 'output', 'tests', 'visual');
fs.mkdirSync(VISUAL_DIR, { recursive: true });

async function run() {
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  try {
    // ---- Desktop 1440x900 ----
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktopCtx.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('/media/proxy/')) {
        failedRequests.push(`${res.status()} ${res.url()}`);
      }
    });

    await page.goto(BASE_URL, { waitUntil: 'networkidle' });
    await page.waitForSelector('.album-card');

    // Verify no horizontal overflow on desktop P01
    const p01Overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(p01Overflow, false, 'P01 desktop horizontal overflow');
    await page.screenshot({ path: path.join(VISUAL_DIR, 'p01-albums.png') });

    // Open D01 Settings Drawer
    await page.getByRole('button', { name: /连接与目录设置/ }).click();
    await page.waitForSelector('.drawer');
    await page.waitForTimeout(250);
    // Verify Base URL / Model ID NOT exposed unless advanced details expanded
    const exposedAdvanced = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('.drawer input'));
      return inputs.some((el) => {
        const rect = el.getBoundingClientRect();
        const ph = (el.getAttribute('placeholder') || '') + (el.value || '');
        return rect.height > 0 && /https:\/\/api\.deepseek|qwen-vl-max/i.test(ph);
      });
    });
    assert.equal(exposedAdvanced, false, 'Base URL / model ID should be tucked inside advanced collapse');
    await page.screenshot({ path: path.join(VISUAL_DIR, 'd01-settings.png') });
    await page.locator('.drawer .icon-btn').first().click();
    await page.waitForTimeout(150);

    // Click into sample album -> P03 Director Studio (Script view)
    await page.locator('.album-card').first().click();
    await page.waitForSelector('.studio-workspace');
    await page.waitForTimeout(250);
    const p03Overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(p03Overflow, false, 'P03 desktop horizontal overflow');
    await page.screenshot({ path: path.join(VISUAL_DIR, 'p03-studio-script.png') });

    // Switch to Cards (分镜双层卡片) view
    await page.getByRole('button', { name: /分镜卡片微调/ }).click();
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(VISUAL_DIR, 'p03-studio-cards.png') });

    // Open P04 Export Modal
    await page.getByRole('button', { name: /导出成片/ }).click();
    await page.waitForSelector('.modal-box');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(VISUAL_DIR, 'p04-export.png') });
    await page.locator('.modal-box .icon-btn').first().click();
    await page.waitForTimeout(150);

    // Go to P02 Import View
    await page.getByRole('button', { name: /素材库/ }).click();
    await page.waitForSelector('.import-grid');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(VISUAL_DIR, 'p02-import.png') });

    await desktopCtx.close();

    // ---- Mobile 390x844 (P03 responsive + touch targets + non-HTTPS LAN keyboard dictation guidance) ----
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    // Emulate non-HTTPS LAN mobile browser context (isSecureContext = false) per DESIGN-03
    await mobileCtx.addInitScript(() => {
      Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    });
    const mPage = await mobileCtx.newPage();
    mPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[mobile] ${msg.text()}`);
    });
    mPage.on('pageerror', (err) => pageErrors.push(`[mobile] ${String(err)}`));

    await mPage.goto(BASE_URL, { waitUntil: 'networkidle' });
    await mPage.waitForSelector('.album-card');
    await mPage.locator('.album-card').first().click();
    await mPage.waitForSelector('.studio-workspace');
    await mPage.waitForTimeout(300);

    const mobileChecks = await mPage.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 2;
      const topBtns = Array.from(document.querySelectorAll('.topbar button'));
      const wrappedBtn = topBtns.some((b) => b.getBoundingClientRect().height > 56);
      const voiceBtn = document.querySelector('.voice-hold-btn');
      const voiceRect = voiceBtn ? voiceBtn.getBoundingClientRect() : null;
      const voiceLabel = voiceBtn?.textContent?.trim() ?? '';
      return {
        overflow,
        wrappedBtn,
        voiceHeight: voiceRect?.height ?? 0,
        voiceLabel,
      };
    });
    assert.equal(mobileChecks.overflow, false, 'P03 mobile horizontal overflow');
    assert.equal(mobileChecks.wrappedBtn, false, 'P03 mobile topbar button wrapped');
    assert.ok(mobileChecks.voiceHeight >= 44, `Expected mobile voice button >= 44px, got ${mobileChecks.voiceHeight}`);
    assert.ok(mobileChecks.voiceLabel.includes('键盘语音听写'), `Expected non-HTTPS keyboard dictation label, got ${mobileChecks.voiceLabel}`);

    await mPage.screenshot({ path: path.join(VISUAL_DIR, 'p03-mobile.png'), fullPage: false });
    await mobileCtx.close();

    assert.equal(consoleErrors.length, 0, `Console errors found: ${consoleErrors.join('; ')}`);
    assert.equal(pageErrors.length, 0, `Page errors found: ${pageErrors.join('; ')}`);
    assert.equal(failedRequests.length, 0, `Failed HTTP requests: ${failedRequests.join('; ')}`);

    console.log('UI_E2E_ALL_PASSED', {
      screenshots: fs.readdirSync(VISUAL_DIR).filter((f) => f.endsWith('.png')),
      mobileChecks,
    });
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error('UI_E2E_FAILED:', err);
  process.exit(1);
});

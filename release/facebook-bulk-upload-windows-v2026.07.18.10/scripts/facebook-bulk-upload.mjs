#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DEFAULT_BIT_API = 'http://127.0.0.1:54345';
const SECURITY_URL_RE = /\/checkpoint|\/login|captcha|two_factor|two-factor|2fa|security/i;

const args = parseArgs(process.argv.slice(2));

main().then(() => {
  process.exit(0);
}).catch(async err => {
  const message = err?.stack || err?.message || String(err);
  console.error(message);
  process.exit(err?.code === 'PAUSED_SECURITY' ? 2 : 1);
});

async function main() {
  if (args['list-browsers']) {
    const bitApiBase = args.bitApiBase || DEFAULT_BIT_API;
    const list = await listBrowsers(bitApiBase);
    for (const item of list) {
      console.log(`${item.status === 1 ? '*' : ' '} seq=${item.seq} id=${item.id} name=${item.name || ''} platform=${item.platformIcon || item.platform || ''}`);
    }
    return;
  }

  const configPath = args.config || 'config.local.json';
  const config = await readJson(configPath);
  const run = new RunLogger();
  await run.init();
  await run.log('run_started', { configPath, dryRun: Boolean(args['dry-run']) });

  const targets = normalizeTargets(config);
  const selectedTargets = config.runAllTargets || args['run-all'] ? targets : targets.slice(0, 1);

  for (const target of selectedTargets) {
    await run.log('target_started', publicTarget(target));
    try {
      await runOneTarget(config, target, run);
      await run.log('target_finished', publicTarget(target));
    } catch (err) {
      await run.log('target_failed', { ...publicTarget(target), error: err.message, code: err.code });
      throw err;
    }
  }

  await run.log('run_finished', { targetCount: selectedTargets.length });
}

async function runOneTarget(config, target, run) {
  const bitApiBase = config.bitApiBase || DEFAULT_BIT_API;
  target.browserId = await resolveBrowserId(bitApiBase, target.browserId);
  const maxVideos = Number(config.maxVideos || 5);
  const timeouts = {
    navigationMs: Number(config.timeouts?.navigationMs || 90000),
    uploadMs: Number(config.timeouts?.uploadMs || 30 * 60 * 1000)
  };

  const videos = await pickVideos(target, maxVideos);
  if (!videos.length) throw new Error(`No .mp4 files found in ${target.videoDir}`);
  await run.log('videos_selected', { count: videos.length, files: videos.map(file => path.basename(file)) });

  if (args['dry-run']) {
    await run.log('dry_run_done', { browserId: target.browserId, contentUrl: target.contentUrl });
    return;
  }

  const opened = await openBrowser(bitApiBase, target.browserId);
  await run.log('browser_opened', { seq: opened.seq, name: opened.name, http: opened.http, pid: opened.pid });

  const browser = await chromium.connectOverCDP(opened.ws);
  let context;
  let page;
  try {
    context = browser.contexts()[0] || await browser.newContext();
    await trimBusinessUploadTabs(context, null, run, target);
    target.contentUrl = buildBulkUploadComposerUrl(target.contentUrl) || target.contentUrl;
    page = await getUsablePage(context, target.contentUrl);
    page.setDefaultTimeout(30000);
    await gotoContent(page, target.contentUrl, timeouts.navigationMs, run);
    await assertNoSecurityCheckpoint(page, run, target, 'after_navigation');

    await openBulkUploadComposerDirect(page, target, run);
    await waitForBulkUploadComposer(page, run);
    await assertNoSecurityCheckpoint(page, run, target, 'after_bulk_upload_click');

    await setUploadFiles(page, videos, run);
    await waitForUploadReady(page, videos, timeouts.uploadMs, run, target);
    await assertNoSecurityCheckpoint(page, run, target, 'after_upload_wait');
    await fillReelsDescriptions(page, target.description || config.description || '', videos, run);
    await waitForCopyrightChecksReady(page, videos, timeouts.uploadMs, run, target);
    const scheduleResult = await applyPublishingSchedule(page, config.publishing, videos, run, target);
    await waitForCopyrightChecksReady(page, videos, timeouts.uploadMs, run, target);

    const autoPublishResult = await maybeAutoPublish(page, config.publishing, scheduleResult, run);
    if (!autoPublishResult.clicked) await verifyPublishNotClicked(page, run);
    await recordProcessed(target, videos, autoPublishResult.clicked ? 'auto_published' : 'uploaded_pending_manual_publish');
    if (autoPublishResult.clicked) {
      await run.log('auto_publish_clicked', {
        message: 'Publish button was clicked automatically.',
        scheduleResult,
        files: videos.map(file => path.basename(file))
      });
      await closePostPublishDialog(page, run, target);
      await closeUploadPage(page, run, target);
      await trimBusinessUploadTabs(context, null, run, target);
      await ensureFacebookKeepalivePage(context, target, run);
      return;
    }
    await run.log(scheduleResult?.requiresManualSchedule ? 'manual_schedule_required' : 'manual_publish_required', {
      message: scheduleResult?.requiresManualSchedule
        ? 'Upload appears complete, but scheduled time was not fully set. Please set schedule manually and publish.'
        : 'Upload appears complete. Publish button was not clicked.',
      scheduleResult,
      files: videos.map(file => path.basename(file))
    });

    if (config.waitForManualPublishConfirmation !== false) {
      await waitForManualConfirmation(target);
      await run.log('manual_publish_confirmed', publicTarget(target));
      await closeUploadPage(page, run, target);
      await trimBusinessUploadTabs(context, null, run, target);
      await ensureFacebookKeepalivePage(context, target, run);
    }
  } catch (err) {
    await screenshotSafe(page || context, run, target, `failure-${Date.now()}`).catch(async screenshotErr => {
      await run.log('screenshot_failed', { error: screenshotErr.message }).catch(() => {});
    });
    throw err;
  } finally {
    await run.log('cdp_session_finished', { note: 'Leaving BitBrowser window open' }).catch(() => {});
  }
}

async function closeUploadPage(page, run, target) {
  if (!page || page.isClosed?.()) return;
  await page.close({ runBeforeUnload: false }).then(async () => {
    await run.log('upload_page_closed', publicTarget(target));
  }).catch(async err => {
    await run.log('upload_page_close_failed', { ...publicTarget(target), error: err.message }).catch(() => {});
  });
}

async function closePostPublishDialog(page, run, target) {
  if (!page || page.isClosed?.()) return false;
  const key = await page.evaluate(() => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 40 && rect.height > 28 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const candidates = [...document.querySelectorAll('[role="dialog"] button, [aria-modal="true"] button, [role="dialog"] [role="button"], [aria-modal="true"] [role="button"], button, [role="button"]')]
      .filter(isVisible)
      .map(el => ({ el, rect: el.getBoundingClientRect() }))
      .filter(item => item.rect.top > window.innerHeight * 0.35 && item.rect.left > window.innerWidth * 0.45)
      .sort((a, b) => b.rect.top - a.rect.top || b.rect.left - a.rect.left);
    const target = candidates[0]?.el;
    if (!target) return '';
    const id = `codex-post-publish-done-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-post-publish-done', id);
    return id;
  }).catch(() => '');
  if (!key) return false;
  await page.locator(`[data-codex-post-publish-done="${key}"]`).click({ timeout: 8000 }).catch(() => null);
  await page.waitForTimeout(800);
  await run.log('post_publish_dialog_closed', publicTarget(target)).catch(() => {});
  return true;
}

async function trimBusinessUploadTabs(context, keepPage, run, target) {
  const pages = context.pages().filter(item => !item.isClosed?.());
  const uploadPages = pages.filter(item => /business\.facebook\.com\/latest\/bulk_upload_composer/i.test(item.url()));
  const closable = uploadPages.filter(item => item !== keepPage);
  let closed = 0;
  for (const item of closable) {
    await item.close({ runBeforeUnload: false }).then(() => {
      closed++;
    }).catch(() => {});
  }
  if (closed) await run.log('old_upload_tabs_closed', { ...publicTarget(target), closed }).catch(() => {});
}

async function ensureFacebookKeepalivePage(context, target, run) {
  try {
    const pages = context.pages().filter(item => !item.isClosed?.());
    const hasFacebookPage = pages.some(item => /(^https?:\/\/)?(www\.)?(business\.)?facebook\.com|meta\.com/i.test(item.url()));
    if (hasFacebookPage) return;
    const assetId = extractAssetIdFromUrl(target.contentUrl);
    const keepaliveUrl = assetId
      ? `https://business.facebook.com/latest/home?asset_id=${encodeURIComponent(assetId)}`
      : 'https://business.facebook.com/latest/home';
    const page = await context.newPage().catch(() => null);
    if (!page) return;
    await page.goto(keepaliveUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    await run.log('facebook_keepalive_page_opened', { ...publicTarget(target), keepaliveUrl }).catch(() => {});
  } catch (err) {
    await run.log('facebook_keepalive_page_failed', { ...publicTarget(target), error: err.message }).catch(() => {});
  }
}

function extractAssetIdFromUrl(value) {
  if (!value) return '';
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    return url.searchParams.get('asset_id') || url.searchParams.get('page_id') || '';
  } catch {
    return '';
  }
}

async function listBrowsers(bitApiBase) {
  const res = await postJson(`${bitApiBase}/browser/list`, { page: 0, pageSize: 100 });
  if (!res.success) throw new Error(`BitBrowser list failed: ${JSON.stringify(res)}`);
  return res.data?.list || [];
}

async function resolveBrowserId(bitApiBase, browserId) {
  if (browserId && browserId !== 'current') return browserId;
  const list = await listBrowsers(bitApiBase);
  const current = list.find(item => item.status === 1 && /facebook/i.test(`${item.platformIcon || ''} ${item.platform || ''}`))
    || list.find(item => item.status === 1);
  if (!current) throw new Error('No currently opened BitBrowser window was found; set target.browserId explicitly');
  return current.id;
}

async function openBrowser(bitApiBase, browserId) {
  const res = await postJson(`${bitApiBase}/browser/open`, { id: browserId });
  if (!res.success || !res.data?.ws) throw new Error(`BitBrowser open failed: ${JSON.stringify(res)}`);
  return res.data;
}

async function postJson(url, body) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (err) {
    throw new Error(`Cannot reach BitBrowser Local API at ${url}. Confirm BitBrowser is open and Local API is enabled. Original error: ${err.message}`);
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from ${url}: ${text.slice(0, 500)}`);
  }
}

async function getUsablePage(context, targetUrl) {
  const freshPage = await context.newPage().catch(() => null);
  if (freshPage) return freshPage;

  const pages = context.pages();
  const target = targetUrl ? new URL(targetUrl) : null;
  const exactBusinessPage = pages.find(page => page.url().startsWith(`${target?.origin || ''}${target?.pathname || ''}`));
  if (exactBusinessPage) return exactBusinessPage;

  const businessContentPage = pages.find(page => /business\.facebook\.com\/latest\/posts/i.test(page.url()));
  if (businessContentPage) return businessContentPage;

  const businessPage = pages.find(page => /business\.facebook\.com/i.test(page.url()));
  if (businessPage) return businessPage;

  const facebookPage = pages.find(page => /facebook\.com|meta\.com/.test(page.url()) && !/console\.bitbrowser\.net/.test(page.url()));
  return facebookPage || pages[0] || await context.newPage();
}

async function gotoContent(page, contentUrl, navigationMs, run) {
  if (!contentUrl || !/^https?:\/\//i.test(contentUrl)) {
    throw new Error('target.contentUrl must be a full Facebook Content page URL');
  }
  await robustGoto(page, contentUrl, { waitUntil: 'domcontentloaded', timeout: navigationMs }, run, 'navigate');
}

async function openBulkUploadComposerDirect(page, target, run) {
  const composerUrl = buildBulkUploadComposerUrl(target.contentUrl);
  if (!composerUrl) {
    throw new Error('Cannot build bulk upload composer URL. Please provide a Business Suite URL containing asset_id, for example https://business.facebook.com/latest/posts/published_posts/?asset_id=PAGE_ID');
  }
  await robustGoto(page, composerUrl, { waitUntil: 'domcontentloaded', timeout: 90000 }, run, 'bulk_upload_composer_direct_navigate');
}

async function robustGoto(page, url, options, run, event) {
  const retryable = /frame has been detached|target closed|page has been closed|navigation failed/i;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await run.log(event, { url, attempt });
    try {
      await page.goto(url, options);
      await page.waitForLoadState('networkidle', { timeout: Math.min(Number(options.timeout || 30000), 30000) }).catch(() => {});
      return;
    } catch (err) {
      lastError = err;
      if (!retryable.test(err.message || '') || attempt === 3) break;
      await run.log('navigation_retry', { url, attempt, error: err.message });
      await page.waitForTimeout(1500 * attempt).catch(() => {});
    }
  }
  throw lastError;
}

function buildBulkUploadComposerUrl(contentUrl) {
  try {
    const url = new URL(contentUrl);
    const assetId = url.searchParams.get('asset_id')
      || url.searchParams.get('page_id')
      || (url.pathname === '/profile.php' ? url.searchParams.get('id') : '');
    if (!assetId) return null;
    return `https://business.facebook.com/latest/bulk_upload_composer?asset_id=${encodeURIComponent(assetId)}`;
  } catch {
    return null;
  }
}

async function waitForBulkUploadComposer(page, run) {
  await page.waitForURL(/bulk_upload_composer|bulk/i, { timeout: 30000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
  await Promise.race([
    page.locator('input[type="file"]').first().waitFor({ state: 'attached', timeout: 30000 }),
    page.locator('button, [role="button"]').first().waitFor({ state: 'visible', timeout: 30000 })
  ]).catch(() => {});
  await run.log('bulk_upload_composer_ready', {
    url: page.url(),
    fileInputCount: await page.locator('input[type="file"]').count().catch(() => -1)
  });
}

async function setUploadFiles(page, videos, run) {
  const fileInfo = await verifyUploadFilesExist(videos, run);
  const setFilesTimeout = Math.max(180000, Math.min(900000, 120000 + fileInfo.totalBytes / 1024 / 1024 * 1500));
  const quickInputTimeout = 30000;
  await page.locator('input[type="file"]').first().waitFor({ state: 'attached', timeout: 45000 }).catch(() => {});

  const uploadTriggers = [
    ...await getVisibleFileChooserTriggers(page, run),
    page.locator('input[type="file"]')
  ];

  for (const trigger of uploadTriggers) {
    const first = trigger.first();
    if (!(await first.count().catch(() => 0))) continue;
    if (await first.evaluate(el => el.tagName.toLowerCase() === 'input').catch(() => false)) {
      if (await setFilesOnLocator(first, videos, run, 'files_set_on_input_quick', 1, quickInputTimeout)) return;
      continue;
    }
    if (await first.isVisible().catch(() => false)) {
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 15000 }).catch(() => null);
      await run.log('add_videos_button_click', { timeoutMs: Math.round(setFilesTimeout) });
      await first.click();
      const chooser = await chooserPromise;
      if (chooser) {
        const ok = await chooser.setFiles(videos, { timeout: setFilesTimeout }).then(async () => {
          await run.log('files_set_on_chooser', { count: videos.length });
          return true;
        }).catch(async err => {
          await run.log('filechooser_set_failed', { error: friendlyUploadError(err) });
          return false;
        });
        if (ok) return;
      }
    }
  }

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const directInput = page.locator('input[type="file"][accept*="video"], input[type="file"]').first();
    const ok = await setFilesOnLocator(directInput, videos, run, 'files_set_on_first_input', attempt, quickInputTimeout);
    if (ok) return;
    await page.waitForTimeout(1000 * attempt).catch(() => {});
  }

  const inputs = await page.locator('input[type="file"]').all();
  for (const [index, input] of inputs.entries()) {
    const ok = await setFilesOnLocator(input, videos, run, 'files_set_on_hidden_input', index + 1, quickInputTimeout);
    if (ok) return;
  }

  await screenshotSafe(page, run, { name: 'upload-input-failed' }, `upload-input-failed-${Date.now()}`);
  throw new Error('已经找到 Facebook 上传控件，但无法设置视频文件。请检查 Windows 视频目录里的文件是否存在、是否被占用，或重新点击“新的一天重置”后再跑。');
}

async function getVisibleFileChooserTriggers(page, run) {
  const candidates = await page.locator('button, [role="button"], a').evaluateAll(elements => elements
    .map((el, index) => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return {
        index,
        width: rect.width,
        height: rect.height,
        top: rect.top,
        left: rect.left,
        visible: rect.width >= 32
          && rect.height >= 24
          && style.visibility !== 'hidden'
          && style.display !== 'none'
          && el.getAttribute('aria-disabled') !== 'true'
          && !el.disabled
      };
    })
    .filter(item => item.visible)
    .sort((a, b) => {
      const scoreA = Math.abs(a.width - 280) + Math.abs(a.height - 44) + Math.max(0, a.top - 900) * 2;
      const scoreB = Math.abs(b.width - 280) + Math.abs(b.height - 44) + Math.max(0, b.top - 900) * 2;
      return scoreA - scoreB;
    })
    .slice(0, 8)
  ).catch(() => []);
  await run.log('filechooser_trigger_candidates', { count: candidates.length });
  return candidates.map(item => page.locator('button, [role="button"], a').nth(item.index));
}

async function verifyUploadFilesExist(videos, run) {
  const missing = [];
  const files = [];
  for (const file of videos) {
    try {
      const stat = await fs.stat(file);
      files.push({
        name: path.basename(file),
        sizeMb: Math.round(stat.size / 1024 / 1024)
      });
    } catch {
      missing.push(file);
    }
  }
  const totalBytes = files.reduce((sum, file) => sum + file.sizeMb * 1024 * 1024, 0);
  await run.log('upload_files_checked', {
    count: videos.length,
    files,
    totalMb: files.reduce((sum, file) => sum + file.sizeMb, 0),
    missing
  });
  if (missing.length) {
    throw new Error(`视频文件不存在或无权限读取：${missing.join(', ')}`);
  }
  return { files, totalBytes };
}

async function setFilesOnLocator(locator, videos, run, event, attempt, timeout) {
  if (!(await locator.count().catch(() => 0))) return false;
  try {
    await locator.setInputFiles(videos, { timeout });
    await run.log(event, { count: videos.length, attempt, timeoutMs: Math.round(timeout) });
    return true;
  } catch (err) {
    await run.log(`${event}_failed`, {
      attempt,
      timeoutMs: Math.round(timeout),
      error: friendlyUploadError(err)
    }).catch(() => {});
    return false;
  }
}

function friendlyUploadError(err) {
  return String(err?.message || err || '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .slice(0, 1000);
}

async function waitForUploadReady(page, videos, uploadMs, run, target) {
  const startedAt = Date.now();
  let lastLogAt = 0;
  let lastProgressAt = Date.now();
  let lastMaxPercent = -1;
  const stallMs = Math.min(Math.max(6 * 60 * 1000, uploadMs * 0.25), 10 * 60 * 1000);
  const expectedCount = videos.length;
  while (Date.now() - startedAt < uploadMs) {
    await assertNoSecurityCheckpoint(page, run, target, 'during_upload');
    const snapshot = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const lower = snapshot.toLowerCase();
    const visibleFileCount = videos.filter(file => lower.includes(path.basename(file).toLowerCase())).length;
    const uploadPercents = extractUploadPercents(snapshot);
    const maxPercent = uploadPercents.length ? Math.max(...uploadPercents) : 0;
    const percentCompleteCount = uploadPercents.filter(value => value >= 100).length;
    const visibleDescriptionFieldCount = await countVisibleLargeTextFields(page);
    if (maxPercent > lastMaxPercent) {
      lastMaxPercent = maxPercent;
      lastProgressAt = Date.now();
    }

    if (Date.now() - lastLogAt > 30000) {
      await run.log('upload_waiting', {
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
        noProgressSec: Math.round((Date.now() - lastProgressAt) / 1000),
        visibleFileCount,
        expectedCount,
        maxPercent,
        percentCompleteCount,
        visibleDescriptionFieldCount
      });
      lastLogAt = Date.now();
    }

    const allFilesVisible = visibleFileCount >= expectedCount;
    const allFilesLookComplete = percentCompleteCount >= expectedCount
      || (allFilesVisible && uploadPercents.length > 0 && maxPercent >= 100);

    if (visibleFileCount > 0 && Date.now() - lastProgressAt > stallMs && !allFilesLookComplete) {
      await screenshotSafe(page, run, target, `upload-stalled-${Date.now()}`);
      throw new Error(`上传进度长时间没有变化，已停止等待。当前最高进度 ${maxPercent}%，无进展 ${Math.round((Date.now() - lastProgressAt) / 1000)} 秒。`);
    }

    if (allFilesVisible && allFilesLookComplete) {
      await page.waitForTimeout(5000);
      const secondSnapshot = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
      const secondLower = secondSnapshot.toLowerCase();
      const secondVisibleFileCount = videos.filter(file => secondLower.includes(path.basename(file).toLowerCase())).length;
      const secondPercents = extractUploadPercents(secondSnapshot);
      const secondPercentCompleteCount = secondPercents.filter(value => value >= 100).length;
      const secondMaxPercent = secondPercents.length ? Math.max(...secondPercents) : 0;
      const secondVisibleDescriptionFieldCount = await countVisibleLargeTextFields(page);
      const secondAllFilesLookComplete = secondPercentCompleteCount >= expectedCount
        || (secondVisibleFileCount >= expectedCount && secondPercents.length > 0 && secondMaxPercent >= 100);
      if (secondVisibleFileCount >= expectedCount
        && secondAllFilesLookComplete) {
        await run.log('upload_ready_detected', {
          elapsedSec: Math.round((Date.now() - startedAt) / 1000),
          visibleFileCount: secondVisibleFileCount,
          expectedCount,
          percentCompleteCount: secondPercentCompleteCount,
          maxPercent: secondMaxPercent,
          visibleDescriptionFieldCount: secondVisibleDescriptionFieldCount
        });
        return;
      }
    }

    await page.waitForTimeout(5000);
  }
  throw new Error(`Upload did not reach a ready publish page within ${Math.round(uploadMs / 1000)} seconds`);
}

function extractUploadPercents(text) {
  return [...String(text || '').matchAll(/\b(\d{1,3})\s*%/g)]
    .map(match => Math.max(0, Math.min(100, Number(match[1]))))
    .filter(Number.isFinite);
}

async function countVisibleLargeTextFields(page) {
  return page.evaluate(() => [...document.querySelectorAll('textarea, input:not([type]), input[type="text"], [contenteditable="true"], [role="textbox"], [aria-multiline="true"]')]
    .filter(el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const type = String(el.getAttribute('type') || '').toLowerCase();
      return rect.width >= 160
        && rect.height >= 36
        && style.visibility !== 'hidden'
        && style.display !== 'none'
        && el.getAttribute('aria-hidden') !== 'true'
        && type !== 'search'
        && type !== 'file';
    }).length).catch(() => 0);
}

async function fillReelsDescriptions(page, description, videos, run) {
  const text = String(description || '').trim();
  if (!text) {
    await run.log('description_skipped', { reason: 'empty' });
    return;
  }

  const expectedCount = videos.length;
  const selectors = [
    'div.notranslate._5rpu[role="textbox"][contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    '[contenteditable="true"]',
    'textarea'
  ];

  let filled = 0;
  const seen = new Set();
  const deadline = Date.now() + 90000;

  while (Date.now() < deadline && filled < expectedCount) {
    filled = Math.max(filled, await fillVisibleDescriptionFieldsByDom(page, text, expectedCount, run));
    if (filled >= expectedCount) break;
    filled = Math.max(filled, await fillVisibleDescriptionFieldsInteractively(page, text, expectedCount, run));
    if (filled >= expectedCount) break;

    for (const selector of selectors) {
      const locators = await page.locator(selector).all();
      for (const locator of locators) {
        if (filled >= expectedCount) break;
        const handle = await locator.elementHandle().catch(() => null);
        if (!handle) continue;
        const key = await handle.evaluate(el => {
          if (!el.dataset.codexDescriptionKey) {
            el.dataset.codexDescriptionKey = Math.random().toString(16).slice(2);
          }
          return el.dataset.codexDescriptionKey;
        }).catch(() => null);
        if (!key || seen.has(key)) continue;

        if (!(await locator.isVisible().catch(() => false))) continue;
        const box = await locator.boundingBox().catch(() => null);
        if (!box || box.width < 80 || box.height < 16) continue;

        const ok = await fillOneDescription(page, locator, text);
        if (ok) {
          seen.add(key);
          filled++;
        }
      }
      if (filled >= expectedCount) break;
    }

    if (filled < expectedCount) {
      await page.waitForTimeout(1500);
    }
  }

  await run.log('descriptions_filled', {
    requestedCount: expectedCount,
    filledCount: filled,
    hasDescription: Boolean(text),
    verifiedCount: await countFilledDescriptions(page, text)
  });

  const verifiedCount = await countFilledDescriptions(page, text);
  if (filled < expectedCount || verifiedCount < expectedCount) {
    await screenshotSafe(page, run, { name: 'description-fill-failed' }, `description-fill-failed-${Date.now()}`);
    throw new Error(`Only filled ${filled}/${expectedCount} description fields. Please check the upload page layout.`);
  }
}

async function fillVisibleDescriptionFieldsByDom(page, text, expectedCount, run) {
  const filledCount = await page.evaluate(({ value, limit }) => {
    const setNativeValue = (element, nextValue) => {
      const prototype = element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : element instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : null;
      const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, 'value') : null;
      if (descriptor?.set) descriptor.set.call(element, nextValue);
      else if ('value' in element) element.value = nextValue;
      else element.textContent = nextValue;
    };

    const candidates = [...document.querySelectorAll('textarea, input:not([type]), input[type="text"], [contenteditable="true"], [role="textbox"], [aria-multiline="true"]')]
      .map(el => ({ el, rect: el.getBoundingClientRect(), style: window.getComputedStyle(el) }))
      .filter(item => {
        const tag = item.el.tagName.toLowerCase();
        const type = String(item.el.getAttribute('type') || '').toLowerCase();
        const current = String(item.el.value || item.el.textContent || '').trim();
        return item.rect.width >= 160
          && item.rect.height >= 36
          && item.style.visibility !== 'hidden'
          && item.style.display !== 'none'
          && item.el.getAttribute('aria-hidden') !== 'true'
          && type !== 'search'
          && type !== 'file'
          && tag !== 'button'
          && current.length < 500;
      })
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
      .slice(0, limit);

    for (const { el } of candidates) {
      el.focus();
      setNativeValue(el, value);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    }

    return candidates
      .filter(({ el }) => String(el.value || el.textContent || '').trim() === value)
      .length;
  }, { value: text, limit: expectedCount }).catch(() => 0);

  if (filledCount) await run.log('descriptions_dom_fill_attempt', { filledCount, expectedCount });
  return filledCount;
}

async function fillVisibleDescriptionFieldsInteractively(page, text, expectedCount, run) {
  const keys = await page.evaluate(({ limit }) => {
    const candidates = [...document.querySelectorAll('textarea, input:not([type]), input[type="text"], [contenteditable="true"], [role="textbox"], [aria-multiline="true"]')]
      .map(el => ({ el, rect: el.getBoundingClientRect(), style: window.getComputedStyle(el) }))
      .filter(item => {
        const tag = item.el.tagName.toLowerCase();
        const type = String(item.el.getAttribute('type') || '').toLowerCase();
        const current = String(item.el.value || item.el.textContent || '').trim();
        return item.rect.width >= 160
          && item.rect.height >= 36
          && item.style.visibility !== 'hidden'
          && item.style.display !== 'none'
          && item.el.getAttribute('aria-hidden') !== 'true'
          && type !== 'search'
          && type !== 'file'
          && tag !== 'button'
          && current.length < 500;
      })
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
      .slice(0, limit);

    return candidates.map(({ el }, index) => {
      const key = `codex-description-${Date.now()}-${index}`;
      el.setAttribute('data-codex-description-key', key);
      return key;
    });
  }, { limit: expectedCount }).catch(() => []);

  let filledCount = 0;
  for (const key of keys) {
    const locator = page.locator(`[data-codex-description-key="${key}"]`).first();
    const ok = await fillOneDescription(page, locator, text);
    if (ok) filledCount++;
  }

  const verifiedCount = await countFilledDescriptions(page, text);
  const result = Math.max(filledCount, Math.min(verifiedCount, expectedCount));
  if (result) await run.log('descriptions_interactive_fill_attempt', { filledCount, verifiedCount, expectedCount });
  return result;
}

async function fillOneDescription(page, locator, text) {
  const tagName = await locator.evaluate(el => el.tagName.toLowerCase()).catch(() => '');
  if (tagName === 'textarea' || tagName === 'input') {
    return locator.fill(text).then(async () => {
      await dispatchTextEvents(locator, text);
      return await locator.evaluate((el, value) => (el.value || el.textContent || '').trim() === value, text).catch(() => true);
    }).catch(async () => {
      await locator.click().catch(() => {});
      const modifier = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
      await page.keyboard.press(modifier).catch(() => {});
      await page.keyboard.insertText(text).catch(() => {});
      await dispatchTextEvents(locator, text);
      return await locator.evaluate((el, value) => (el.value || el.textContent || '').trim() === value, text).catch(() => true);
    }).catch(() => false);
  }

  return locator.click().then(async () => {
    const modifier = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
    await page.keyboard.press(modifier).catch(() => {});
    await page.keyboard.insertText(text);
    await locator.evaluate(el => {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }).catch(() => {});
    return true;
  }).catch(async () => {
    await locator.evaluate((el, value) => {
      el.focus();
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, text);
    return true;
  }).catch(async () => {
    await locator.click().catch(() => {});
    await page.keyboard.insertText(text).catch(() => {});
    return true;
  }).catch(() => false);
}

async function dispatchTextEvents(locator, text) {
  await locator.evaluate((el, value) => {
    if ('value' in el) el.value = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }, text).catch(() => {});
}

async function countFilledDescriptions(page, text) {
  return page.evaluate(value => {
    const expected = String(value || '').trim();
    return [...document.querySelectorAll('textarea, input, [contenteditable="true"], [role="textbox"]')]
      .filter(el => {
        const rect = el.getBoundingClientRect();
        const current = String(el.value || el.textContent || '').trim();
        const style = window.getComputedStyle(el);
        return current === expected
          && rect.width > 80
          && rect.height > 16
          && style.visibility !== 'hidden'
          && style.display !== 'none';
      }).length;
  }, text).catch(() => 0);
}

async function waitForCopyrightChecksReady(page, videos, uploadMs, run, target) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(Math.max(2 * 60 * 1000, uploadMs * 0.25), 8 * 60 * 1000);
  const expectedCount = videos.length;
  let lastLogAt = 0;

  while (Date.now() - startedAt < timeoutMs) {
    await assertNoSecurityCheckpoint(page, run, target, 'during_copyright_check');
    const state = await getCopyrightCheckState(page, videos);

    if (Date.now() - lastLogAt > 30000) {
      await run.log('copyright_check_waiting', {
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
        readyCount: state.readyCount,
        expectedCount,
        rows: state.rows
      });
      lastLogAt = Date.now();
    }

    if (state.readyCount >= expectedCount) {
      await page.waitForTimeout(3000);
      const secondState = await getCopyrightCheckState(page, videos);
      if (secondState.readyCount >= expectedCount) {
        await run.log('copyright_check_ready_detected', {
          elapsedSec: Math.round((Date.now() - startedAt) / 1000),
          readyCount: secondState.readyCount,
          expectedCount,
          rows: secondState.rows
        });
        return;
      }
    }

    await page.waitForTimeout(5000);
  }

  const finalState = await getCopyrightCheckState(page, videos);
  await screenshotSafe(page, run, target, `copyright-check-timeout-${Date.now()}`);
  throw new Error(`版权检查未全部完成，当前 ${finalState.readyCount}/${expectedCount}。请检查 Facebook 上传页。`);
}

async function getCopyrightCheckState(page, videos) {
  const basenames = videos.map(file => path.basename(file).toLowerCase());
  return page.evaluate(names => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0
        && rect.height > 0
        && style.visibility !== 'hidden'
        && style.display !== 'none'
        && el.getAttribute('aria-hidden') !== 'true';
    };
    const greenScore = color => {
      const match = String(color || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if (!match) return 0;
      const [, rText, gText, bText] = match;
      const r = Number(rText);
      const g = Number(gText);
      const b = Number(bText);
      return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && g >= 90 && g > r + 25 && g > b + 15 ? 1 : 0;
    };
    const orangeScore = color => {
      const match = String(color || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if (!match) return 0;
      const r = Number(match[1]);
      const g = Number(match[2]);
      const b = Number(match[3]);
      return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && r > 150 && g > 70 && g < 190 && b < 90 ? 1 : 0;
    };
    const isGreenIndicator = el => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 6 || rect.height < 6 || rect.width > 260 || rect.height > 80) return false;
      const style = window.getComputedStyle(el);
      return greenScore(style.color)
        || greenScore(style.backgroundColor)
        || greenScore(style.borderColor)
        || greenScore(style.fill)
        || greenScore(style.stroke);
    };
    const isOrangeIndicator = el => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 6 || rect.height < 6 || rect.width > 260 || rect.height > 80) return false;
      const style = window.getComputedStyle(el);
      return orangeScore(style.color)
        || orangeScore(style.backgroundColor)
        || orangeScore(style.borderColor)
        || orangeScore(style.fill)
        || orangeScore(style.stroke);
    };
    const isThinProgress = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width >= 40
        && rect.width <= 360
        && rect.height >= 2
        && rect.height <= 14
        && style.visibility !== 'hidden'
        && style.display !== 'none';
    };

    const visibleElements = [...document.querySelectorAll('body *')].filter(isVisible);
    const descriptionFields = visibleElements
      .filter(el => ['textarea', 'input'].includes(el.tagName.toLowerCase())
        || el.isContentEditable
        || el.getAttribute('role') === 'textbox'
        || el.getAttribute('aria-multiline') === 'true')
      .map(el => ({ rect: el.getBoundingClientRect() }))
      .filter(item => item.rect.width >= 160 && item.rect.height >= 36);
    const indicators = visibleElements
      .filter(isGreenIndicator)
      .map(el => {
        const rect = el.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          centerY: rect.top + rect.height / 2
        };
      });
    const orangeIndicators = visibleElements
      .filter(isOrangeIndicator)
      .map(el => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      });
    const progressBars = visibleElements
      .filter(isThinProgress)
      .map(el => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      });

    const rows = names.map(name => {
      const label = visibleElements
        .map(el => ({ el, rect: el.getBoundingClientRect(), text: String(el.textContent || '').trim().toLowerCase() }))
        .filter(item => item.text.includes(name))
        .sort((a, b) => (a.text.length - b.text.length) || (a.rect.top - b.rect.top))[0];

      if (!label) {
        return { file: name, found: false, greenIndicatorCount: 0, ready: false };
      }

      const rowTop = label.rect.top - 52;
      const rowBottom = label.rect.bottom + 92;
      const descriptionLeft = descriptionFields
        .filter(item => item.rect.bottom >= rowTop && item.rect.top <= rowBottom && item.rect.left > label.rect.right)
        .sort((a, b) => a.rect.left - b.rect.left)[0]?.rect.left || window.innerWidth;
      const copyrightLeft = Math.max(label.rect.right + 20, label.rect.left + 120);
      const copyrightRight = Math.max(copyrightLeft + 40, descriptionLeft - 10);
      const inCopyrightZone = item => item.bottom >= rowTop
        && item.top <= rowBottom
        && item.right >= copyrightLeft
        && item.left <= copyrightRight;
      const greenIndicatorCount = indicators.filter(inCopyrightZone).length;
      const orangeIndicatorCount = orangeIndicators.filter(inCopyrightZone).length;
      const progressBarCount = progressBars.filter(inCopyrightZone).length;
      const rowText = visibleElements
        .filter(el => {
          const rect = el.getBoundingClientRect();
          return rect.bottom >= rowTop
            && rect.top <= rowBottom
            && rect.right >= label.rect.left
            && rect.left <= descriptionLeft;
        })
        .map(el => String(el.textContent || ''))
        .join(' ');
      const percents = [...rowText.matchAll(/(\d{1,3})\s*%/g)]
        .map(match => Number(match[1]))
        .filter(value => Number.isFinite(value));
      const uploadComplete = percents.length > 0 && percents.every(value => value >= 100);

      return {
        file: name,
        found: true,
        greenIndicatorCount,
        orangeIndicatorCount,
        progressBarCount,
        uploadComplete,
        ready: greenIndicatorCount >= 1
          && orangeIndicatorCount === 0
          && (progressBarCount === 0 || uploadComplete)
      };
    });

    return {
      readyCount: rows.filter(row => row.ready).length,
      rows
    };
  }, basenames).catch(() => ({ readyCount: 0, rows: [] }));
}

async function maybeAutoPublish(page, publishing, scheduleResult, run) {
  if (publishing?.action !== 'auto') return { clicked: false, reason: 'manual_action' };
  if (scheduleResult?.requiresManualSchedule) {
    await run.log('auto_publish_skipped', { reason: 'manual_schedule_required' });
    return { clicked: false, reason: 'manual_schedule_required' };
  }
  const key = await page.evaluate(() => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 50 && rect.height > 28 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const blueScore = color => {
      const match = String(color || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if (!match) return 0;
      const r = Number(match[1]);
      const g = Number(match[2]);
      const b = Number(match[3]);
      return b > 120 && b > r + 35 && b > g + 15 ? 1 : 0;
    };
    const candidates = [...document.querySelectorAll('button, [role="button"]')]
      .filter(isVisible)
      .map(el => ({ el, rect: el.getBoundingClientRect(), style: window.getComputedStyle(el) }))
      .filter(item => item.rect.top > window.innerHeight * 0.72 && item.rect.left > window.innerWidth * 0.55)
      .sort((a, b) => {
        const blueDelta = blueScore(b.style.backgroundColor) - blueScore(a.style.backgroundColor);
        if (blueDelta) return blueDelta;
        return b.rect.left - a.rect.left || b.rect.top - a.rect.top;
      });
    const target = candidates[0]?.el;
    if (!target) return '';
    const id = `codex-auto-publish-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-auto-publish', id);
    return id;
  }).catch(() => '');
  if (!key) {
    await run.log('auto_publish_skipped', { reason: 'publish_button_not_found' });
    return { clicked: false, reason: 'publish_button_not_found' };
  }
  await page.locator(`[data-codex-auto-publish="${key}"]`).click({ timeout: 10000 }).catch(() => null);
  await page.waitForTimeout(3000);
  return { clicked: true };
}

async function applyPublishingSchedule(page, publishing, videos, run, target) {
  const plan = buildSchedulePlan(publishing, videos.length);
  if (!plan.length) {
    await run.log('schedule_skipped', { mode: publishing?.mode || 'now' });
    return { enabled: false, ok: true, requiresManualSchedule: false };
  }

  await run.log('schedule_apply_started', { count: plan.length, plan });
  const rowKeys = await tagVideoRows(page, videos);
  if (rowKeys.length < plan.length) {
    await screenshotSafe(page, run, target, `schedule-row-not-found-${Date.now()}`);
    await run.log('schedule_apply_optional_failed', {
      reason: 'row_not_found',
      foundRows: rowKeys.length,
      expectedCount: plan.length,
      message: '定时发布未自动设置，已保留在发布页等待人工处理。'
    });
    return { enabled: true, ok: false, applied: 0, expectedCount: plan.length, requiresManualSchedule: true };
  }

  let applied = 0;
  const failedRows = [];
  for (let index = 0; index < plan.length; index++) {
    const ok = await applyScheduleToRow(page, rowKeys[index], plan[index], run);
    if (ok) applied++;
    else failedRows.push(plan[index].index);
  }

  await run.log('schedule_apply_finished', { applied, expectedCount: plan.length, failedRows });
  if (applied < plan.length) {
    await screenshotSafe(page, run, target, `schedule-apply-failed-${Date.now()}`);
    await run.log('schedule_apply_optional_failed', {
      reason: 'partial_or_failed',
      applied,
      expectedCount: plan.length,
      failedRows,
      message: '定时发布未全部自动设置，已保留在发布页等待人工处理。'
    });
    return { enabled: true, ok: false, applied, expectedCount: plan.length, failedRows, requiresManualSchedule: true };
  }
  return { enabled: true, ok: true, applied, expectedCount: plan.length, failedRows: [], requiresManualSchedule: false };
}

function buildSchedulePlan(publishing, count) {
  if (!publishing || publishing.mode !== 'scheduled') return [];
  const scheduledCount = Math.max(0, count - 1);
  const randomMinutes = publishing.random ? Math.max(0, Number(publishing.randomMinutes || 0)) : 0;
  return Array.from({ length: scheduledCount }, (_, index) => {
    const [yearText, monthText, dayText] = String(publishing.date || formatLocalDate(new Date())).split('-');
    const [hourText, minuteText] = String(publishing.time || '09:00').split(':');
    const date = new Date(Number(yearText), Number(monthText) - 1, Number(dayText));
    date.setHours(Number(hourText || 9), Number(minuteText || 0), 0, 0);
    if (randomMinutes > 0) {
      const offset = Math.round((Math.random() * 2 - 1) * randomMinutes);
      date.setMinutes(date.getMinutes() + offset);
    }
    return {
      index: index + 1,
      iso: date.toISOString(),
      date: formatLocalDate(date),
      time: formatLocalTime(date)
    };
  });
}

function formatLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function formatLocalTime(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

async function tagVideoRows(page, videos) {
  const names = videos.map(file => path.basename(file).toLowerCase());
  return page.evaluate(fileNames => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const all = [...document.querySelectorAll('body *')].filter(isVisible);
    return fileNames.map((name, index) => {
      const label = all
        .map(el => ({ el, rect: el.getBoundingClientRect(), text: String(el.textContent || '').trim().toLowerCase() }))
        .filter(item => item.text.includes(name))
        .sort((a, b) => (a.text.length - b.text.length) || (a.rect.top - b.rect.top))[0];
      if (!label) return '';
      const rowTop = label.rect.top - 55;
      const rowBottom = label.rect.bottom + 100;
      const rowLeft = Math.max(0, label.rect.left - 260);
      const rowRight = window.innerWidth + 20;
      const rowElements = all.filter(el => {
        const rect = el.getBoundingClientRect();
        return rect.bottom >= rowTop && rect.top <= rowBottom && rect.right >= rowLeft && rect.left <= rowRight;
      });
      const key = `codex-schedule-row-${Date.now()}-${index}`;
      for (const el of rowElements) el.setAttribute('data-codex-schedule-row', key);
      return key;
    }).filter(Boolean);
  }, names).catch(() => []);
}

async function applyScheduleToRow(page, rowKey, plan, run) {
  const buttonKey = await page.evaluate(key => {
    const rowElements = [...document.querySelectorAll(`[data-codex-schedule-row="${key}"]`)];
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 20 && rect.height > 20 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const controls = rowElements
      .filter(el => {
        const role = String(el.getAttribute('role') || '').toLowerCase();
        const ariaHasPopup = String(el.getAttribute('aria-haspopup') || '').toLowerCase();
        return (el.tagName === 'BUTTON'
            || role === 'button'
            || role === 'combobox'
            || ['menu', 'listbox', 'true'].includes(ariaHasPopup)
            || el.hasAttribute('aria-expanded'))
          && isVisible(el);
      })
      .map((el, index) => ({ el, index, rect: el.getBoundingClientRect() }))
      .filter(item => item.rect.left > window.innerWidth * 0.5
        && item.rect.width >= 120
        && item.rect.height <= 70)
      .sort((a, b) => a.rect.left - b.rect.left || b.rect.width - a.rect.width);
    const target = controls[0]?.el;
    if (!target) return '';
    const buttonId = `codex-schedule-button-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-schedule-button', buttonId);
    return buttonId;
  }, rowKey).catch(() => '');
  if (!buttonKey) return false;

  await page.locator(`[data-codex-schedule-button="${buttonKey}"]`).click({ timeout: 10000 }).catch(() => null);
  await page.waitForTimeout(700);
  if (await hasLargeEditorDialog(page)) {
    await run.log('schedule_wrong_editor_opened', { row: plan.index });
    await closeLargeEditorDialog(page);
    return false;
  }
  const pickedSchedule = await clickLikelyScheduleMenuItem(page);
  if (!pickedSchedule) {
    await run.log('schedule_menu_item_missing', { row: plan.index });
    return false;
  }

  await page.waitForTimeout(1000);
  const filled = await fillScheduleDateTimeFields(page, plan);
  const updated = filled ? await clickLikelyScheduleUpdateButton(page) : false;
  await run.log('schedule_row_attempt', { row: plan.index, plan, pickedSchedule, filled, updated });
  return filled && updated;
}

async function hasLargeEditorDialog(page) {
  return page.evaluate(() => {
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    return [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')]
      .filter(visible)
      .some(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > window.innerWidth * 0.55 && rect.height > window.innerHeight * 0.55;
      });
  }).catch(() => false);
}

async function closeLargeEditorDialog(page) {
  await page.keyboard.press('Escape').catch(() => null);
  await page.waitForTimeout(500);
  if (!(await hasLargeEditorDialog(page))) return;
  const closeKey = await page.evaluate(() => {
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 18 && rect.height > 18 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const candidates = [...document.querySelectorAll('[role="dialog"] button, [aria-modal="true"] button, [role="dialog"] [role="button"], [aria-modal="true"] [role="button"]')]
      .filter(visible)
      .map(el => ({ el, rect: el.getBoundingClientRect() }))
      .sort((a, b) => b.rect.top - a.rect.top || b.rect.left - a.rect.left);
    const target = candidates.find(item => item.rect.top < window.innerHeight * 0.35 && item.rect.left > window.innerWidth * 0.65)?.el;
    if (!target) return '';
    const id = `codex-close-editor-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-close-editor', id);
    return id;
  }).catch(() => '');
  if (closeKey) {
    await page.locator(`[data-codex-close-editor="${closeKey}"]`).click({ timeout: 5000 }).catch(() => null);
    await page.waitForTimeout(500);
  }
}

async function clickLikelyScheduleMenuItem(page) {
  const key = await page.evaluate(() => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 20 && rect.height > 20 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const items = [...document.querySelectorAll('[role="menuitem"], [role="option"], div[tabindex], span[tabindex], button')]
      .filter(isVisible)
      .map(el => {
        const rect = el.getBoundingClientRect();
        return { el, rect, centerY: rect.top + rect.height / 2 };
      })
      .filter(item => item.rect.top > 80 && item.rect.left > window.innerWidth * 0.45)
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
    const groups = [];
    for (const item of items) {
      const group = groups.find(entry => Math.abs(entry.centerY - item.centerY) <= 12);
      if (group) group.items.push(item);
      else groups.push({ centerY: item.centerY, items: [item] });
    }
    const tabGroup = groups
      .map(group => ({ ...group, items: group.items.sort((a, b) => a.rect.left - b.rect.left) }))
      .filter(group => group.items.length >= 3)
      .sort((a, b) => a.centerY - b.centerY)[0];
    const target = tabGroup?.items[1]?.el || items[1]?.el || items.at(-1)?.el;
    if (!target) return '';
    const id = `codex-schedule-menu-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-schedule-menu', id);
    return id;
  }).catch(() => '');
  if (!key) return false;
  await page.locator(`[data-codex-schedule-menu="${key}"]`).click({ timeout: 10000 }).catch(() => null);
  return true;
}

async function fillScheduleDateTimeFields(page, plan) {
  const nativeFilled = await page.evaluate(({ dateValue, timeValue }) => {
    const setNativeValue = (element, nextValue) => {
      const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
      const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, 'value') : null;
      if (descriptor?.set) descriptor.set.call(element, nextValue);
      else element.value = nextValue;
      element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: nextValue }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      element.dispatchEvent(new Event('blur', { bubbles: true }));
    };
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 40 && rect.height > 20 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const inputs = [...document.querySelectorAll('input')].filter(isVisible)
      .map(el => ({ el, rect: el.getBoundingClientRect() }))
      .filter(item => item.rect.left > window.innerWidth * 0.45 && item.rect.top > 80)
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
      .map(item => item.el);
    let changed = 0;
    for (const input of inputs) {
      const type = String(input.getAttribute('type') || '').toLowerCase();
      if (type === 'date') {
        setNativeValue(input, dateValue);
        changed++;
      } else if (type === 'time') {
        setNativeValue(input, timeValue);
        changed++;
      } else if (type === 'datetime-local') {
        setNativeValue(input, `${dateValue}T${timeValue}`);
        changed++;
      }
    }
    if (!changed && inputs.length >= 2) {
      setNativeValue(inputs[0], dateValue);
      setNativeValue(inputs[1], timeValue);
      changed = 2;
    }
    return changed > 0;
  }, { dateValue: plan.date, timeValue: plan.time }).catch(() => false);
  const controls = await tagScheduleDateTimeControls(page);
  if (controls.length < 2) return nativeFilled;

  const dateText = formatScheduleDateForInput(plan.date);
  const timeText = formatScheduleTimeForInput(plan.time);
  const dateOk = await typeIntoTaggedScheduleControl(page, controls[0], dateText);
  const timeOk = await typeIntoTaggedScheduleControl(page, controls[1], timeText);
  return nativeFilled || (dateOk && timeOk);
}

async function tagScheduleDateTimeControls(page) {
  return page.evaluate(() => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 60 && rect.height > 24 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const selectors = 'input, [role="textbox"], [role="combobox"], [contenteditable="true"], button, [role="button"], div[tabindex], span[tabindex]';
    const items = [...document.querySelectorAll(selectors)]
      .filter(isVisible)
      .map(el => {
        const rect = el.getBoundingClientRect();
        const text = String(el.value || el.textContent || el.getAttribute('aria-label') || '').trim();
        return { el, rect, text, centerY: rect.top + rect.height / 2 };
      })
      .filter(item => item.rect.left > window.innerWidth * 0.45 && item.rect.top > 120 && item.rect.width >= 90)
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);

    const groups = [];
    for (const item of items) {
      const group = groups.find(entry => Math.abs(entry.centerY - item.centerY) <= 14);
      if (group) group.items.push(item);
      else groups.push({ centerY: item.centerY, items: [item] });
    }
    const fieldGroup = groups
      .map(group => ({ ...group, items: group.items.sort((a, b) => a.rect.left - b.rect.left) }))
      .filter(group => group.items.length >= 2)
      .sort((a, b) => a.centerY - b.centerY)[0];
    if (!fieldGroup) return [];
    return fieldGroup.items.slice(0, 2).map((item, index) => {
      const id = `codex-schedule-field-${Date.now()}-${index}-${Math.random().toString(16).slice(2)}`;
      item.el.setAttribute('data-codex-schedule-field', id);
      return id;
    });
  }).catch(() => []);
}

async function typeIntoTaggedScheduleControl(page, key, value) {
  const locator = page.locator(`[data-codex-schedule-field="${key}"]`).first();
  await locator.click({ timeout: 10000 }).catch(() => null);
  await page.waitForTimeout(250);
  const modifier = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
  await page.keyboard.press(modifier).catch(() => null);
  await page.keyboard.insertText(value).catch(() => null);
  await page.keyboard.press('Tab').catch(() => null);
  await locator.evaluate((el, nextValue) => {
    if ('value' in el && !String(el.value || '').trim()) el.value = nextValue;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: nextValue }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }, value).catch(() => null);
  return true;
}

function formatScheduleDateForInput(dateValue) {
  const [yearText, monthText, dayText] = String(dateValue || '').split('-');
  const date = new Date(Number(yearText), Number(monthText) - 1, Number(dayText));
  if (Number.isNaN(date.getTime())) return String(dateValue || '');
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  }).format(date);
}

function formatScheduleTimeForInput(timeValue) {
  const [hourText, minuteText] = String(timeValue || '09:00').split(':');
  const date = new Date();
  date.setHours(Number(hourText || 9), Number(minuteText || 0), 0, 0);
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(date);
}

async function clickLikelyScheduleUpdateButton(page) {
  const key = await page.evaluate(() => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 40 && rect.height > 24 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const blueScore = color => {
      const match = String(color || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
      if (!match) return 0;
      const r = Number(match[1]);
      const g = Number(match[2]);
      const b = Number(match[3]);
      return b > 120 && b > r + 40 && b > g + 20 ? 1 : 0;
    };
    const candidates = [...document.querySelectorAll('button, [role="button"]')]
      .filter(isVisible)
      .map(el => ({ el, rect: el.getBoundingClientRect(), style: window.getComputedStyle(el) }))
      .filter(item => item.rect.left > window.innerWidth * 0.45 && item.rect.top > 120)
      .sort((a, b) => {
        const blueDelta = blueScore(b.style.backgroundColor) - blueScore(a.style.backgroundColor);
        if (blueDelta) return blueDelta;
        return b.rect.top - a.rect.top || b.rect.left - a.rect.left;
      });
    const target = candidates[0]?.el;
    if (!target) return '';
    const id = `codex-schedule-update-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-schedule-update', id);
    return id;
  }).catch(() => '');
  if (!key) return false;
  await page.locator(`[data-codex-schedule-update="${key}"]`).click({ timeout: 10000 }).catch(() => null);
  await page.waitForTimeout(700);
  return true;
}

async function assertNoSecurityCheckpoint(page, run, target, stage) {
  const url = page.url();
  const suspiciousFormCount = await page.evaluate(() => {
    const passwordInputs = document.querySelectorAll('input[type="password"]').length;
    const otpInputs = [...document.querySelectorAll('input')]
      .filter(input => {
        const type = String(input.getAttribute('type') || '').toLowerCase();
        const autocomplete = String(input.getAttribute('autocomplete') || '').toLowerCase();
        const name = String(input.getAttribute('name') || '').toLowerCase();
        return type === 'tel'
          || autocomplete.includes('one-time-code')
          || /otp|code|captcha|verification|twofactor|2fa/.test(name);
      }).length;
    return passwordInputs + otpInputs;
  }).catch(() => 0);
  if (SECURITY_URL_RE.test(url) || suspiciousFormCount > 0) {
    await screenshotSafe(page.context(), run, target, `paused-security-${stage}-${Date.now()}`);
    const err = new Error(`Paused because Facebook appears to require login/security verification at stage: ${stage}`);
    err.code = 'PAUSED_SECURITY';
    throw err;
  }
}

async function verifyPublishNotClicked(page, run) {
  const visibleButtonCount = await page.locator('button, [role="button"]').evaluateAll(elements => elements
    .filter(el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 20 && rect.height > 20 && style.visibility !== 'hidden' && style.display !== 'none';
    }).length
  ).catch(() => 0);
  await run.log('publish_not_clicked_check', { url: page.url(), visibleButtonCount });
}

async function screenshotSafe(pageOrContext, run, target, name) {
  const page = typeof pageOrContext?.screenshot === 'function'
    ? pageOrContext
    : pageOrContext?.pages?.().at(-1);
  if (!page) return;
  await fs.mkdir(path.join(ROOT, 'screenshots'), { recursive: true });
  const file = path.join(ROOT, 'screenshots', `${safeName(target.name || target.browserId)}-${name}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => null);
  await run.log('screenshot_saved', { file });
}

async function pickVideos(target, maxVideos) {
  if (Array.isArray(target.videoFiles) && target.videoFiles.length) {
    return target.videoFiles
      .filter(file => typeof file === 'string' && /\.mp4$/i.test(file))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, Math.min(maxVideos, 5));
  }
  const videoDir = target.videoDir;
  const entries = await fs.readdir(videoDir, { withFileTypes: true });
  return entries
    .filter(entry => entry.isFile() && /\.mp4$/i.test(entry.name))
    .map(entry => path.join(videoDir, entry.name))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, Math.min(maxVideos, 5));
}

async function recordProcessed(target, videos, status) {
  const file = path.join(ROOT, 'processed-videos.json');
  const existing = await readJson(file).catch(() => []);
  existing.push({
    at: new Date().toISOString(),
    target: publicTarget(target),
    status,
    videos: videos.map(video => ({ path: video, name: path.basename(video) }))
  });
  await fs.writeFile(file, JSON.stringify(existing, null, 2));
}

async function waitForManualConfirmation(target) {
  const rl = readline.createInterface({ input, output });
  const answer = await rl.question(`已停在发布页：${target.name || target.browserId}。人工发布完成后输入 yes 继续/结束：`);
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) {
    throw new Error('Manual confirmation was not received');
  }
}

function normalizeTargets(config) {
  const targets = Array.isArray(config.targets) ? config.targets : [];
  if (!targets.length) throw new Error('config.targets must contain at least one target');
  return targets.map(target => {
    if (!target.browserId) target.browserId = 'current';
    if (!target.contentUrl) throw new Error('Each target requires contentUrl');
    if (!target.videoDir) throw new Error('Each target requires videoDir');
    return target;
  });
}

function publicTarget(target) {
  return {
    name: target.name,
    browserId: target.browserId,
    contentUrl: target.contentUrl,
    videoDir: target.videoDir
  };
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      parsed[key] = true;
    } else {
      parsed[key] = next;
      i++;
    }
  }
  return parsed;
}

function safeName(value) {
  return String(value || 'target').replace(/[^a-z0-9._-]+/gi, '-').slice(0, 80);
}

class RunLogger {
  async init() {
    await fs.mkdir(path.join(ROOT, 'logs'), { recursive: true });
    this.file = path.join(ROOT, 'logs', `run-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  }

  async log(event, data) {
    const row = { at: new Date().toISOString(), event, data };
    await fs.appendFile(this.file, `${JSON.stringify(row)}\n`);
    console.log(`[${row.at}] ${event}`);
  }
}

#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const DEFAULT_BIT_API = 'http://127.0.0.1:54345';
const SECURITY_RE = /captcha|验证码|security check|checkpoint|confirm your identity|账号检查|身份验证|安全验证|two-factor|2fa|login approval|输入验证码|验证你的身份|temporarily blocked|suspicious/i;
const UPLOADING_RE = /uploading|正在上传|processing|处理中|preparing|准备中|finishing|完成中/i;
const BULK_UPLOAD_REELS_RE = /bulk upload reels|bulk upload|批量上传\s*reels|批量上傳\s*reels|批量上传|批量上傳/i;
const CREATE_POST_RE = /create post|创建帖子|建立帖子/i;
const READY_RE = /publish|发布|schedule|排期|reel details|video details|视频详情|add details|添加详情/i;
const PUBLISH_BUTTON_RE = /^(publish|发布|立即发布|schedule|排期|post|发帖)$/i;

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
    page = await getUsablePage(context, target.contentUrl);
    page.setDefaultTimeout(30000);
    await gotoContent(page, target.contentUrl, timeouts.navigationMs, run);
    await assertNoSecurityCheckpoint(page, run, target, 'after_navigation');

    await openBulkUploadComposerDirect(page, target, run);
    await waitForBulkUploadComposer(page, run);
    await assertNoSecurityCheckpoint(page, run, target, 'after_bulk_upload_click');

    await setUploadFiles(page, videos, run);
    await fillReelsDescriptions(page, target.description || config.description || '', videos, run);
    await waitForUploadReady(page, videos, timeouts.uploadMs, run, target);
    await assertNoSecurityCheckpoint(page, run, target, 'after_upload_wait');

    await verifyPublishNotClicked(page, run);
    await recordProcessed(target, videos, 'uploaded_pending_manual_publish');
    await run.log('manual_publish_required', {
      message: 'Upload appears complete. Publish button was not clicked.',
      files: videos.map(file => path.basename(file))
    });

    if (config.waitForManualPublishConfirmation !== false) {
      await waitForManualConfirmation(target);
      await run.log('manual_publish_confirmed', publicTarget(target));
      await closeUploadPage(page, run, target);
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
    const assetId = url.searchParams.get('asset_id') || url.searchParams.get('page_id');
    if (!assetId) return null;
    return `https://business.facebook.com/latest/bulk_upload_composer?asset_id=${encodeURIComponent(assetId)}`;
  } catch {
    return null;
  }
}

async function clickBulkUpload(page, run) {
  if (await clickVisible(page, bulkUploadLocators(page), run, 'bulk_upload_reels_click')) return;
  if (await clickTextElement(page, BULK_UPLOAD_REELS_RE, run, 'bulk_upload_reels_text_click')) return;

  await openCreatePostMenu(page, run);
  if (await clickVisible(page, bulkUploadLocators(page), run, 'bulk_upload_reels_click_after_menu')) return;
  if (await clickTextElement(page, BULK_UPLOAD_REELS_RE, run, 'bulk_upload_reels_text_click_after_menu')) return;

  await screenshotSafe(page, run, { name: 'bulk-upload-menu-not-found' }, `menu-not-found-${Date.now()}`);
  throw new Error('Bulk upload Reels menu item was not found. Confirm the page shows 创建帖子 > 批量上传 Reels.');
}

async function waitForBulkUploadComposer(page, run) {
  await page.waitForURL(/bulk_upload_composer|bulk/i, { timeout: 30000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
  await Promise.race([
    page.locator('input[type="file"]').first().waitFor({ state: 'attached', timeout: 30000 }),
    page.getByText(/添加视频|新增影片|add video|add videos|upload videos/i).first().waitFor({ state: 'visible', timeout: 30000 })
  ]).catch(() => {});
  await run.log('bulk_upload_composer_ready', {
    url: page.url(),
    fileInputCount: await page.locator('input[type="file"]').count().catch(() => -1)
  });
}

function bulkUploadLocators(page) {
  return [
    page.getByRole('menuitem', { name: BULK_UPLOAD_REELS_RE }),
    page.getByRole('button', { name: BULK_UPLOAD_REELS_RE }),
    page.getByRole('link', { name: BULK_UPLOAD_REELS_RE }),
    page.locator('text=/bulk upload reels|bulk upload|批量上传\\s*Reels|批量上传|批量上傳\\s*Reels|批量上傳/i')
  ];
}

async function openCreatePostMenu(page, run) {
  const before = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  if (BULK_UPLOAD_REELS_RE.test(before)) return;

  if (await clickCreatePostDropdown(page, run)) {
    await page.waitForTimeout(1000);
    return;
  }

  throw new Error('Create post dropdown button was not found on the Business Suite content page.');
}

async function clickCreatePostDropdown(page, run) {
  const clicked = await page.evaluate(() => {
    const labelRe = /创建帖子|建立帖子|Create post/i;
    const clickableSelector = 'button, [role="button"], a';
    const candidates = [...document.querySelectorAll(clickableSelector)]
      .map(el => ({
        el,
        rect: el.getBoundingClientRect(),
        text: el.innerText || el.textContent || el.getAttribute('aria-label') || '',
        className: String(el.className || '')
      }))
      .filter(item => {
        const style = window.getComputedStyle(item.el);
        return labelRe.test(item.text)
          && item.className.includes('x1t137rt')
          && item.className.includes('xpdmqnj')
          && item.rect.width >= 28
          && item.rect.width <= 64
          && item.rect.height >= 28
          && item.rect.top < 120
          && style.visibility !== 'hidden'
          && style.display !== 'none';
      })
      .sort((a, b) => b.rect.left - a.rect.left);

    const target = candidates[0];
    if (!target) return null;
    target.el.click();
    return {
      text: target.text.slice(0, 80),
      className: target.className,
      width: Math.round(target.rect.width)
    };
  }).catch(() => null);

  if (!clicked) return false;
  await run.log('create_post_dropdown_click', {
    text: clicked.text,
    width: clicked.width,
    selector: '[role="button"].x1t137rt.xpdmqnj'
  });
  return true;
}

async function clickVisible(page, locators, run, event) {
  for (const locator of locators) {
    const first = locator.first();
    if (await first.isVisible().catch(() => false)) {
      await run.log(event, {});
      await first.click();
      await page.waitForTimeout(1500);
      return true;
    }
  }
  return false;
}

async function clickTextElement(page, pattern, run, event) {
  const clicked = await page.evaluate(source => {
    const re = new RegExp(source, 'i');
    const elements = [...document.querySelectorAll('div, span, a, button, [role="menuitem"], [role="button"]')]
      .map(el => {
        const rect = el.getBoundingClientRect();
        const text = el.innerText || el.textContent || el.getAttribute('aria-label') || '';
        return { el, rect, text, className: String(el.className || ''), role: el.getAttribute('role') || '' };
      })
      .filter(item => {
        const style = window.getComputedStyle(item.el);
        return re.test(item.text)
          && item.rect.width > 8
          && item.rect.height > 8
          && style.visibility !== 'hidden'
          && style.display !== 'none';
      })
      .sort((a, b) => {
        const areaA = a.rect.width * a.rect.height;
        const areaB = b.rect.width * b.rect.height;
        return areaA - areaB;
      });

    const target = elements[0];
    if (!target) return null;
    target.el.click();
    return {
      text: target.text.slice(0, 120),
      className: target.className,
      role: target.role
    };
  }, pattern.source).catch(() => null);

  if (!clicked) return false;
  await run.log(event, {
    text: clicked.text,
    role: clicked.role,
    className: clicked.className.slice(0, 160)
  });
  await page.waitForTimeout(1500);
  return true;
}

async function setUploadFiles(page, videos, run) {
  await page.locator('input[type="file"]').first().waitFor({ state: 'attached', timeout: 30000 }).catch(() => {});

  const directInput = page.locator('input[type="file"]').first();
  if (await directInput.count().catch(() => 0)) {
    const ok = await directInput.setInputFiles(videos).then(async () => {
      await run.log('files_set_on_first_input', { count: videos.length });
      return true;
    }).catch(() => false);
    if (ok) return;
  }

  const chooserPromise = page.waitForEvent('filechooser', { timeout: 10000 }).catch(() => null);
  const uploadTriggers = [
    page.getByRole('button', { name: /添加视频|新增影片|add video|add videos|select|choose|upload|添加|选择|選擇|上传|上傳/i }),
    page.getByText(/添加视频|新增影片|add video|add videos|upload videos/i),
    page.locator('input[type="file"]')
  ];

  for (const trigger of uploadTriggers) {
    const first = trigger.first();
    if (!(await first.count().catch(() => 0))) continue;
    if (await first.evaluate(el => el.tagName.toLowerCase() === 'input').catch(() => false)) {
      await first.setInputFiles(videos);
      await run.log('files_set_on_input', { count: videos.length });
      return;
    }
    if (await first.isVisible().catch(() => false)) {
      await first.click();
      const chooser = await chooserPromise;
      if (chooser) {
        await chooser.setFiles(videos);
        await run.log('files_set_on_chooser', { count: videos.length });
        return;
      }
    }
  }

  const inputs = await page.locator('input[type="file"]').all();
  for (const input of inputs) {
    const ok = await input.setInputFiles(videos).then(async () => {
      await run.log('files_set_on_hidden_input', { count: videos.length });
      return true;
    }).catch(() => false);
    if (ok) return;
  }

  throw new Error('No usable file input or file chooser was found after Bulk upload');
}

async function waitForUploadReady(page, videos, uploadMs, run, target) {
  const startedAt = Date.now();
  let lastLogAt = 0;
  const expectedCount = videos.length;
  while (Date.now() - startedAt < uploadMs) {
    await assertNoSecurityCheckpoint(page, run, target, 'during_upload');
    const snapshot = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const lower = snapshot.toLowerCase();
    const hasUploadingText = UPLOADING_RE.test(snapshot);
    const hasReadyText = READY_RE.test(snapshot);
    const visibleFileCount = videos.filter(file => lower.includes(path.basename(file).toLowerCase())).length;
    const percentCompleteCount = (snapshot.match(/\b100%/g) || []).length;
    const hasCopyrightReadyText = /可以安全发布|safe to publish|未发现版权问题|no copyright issues/i.test(snapshot);

    if (Date.now() - lastLogAt > 30000) {
      await run.log('upload_waiting', {
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
        hasUploadingText,
        hasReadyText,
        visibleFileCount,
        expectedCount,
        percentCompleteCount,
        hasCopyrightReadyText
      });
      lastLogAt = Date.now();
    }

    const allFilesVisible = visibleFileCount >= expectedCount;
    const allFilesLookComplete = percentCompleteCount >= expectedCount || hasCopyrightReadyText;

    if (!hasUploadingText && hasReadyText && allFilesVisible && allFilesLookComplete) {
      await page.waitForTimeout(5000);
      const secondSnapshot = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
      const secondLower = secondSnapshot.toLowerCase();
      const secondVisibleFileCount = videos.filter(file => secondLower.includes(path.basename(file).toLowerCase())).length;
      const secondPercentCompleteCount = (secondSnapshot.match(/\b100%/g) || []).length;
      if (!UPLOADING_RE.test(secondSnapshot) && secondVisibleFileCount >= expectedCount) {
        await run.log('upload_ready_detected', {
          elapsedSec: Math.round((Date.now() - startedAt) / 1000),
          visibleFileCount: secondVisibleFileCount,
          expectedCount,
          percentCompleteCount: secondPercentCompleteCount
        });
        return;
      }
    }

    await page.waitForTimeout(5000);
  }
  throw new Error(`Upload did not reach a ready publish page within ${Math.round(uploadMs / 1000)} seconds`);
}

async function fillReelsDescriptions(page, description, videos, run) {
  const text = String(description || '').trim();
  if (!text) {
    await run.log('description_skipped', { reason: 'empty' });
    return;
  }

  const expectedCount = videos.length;
  const selectors = [
    '[role="textbox"][contenteditable="true"][aria-label*="帖子添加文字"]',
    '[role="textbox"][contenteditable="true"][aria-label*="输入内容"]',
    'div.notranslate._5rpu[role="textbox"][contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    'textarea[placeholder*="描述"]',
    'textarea[aria-label*="描述"]',
    'textarea[placeholder*="Describe"]',
    'textarea[aria-label*="Describe"]',
    '[contenteditable="true"][aria-label*="描述"]',
    '[contenteditable="true"][aria-label*="Describe"]',
    'textarea'
  ];

  let filled = 0;
  const seen = new Set();
  const deadline = Date.now() + 90000;

  while (Date.now() < deadline && filled < expectedCount) {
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
    hasDescription: Boolean(text)
  });

  if (filled < expectedCount) {
    throw new Error(`Only filled ${filled}/${expectedCount} description fields. Please check the upload page layout.`);
  }
}

async function fillOneDescription(page, locator, text) {
  const tagName = await locator.evaluate(el => el.tagName.toLowerCase()).catch(() => '');
  if (tagName === 'textarea' || tagName === 'input') {
    return locator.fill(text).then(() => true).catch(async () => {
      await locator.click().catch(() => {});
      const modifier = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
      await page.keyboard.press(modifier).catch(() => {});
      await page.keyboard.insertText(text).catch(() => {});
      return true;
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

async function assertNoSecurityCheckpoint(page, run, target, stage) {
  const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  if (SECURITY_RE.test(text) || /\/checkpoint|\/login|captcha/i.test(page.url())) {
    await screenshotSafe(page.context(), run, target, `paused-security-${stage}-${Date.now()}`);
    const err = new Error(`Paused because Facebook appears to require login/security verification at stage: ${stage}`);
    err.code = 'PAUSED_SECURITY';
    throw err;
  }
}

async function verifyPublishNotClicked(page, run) {
  const buttons = page.getByRole('button', { name: PUBLISH_BUTTON_RE });
  const count = await buttons.count().catch(() => 0);
  await run.log('publish_button_check', { visibleCandidateCount: count });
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

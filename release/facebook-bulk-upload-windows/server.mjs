#!/usr/bin/env node

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import {
  createUploadJobRecord,
  finishUploadJobRecord,
  getReservedVideoKeys,
  getRunnablePage,
  getSettings,
  getVideoStatusMap,
  importPagesFromText,
  listAccountsWithPages,
  markPageVideosWaitingPublish,
  markPageVideosPublished,
  markJobSelectedVideosFailed,
  recordSelectedVideos,
  resetDailyTaskMarks,
  syncBrowsers,
  updateSettings,
  updatePageStatus,
  upsertPage
} from './lib/db.mjs';

const ROOT = process.cwd();
const PUBLIC_DIR = path.join(ROOT, 'public');
const RUNS_DIR = path.join(ROOT, 'runs');
const DEFAULT_BIT_API = 'http://127.0.0.1:54345';
const PORT = Number(process.env.PORT || 8787);
const APP_VERSION = 'v2026.07.16.18';

const jobs = new Map();

await fs.mkdir(RUNS_DIR, { recursive: true });

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    await serveStatic(req, res, url);
  } catch (err) {
    sendJson(res, 500, { error: err.message || String(err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Facebook bulk upload UI: http://127.0.0.1:${PORT}`);
});

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/version') {
    sendJson(res, 200, { version: APP_VERSION });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/browsers') {
    const bitApiBase = url.searchParams.get('bitApiBase') || DEFAULT_BIT_API;
    const data = await bitPost(bitApiBase, '/browser/list', { page: 0, pageSize: 100 });
    const browsers = (data.data?.list || []).map(publicBrowser);
    syncBrowsers(browsers);
    sendJson(res, 200, { browsers });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/accounts') {
    sendJson(res, 200, { accounts: listAccountsWithPages() });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/settings') {
    sendJson(res, 200, { settings: getSettings() });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/settings') {
    const body = await readBody(req);
    sendJson(res, 200, { settings: updateSettings(body) });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/pages') {
    const body = await readBody(req);
    const page = upsertPage(body);
    sendJson(res, 200, { page, accounts: listAccountsWithPages() });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/pages-template.txt') {
    sendText(res, 200, [
      '# 每行一个公共主页，格式：浏览器seq 主页asset_id 主页名称 状态',
      '# 状态可省略，默认 active。支持 active / disabled / permission_lost / checkpoint / error',
      '# 也可以用 | 分隔，或者第二列直接粘贴包含 asset_id 的 Facebook 链接',
      '121 1277019245485899 主页A active',
      '121|1233046259888375|主页B|active',
      '120 https://business.facebook.com/latest/bulk_upload_composer?asset_id=1192873387241587 主页C'
    ].join('\n'));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/pages/import-txt') {
    const body = await readBody(req);
    const result = importPagesFromText(body.text || '');
    sendJson(res, 200, { ...result, accounts: listAccountsWithPages() });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/page-create/open') {
    const body = await readBody(req);
    const result = await openPageCreationAssistant(body);
    sendJson(res, 200, result);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/page-create/detect') {
    const body = await readBody(req);
    const result = await detectCreatedFacebookPage(body);
    sendJson(res, 200, result);
    return;
  }

  const pageStatusMatch = url.pathname.match(/^\/api\/pages\/(\d+)\/status$/);
  if (req.method === 'POST' && pageStatusMatch) {
    const body = await readBody(req);
    const page = updatePageStatus(pageStatusMatch[1], body);
    sendJson(res, 200, { page, accounts: listAccountsWithPages() });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/videos') {
    const dir = url.searchParams.get('dir') || '';
    const max = Number(url.searchParams.get('max') || 5);
    const videos = await listVideos(dir, max);
    sendJson(res, 200, { videos });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/video-status') {
    const dir = url.searchParams.get('dir') || '';
    const videos = await listVideoStatuses(dir);
    sendJson(res, 200, { videos });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/reset-day') {
    const runningJobs = [...jobs.values()].filter(job => job.status === 'running' && !job.finishedAt);
    if (runningJobs.length) {
      sendJson(res, 409, { error: `还有 ${runningJobs.length} 个任务运行中，请先等任务结束或停止后再重置` });
      return;
    }
    const result = resetDailyTaskMarks();
    jobs.clear();
    sendJson(res, 200, { ...result, accounts: listAccountsWithPages() });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/jobs') {
    const body = await readBody(req);
    const job = await startJob(body);
    sendJson(res, 200, publicJob(job));
    return;
  }

  const confirmMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/confirm$/);
  if (req.method === 'POST' && confirmMatch) {
    const job = jobs.get(confirmMatch[1]);
    if (!job) return sendJson(res, 404, { error: 'Job not found' });
    if (job.child?.stdin?.writable) {
      job.child.stdin.write('yes\n');
      pushLog(job, 'manual_confirm_sent', '已发送人工发布确认');
    }
    if (job.pageId) markPageVideosPublished(job.pageId);
    sendJson(res, 200, publicJob(job));
    return;
  }

  const stopMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/stop$/);
  if (req.method === 'POST' && stopMatch) {
    const job = jobs.get(stopMatch[1]);
    if (!job) return sendJson(res, 404, { error: 'Job not found' });
    if (job.child && !job.finishedAt) {
      job.status = 'stopped';
      job.finishedAt = new Date().toISOString();
      job.child.kill('SIGTERM');
      pushLog(job, 'stop_requested', '已请求停止任务');
    }
    sendJson(res, 200, publicJob(job));
    return;
  }

  const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (req.method === 'GET' && jobMatch) {
    const job = jobs.get(jobMatch[1]);
    if (!job) return sendJson(res, 404, { error: 'Job not found' });
    sendJson(res, 200, publicJob(job));
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

function publicBrowser(browser) {
  return {
    id: browser.id,
    seq: browser.seq,
    name: browser.name || '',
    platform: browser.platform || '',
    platformIcon: browser.platformIcon || '',
    status: browser.status,
    closeTime: browser.closeTime || '',
    operTime: browser.operTime || ''
  };
}

async function openPageCreationAssistant(body) {
  const bitApiBase = body.bitApiBase || DEFAULT_BIT_API;
  const browserId = String(body.browserId || '').trim();
  if (!browserId) throw new Error('请先选择比特浏览器窗口');

  const pageName = String(body.pageName || '').trim();
  if (!pageName) throw new Error('请填写要创建的主页名称');

  const createUrl = String(body.createUrl || 'https://www.facebook.com/pages/creation/').trim();
  const opened = await bitPost(bitApiBase, '/browser/open', { id: browserId });
  if (!opened.data?.ws) throw new Error(`比特浏览器打开失败：${JSON.stringify(opened).slice(0, 500)}`);

  const browser = await chromium.connectOverCDP(opened.data.ws);
  const context = browser.contexts()[0] || await browser.newContext();
  const page = await context.newPage();
  await page.goto(createUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2500);

  const fillResult = await fillPageCreationDraft(page, {
    pageName,
    bio: String(body.bio || '').trim()
  });
  const categoryResult = await selectPageCreationCategory(page, String(body.category || '').trim());

  return {
    ok: true,
    url: page.url(),
    browser: {
      seq: opened.data?.seq,
      name: opened.data?.name || '',
      id: browserId
    },
    fillResult: {
      ...fillResult,
      category: categoryResult
    }
  };
}

async function detectCreatedFacebookPage(body) {
  const bitApiBase = body.bitApiBase || DEFAULT_BIT_API;
  const browserId = String(body.browserId || '').trim();
  if (!browserId) throw new Error('请先选择比特浏览器窗口');

  const opened = await bitPost(bitApiBase, '/browser/open', { id: browserId });
  if (!opened.data?.ws) throw new Error(`比特浏览器打开失败：${JSON.stringify(opened).slice(0, 500)}`);

  const browser = await chromium.connectOverCDP(opened.data.ws);
  const context = browser.contexts()[0] || await browser.newContext();
  const pages = context.pages().filter(page => !page.isClosed?.());
  const scans = [];
  for (const page of pages) {
    scans.push(await scanFacebookPageIdentity(page).catch(err => ({ url: page.url(), error: err.message })));
  }
  const match = scans.find(item => item.assetId && /facebook\.com|business\.facebook\.com/i.test(item.url || ''))
    || scans.find(item => item.assetId);
  if (!match?.assetId) {
    throw new Error('没有检测到新主页 ID。请确认当前比特窗口停在刚创建成功的 Facebook 主页或 Business Suite 页面。');
  }

  return {
    assetId: match.assetId,
    pageName: match.pageName || '',
    sourceUrl: match.sourceUrl || match.url || '',
    uploadUrl: `https://business.facebook.com/latest/bulk_upload_composer?asset_id=${encodeURIComponent(match.assetId)}`,
    scans
  };
}

async function scanFacebookPageIdentity(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
  return page.evaluate(() => {
    const extractId = value => {
      const raw = String(value || '').trim();
      if (!raw) return '';
      try {
        const url = new URL(raw, window.location.href);
        const direct = url.searchParams.get('asset_id')
          || url.searchParams.get('page_id')
          || url.searchParams.get('id');
        if (direct && /^\d{5,}$/.test(direct)) return direct;
        const pathMatch = url.pathname.match(/\/(?:pages|profile\.php|page)\/(?:[^/]+\/)?(\d{5,})/i);
        if (pathMatch) return pathMatch[1];
      } catch {}
      const textMatch = raw.match(/(?:asset_id|page_id|id)=(\d{5,})/i);
      return textMatch ? textMatch[1] : '';
    };

    const currentUrl = window.location.href;
    const currentId = extractId(currentUrl);
    const links = [...document.querySelectorAll('a[href]')]
      .map(link => link.href)
      .filter(Boolean)
      .slice(0, 300);
    const linkMatch = links
      .map(href => ({ href, id: extractId(href) }))
      .find(item => item.id);
    const title = String(document.title || '').replace(/\s*\|\s*Facebook.*$/i, '').trim();
    const h1 = [...document.querySelectorAll('h1, [role="heading"]')]
      .map(el => String(el.textContent || '').trim())
      .find(text => text && text.length <= 80) || '';

    return {
      url: currentUrl,
      assetId: currentId || linkMatch?.id || '',
      sourceUrl: currentId ? currentUrl : linkMatch?.href || '',
      pageName: h1 || title
    };
  });
}

async function fillPageCreationDraft(page, draft) {
  return page.evaluate(({ pageName, bio }) => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width >= 120
        && rect.height >= 20
        && style.visibility !== 'hidden'
        && style.display !== 'none'
        && el.getAttribute('aria-hidden') !== 'true'
        && !el.disabled;
    };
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
      element.focus();
      element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: nextValue }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const fields = [...document.querySelectorAll('textarea, input:not([type]), input[type="text"], [contenteditable="true"], [role="textbox"], [aria-multiline="true"]')]
      .filter(el => {
        const type = String(el.getAttribute('type') || '').toLowerCase();
        const tag = el.tagName.toLowerCase();
        return isVisible(el)
          && type !== 'search'
          && type !== 'file'
          && tag !== 'button'
          && String(el.value || el.textContent || '').trim().length < 300;
      })
      .map(el => ({ el, rect: el.getBoundingClientRect(), tag: el.tagName.toLowerCase() }))
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);

    const assignments = [];
    const used = new Set();
    const fillAt = (index, value, label) => {
      if (!value || !fields[index] || used.has(index)) return false;
      setNativeValue(fields[index].el, value);
      used.add(index);
      assignments.push({ label, index, valueLength: value.length });
      return true;
    };

    fillAt(0, pageName, 'pageName');

    if (bio) {
      const bioIndex = fields.findIndex((item, index) => !used.has(index)
        && (item.tag === 'textarea' || item.rect.height >= 48 || item.el.getAttribute('aria-multiline') === 'true'));
      fillAt(bioIndex >= 0 ? bioIndex : 1, bio, 'bio');
    }

    return {
      fieldCount: fields.length,
      assignments
    };
  }, draft).catch(err => ({ fieldCount: 0, assignments: [], error: err.message }));
}

async function selectPageCreationCategory(page, category) {
  if (!category) return { ok: false, reason: 'empty' };

  const key = await page.evaluate(() => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width >= 180
        && rect.height >= 42
        && style.visibility !== 'hidden'
        && style.display !== 'none'
        && el.getAttribute('aria-hidden') !== 'true'
        && !el.disabled;
    };
    const fields = [...document.querySelectorAll('input:not([type]), input[type="text"], [role="combobox"], [role="textbox"], [contenteditable="true"]')]
      .filter(isVisible)
      .map(el => ({ el, rect: el.getBoundingClientRect(), text: String(el.value || el.textContent || '').trim() }))
      .filter(item => item.text.length < 200)
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
    const target = fields[1]?.el || fields[0]?.el;
    if (!target) return '';
    const id = `codex-create-category-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-create-category', id);
    return id;
  }).catch(() => '');

  if (!key) return { ok: false, reason: 'field_not_found' };
  const locator = page.locator(`[data-codex-create-category="${key}"]`).first();
  await locator.click({ timeout: 10000 }).catch(() => null);
  const modifier = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
  await page.keyboard.press(modifier).catch(() => null);
  await page.keyboard.insertText(category).catch(() => null);
  await page.waitForTimeout(1800);

  const selected = await page.evaluate(searchText => {
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width >= 80
        && rect.height >= 18
        && style.visibility !== 'hidden'
        && style.display !== 'none'
        && el.getAttribute('aria-hidden') !== 'true';
    };
    const input = document.querySelector('[data-codex-create-category]');
    const inputRect = input?.getBoundingClientRect();
    const lower = String(searchText || '').toLowerCase();
    const candidates = [...document.querySelectorAll('[role="option"], [role="listbox"] [role="button"], [role="menuitem"], li, div[tabindex]')]
      .filter(isVisible)
      .map(el => ({ el, rect: el.getBoundingClientRect(), text: String(el.textContent || '').trim() }))
      .filter(item => item.text && item.text.length <= 120)
      .filter(item => !inputRect || item.rect.top >= inputRect.top)
      .sort((a, b) => {
        const aExact = a.text.toLowerCase().includes(lower) ? 0 : 1;
        const bExact = b.text.toLowerCase().includes(lower) ? 0 : 1;
        return aExact - bExact || a.rect.top - b.rect.top || a.rect.left - b.rect.left;
      });
    const target = candidates[0]?.el;
    if (!target) return false;
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    target.click();
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return true;
  }, category).catch(() => false);

  if (!selected) {
    await page.keyboard.press('ArrowDown').catch(() => null);
    await page.keyboard.press('Enter').catch(() => null);
    await page.waitForTimeout(800);
  }

  return { ok: true, selected };
}

async function startJob(body) {
  const id = `job-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const page = body.pageId ? getRunnablePage(body.pageId) : null;
  if (body.pageId) validateRunnablePage(page);
  const settings = getSettings();
  const selectedVideos = page && !body.dryRun ? await listVideos(settings.videoDir, settings.maxVideos) : [];
  if (page && !body.dryRun && !selectedVideos.length) throw new Error('视频目录没有可用 MP4，可能都已上传或已被其他任务占用');
  const config = buildConfig(body, page, settings);
  if (page && !body.dryRun) {
    config.targets[0].videoFiles = selectedVideos.map(video => video.path);
  }
  const configPath = path.join(RUNS_DIR, `${id}.json`);
  await fs.writeFile(configPath, JSON.stringify(config, null, 2));

  const args = ['scripts/facebook-bulk-upload.mjs', '--config', configPath];
  if (body.dryRun) args.push('--dry-run');

  const job = {
    id,
    dryRun: Boolean(body.dryRun),
    configPath,
    status: 'running',
    pageId: page?.id || null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    logs: []
  };
  jobs.set(id, job);
  if (page) createUploadJobRecord({ externalJobId: id, page });
  if (page && !body.dryRun) {
    recordSelectedVideos({
      pageId: page.id,
      externalJobId: id,
      videos: selectedVideos,
      description: settings.description
    });
  }

  pushLog(job, 'job_started', body.dryRun ? '开始干跑检查' : '开始上传任务');
  if (page) pushLog(job, 'page_loaded', `${page.browser_name} / ${page.page_name}`);

  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  job.child = child;

  child.stdout.on('data', chunk => appendProcessLog(job, chunk, 'stdout'));
  child.stderr.on('data', chunk => appendProcessLog(job, chunk, 'stderr'));
  child.on('exit', code => {
    job.exitCode = code;
    job.finishedAt = job.finishedAt || new Date().toISOString();
    if (job.status !== 'stopped') {
      job.status = code === 0 ? 'finished' : code === 2 ? 'paused_security' : 'failed';
    }
    if (page) {
      finishUploadJobRecord(id, job.status, code === 0 ? '' : lastErrorLine(job));
      if (job.status === 'paused_security') {
        markJobSelectedVideosFailed(id);
        updatePageStatus(page.id, { status: 'checkpoint', lastError: lastErrorLine(job) });
      } else if (job.status === 'failed') {
        markJobSelectedVideosFailed(id);
        updatePageStatus(page.id, { status: 'error', lastError: lastErrorLine(job) });
      } else if (job.status === 'finished') {
        updatePageStatus(page.id, { status: 'active', lastError: '' });
      }
    }
    pushLog(job, 'job_finished', `任务结束，退出码 ${code}`);
  });

  return job;
}

function validateRunnablePage(page) {
  if (!page) throw new Error('主页不存在');
  if (!page.account_enabled) throw new Error('所属账号已停用，跳过');
  if (!page.enabled) throw new Error('主页已停用，跳过');
  if (['login_failed', 'checkpoint', 'disabled'].includes(page.account_status)) throw new Error(`账号状态为 ${page.account_status}，跳过`);
  if (['permission_lost', 'not_found', 'disabled', 'checkpoint'].includes(page.status)) throw new Error(`主页状态为 ${page.status}，跳过`);
}

function buildConfig(body, page = null, settings = getSettings()) {
  const target = page ? {
    name: `${page.seq || ''}-${page.browser_name || ''}-${page.page_name}`,
    browserId: page.browser_id,
    contentUrl: page.upload_url,
    videoDir: settings.videoDir,
    description: settings.description
  } : (body.target || {});
  if (!target.browserId) throw new Error('请选择比特浏览器窗口');
  if (!target.contentUrl) throw new Error('请填写 Facebook Content 页面 URL');
  if (!target.videoDir) throw new Error('请填写 MP4 视频目录');

  return {
    bitApiBase: body.bitApiBase || DEFAULT_BIT_API,
    maxVideos: Math.min(Number(page ? settings.maxVideos : body.maxVideos || 5), 5),
    publishing: {
      mode: settings.publishMode || 'now',
      action: settings.publishAction || 'manual',
      date: settings.scheduleDate || '',
      time: settings.scheduleTime || '09:00',
      random: Number(settings.scheduleRandomMinutes || 0) > 0,
      randomMinutes: Number(settings.scheduleRandomMinutes || 0),
      rows: settings.scheduleRows || []
    },
    runAllTargets: false,
    waitForManualPublishConfirmation: !body.dryRun,
    targets: [
      {
        name: target.name || 'ui-task',
        browserId: target.browserId,
        contentUrl: target.contentUrl,
        videoDir: target.videoDir,
        description: target.description || ''
      }
    ],
    timeouts: {
      navigationMs: Number(body.timeouts?.navigationMs || 90000),
      uploadMs: Number(body.timeouts?.uploadMs || 1800000)
    }
  };
}

function lastErrorLine(job) {
  return [...job.logs].reverse().find(row => row.type === 'stderr')?.message || '';
}

async function listVideos(dir, max) {
  if (!dir) return [];
  const candidates = await listMp4Candidates(dir);
  const reservedKeys = getReservedVideoKeys(candidates.map(video => video.videoKey));
  return candidates
    .filter(video => !reservedKeys.has(video.videoKey))
    .slice(0, Math.min(max, 5));
}

async function listVideoStatuses(dir) {
  if (!dir) return [];
  const candidates = await listMp4Candidates(dir);
  const statusMap = getVideoStatusMap(candidates.map(video => video.videoKey));
  return candidates.map(video => {
    const row = statusMap.get(video.videoKey);
    return {
      ...video,
      status: row?.status || 'available',
      pageName: row?.page_name || '',
      assetId: row?.asset_id || '',
      jobId: row?.external_job_id || '',
      createdAt: row?.created_at || '',
      uploadedAt: row?.uploaded_at || '',
      manualPublishedAt: row?.manual_published_at || ''
    };
  });
}

async function listMp4Candidates(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = entries
    .filter(entry => entry.isFile() && /\.mp4$/i.test(entry.name))
    .map(entry => ({ name: entry.name, path: path.join(dir, entry.name) }));
  const candidates = await Promise.all(files.map(async file => {
    let size = 0;
    let mtimeMs = 0;
    try {
      const stat = await fs.stat(file.path);
      size = stat.size;
      mtimeMs = Math.round(stat.mtimeMs);
    } catch {}
    return {
      ...file,
      size,
      mtimeMs,
      videoKey: makeVideoKey(file.path, size, mtimeMs)
    };
  }));
  return candidates
    .sort((a, b) => a.name.localeCompare(b.name));
}

function makeVideoKey(videoPath, size, mtimeMs) {
  return `${videoPath}::${Number(size || 0)}::${Number(mtimeMs || 0)}`;
}

async function bitPost(bitApiBase, route, body) {
  let response;
  try {
    response = await fetch(`${bitApiBase}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (err) {
    throw new Error(`无法连接比特浏览器 Local API：${err.message}`);
  }
  const text = await response.text();
  const data = JSON.parse(text);
  if (!data.success) throw new Error(`比特浏览器接口返回失败：${text.slice(0, 500)}`);
  return data;
}

function appendProcessLog(job, chunk, stream) {
  const text = chunk.toString();
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    pushLog(job, stream, line);
    if (job.pageId && /manual_publish_required|manual_schedule_required/.test(line)) {
      markPageVideosWaitingPublish(job.pageId);
    }
    if (job.pageId && /auto_publish_clicked/.test(line)) {
      markPageVideosPublished(job.pageId);
    }
  }
}

function pushLog(job, type, message) {
  job.logs.push({
    at: new Date().toISOString(),
    type,
    message
  });
  if (job.logs.length > 500) job.logs.splice(0, job.logs.length - 500);
}

function publicJob(job) {
  return {
    id: job.id,
    dryRun: job.dryRun,
    pageId: job.pageId,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    logs: job.logs
  };
}

async function serveStatic(req, res, url) {
  const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
  const rawPath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!rawPath.startsWith(PUBLIC_DIR)) return sendText(res, 403, 'Forbidden');

  let file;
  try {
    file = await fs.readFile(rawPath);
  } catch {
    return sendText(res, 404, 'Not found');
  }

  const ext = path.extname(rawPath);
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml'
  };
  res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream' });
  res.end(file);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

export const __filename = fileURLToPath(import.meta.url);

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
  replaceAccountPages,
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
const APP_VERSION = 'v2026.07.18.10';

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

  if (req.method === 'POST' && url.pathname === '/api/pages/import-file') {
    const body = await readBody(req);
    const filePath = String(body.path || getSettings().pagesTxtPath || '').trim();
    if (!filePath) throw new Error('请先填写主页 TXT 文件路径');
    const text = await fs.readFile(filePath, 'utf8');
    const result = importPagesFromText(text, { replaceAll: true });
    const settings = updateSettings({ ...getSettings(), pagesTxtPath: filePath });
    sendJson(res, 200, { ...result, filePath, settings, accounts: listAccountsWithPages() });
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

  if (req.method === 'POST' && url.pathname === '/api/pages/discover') {
    const body = await readBody(req);
    const result = await discoverAccountPages(body);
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
  const match = scans.find(item => item.assetId && item.source === 'page_profile')
    || scans.find(item => item.assetId && item.confidence === 'high')
    || scans.find(item => item.assetId && item.confidence === 'medium');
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

async function discoverAccountPages(body) {
  const bitApiBase = body.bitApiBase || DEFAULT_BIT_API;
  const browserId = String(body.browserId || '').trim();
  if (!browserId) throw new Error('请先选择比特浏览器窗口');

  const opened = await bitPost(bitApiBase, '/browser/open', { id: browserId });
  if (!opened.data?.ws) throw new Error(`比特浏览器打开失败：${JSON.stringify(opened).slice(0, 500)}`);

  const browser = await chromium.connectOverCDP(opened.data.ws);
  const context = browser.contexts()[0] || await browser.newContext();
  const fallbackScanUrls = [
    'https://business.facebook.com/latest/home',
    'https://business.facebook.com/latest/content_management'
  ];
  const discovered = new Map();
  const scanResults = [];

  for (const existingPage of context.pages().filter(page => !page.isClosed?.())) {
    const result = await scanFacebookPageIdentity(existingPage).catch(err => ({ url: existingPage.url(), error: err.message }));
    scanResults.push({ ...result, scanType: 'open_tab_observed' });
  }

  const scanPage = await context.newPage();
  await scanFacebookYourPagesCards(scanPage, discovered, scanResults);

  if (!discovered.size) {
    for (const scanUrl of fallbackScanUrls) {
      await scanPage.goto(scanUrl, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => null);
      await scanPage.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
      await scanPage.waitForTimeout(2500);
      await collectDiscoveredFromPage(scanPage, discovered, scanResults, 'fallback_scan_url');
      for (let i = 0; i < 2; i += 1) {
        await scanPage.mouse.wheel(0, 1800).catch(() => {});
        await scanPage.waitForTimeout(900);
        await collectDiscoveredFromPage(scanPage, discovered, scanResults, 'fallback_scroll_scan');
      }
    }
    await scanBusinessSuitePageSwitcher(scanPage, discovered, scanResults);
  }

  await scanPage.close({ runBeforeUnload: false }).catch(() => {});

  const discoveredValues = [...discovered.values()];
  const hasBusinessSuitePages = discoveredValues.some(item => item.source === 'your_pages_business_suite');
  const pages = discoveredValues
    .filter(item => hasBusinessSuitePages
      ? item.source === 'your_pages_business_suite'
      : isTrustedDiscoveredPage(item) || !discoveredValues.some(other => isTrustedDiscoveredPage(other)))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  if (!pages.length && scanResults.some(item => item.blockedReason === 'ad_or_checkpoint')) {
    throw new Error('该账号进入广告认证、手机号验证或广告创建页面，已停止扫描，未保存主页。请打开真实 Facebook 主页后再点“扫描该账号主页”。');
  }
  if (!pages.length) {
    throw new Error('没有扫描到任何主页，已保留该账号原来的主页绑定。请确认 Facebook 的“你的主页”列表已加载出来后重试。');
  }
  const replacement = replaceAccountPages(browserId, pages.map(item => ({
    pageName: item.name || `Page ${item.assetId}`,
    assetId: item.assetId,
    businessUrl: item.sourceUrl || `https://business.facebook.com/latest/home?asset_id=${encodeURIComponent(item.assetId)}`,
    enabled: true,
    status: 'active'
  })));

  return {
    discovered: pages,
    imported: replacement.saved.length,
    cleared: replacement.cleared,
    accounts: listAccountsWithPages(),
    scanResults
  };
}

function isTrustedDiscoveredPage(item) {
  return ['your_pages_business_suite', 'your_pages_detail', 'page_profile', 'page_profile_link', 'page_profile_html', 'page_path_html'].includes(item.source);
}

async function scanFacebookYourPagesCards(page, discovered, scanResults) {
  await page.goto('https://www.facebook.com/pages/?category=your_pages', { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => null);
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(2500);

  const candidates = new Map();
  for (let round = 0; round < 3; round += 1) {
    const items = await page.evaluate(() => {
      const normalizeText = text => String(text || '').replace(/\s+/g, ' ').trim();
      const controlSplit = /通知|消息|创建帖子|推广|创建广告|promote|notification|message|create post|boost|advertise/i;
      const controlOnly = /^(通知|消息|创建帖子|推广|创建广告|promote|notification|message|create post|boost|advertise|home|pages|\.\.\.)$/i;
      const isFacebookPageHref = href => {
        try {
          const url = new URL(href, window.location.href);
          if (!/facebook\.com$/i.test(url.hostname) && !/\.facebook\.com$/i.test(url.hostname)) return false;
          if (/\/groups\/|\/events\/|\/watch\/|\/marketplace\/|\/friends\/|\/messages\/|\/notifications\//i.test(url.pathname)) return false;
          if (/\/pages\/creation|\/pages\/?$|\/pages\/?\?category=/i.test(`${url.pathname}${url.search}`)) return false;
          return /\/profile\.php|\/pages\/|^\/[A-Za-z0-9_.-]+\/?$/i.test(url.pathname);
        } catch {
          return false;
        }
      };
      const cleanName = text => {
        const value = normalizeText(text);
        const first = normalizeText(value.split(controlSplit)[0] || value);
        return first.replace(/^管理的公共主页\s*/i, '').trim();
      };
      const anchors = [...document.querySelectorAll('a[href]')];
      const results = [];
      const addResult = item => {
        if (!item.name || controlOnly.test(item.name) || item.name.length > 100) return;
        results.push(item);
      };
      for (const anchor of anchors) {
        const rect = anchor.getBoundingClientRect();
        const href = anchor.href;
        if (!href || !isFacebookPageHref(href)) continue;
        if (rect.width < 16 || rect.height < 12 || rect.top <= 60) continue;
        const rawText = normalizeText(anchor.textContent || anchor.getAttribute('aria-label') || anchor.getAttribute('title'));
        const card = anchor.closest('[role="article"], [data-pagelet], div');
        const cardText = normalizeText(card?.textContent || rawText);
        const name = cleanName(rawText) || cleanName(cardText);
        addResult({ href, name, cardText: cleanName(cardText) || name, top: rect.top, left: rect.left, width: rect.width, height: rect.height, clickByTitle: true });
      }
      for (const el of [...document.querySelectorAll('h1, h2, h3, strong, span, div[role="heading"], a[role="link"]')]) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 18 || rect.top <= 150 || rect.left < 240) continue;
        const style = window.getComputedStyle(el);
        const fontSize = Number.parseFloat(style.fontSize || '0');
        const fontWeight = Number.parseInt(style.fontWeight || '400', 10);
        if (fontSize < 18 && fontWeight < 600) continue;
        const name = cleanName(el.textContent || el.getAttribute('aria-label') || el.getAttribute('title'));
        if (!name || name.length > 80 || controlOnly.test(name)) continue;
        const href = el.closest('a[href]')?.href || '';
        addResult({ href: isFacebookPageHref(href) ? href : '', name, cardText: name, top: rect.top, left: rect.left, width: rect.width, height: rect.height, clickByTitle: true });
      }
      const seen = new Set();
      return results
        .sort((a, b) => (a.top - b.top) || (a.left - b.left) || b.name.length - a.name.length)
        .filter(item => {
          const key = item.name;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, 40);
    }).catch(() => []);

    for (const item of items) {
      if (!candidates.has(item.href)) candidates.set(item.href, item);
    }
    await page.mouse.wheel(0, 1600).catch(() => {});
    await page.waitForTimeout(700);
  }

  scanResults.push({
    url: page.url(),
    title: await page.title().catch(() => ''),
    pages: [],
    scanType: 'your_pages_candidates',
    candidateCount: candidates.size
  });

  const detailPage = await page.context().newPage().catch(() => null);
  if (!detailPage) return;
  let opened = 0;
  const orderedCandidates = [...candidates.values()]
    .filter(item => !item.href || !/\/posts\/|\/photos\/|\/videos\/|\/reel\//i.test(item.href))
    .sort((a, b) => (a.top - b.top) || (a.left - b.left))
    .slice(0, 12);
  for (const candidate of orderedCandidates) {
    opened += 1;
    const openedByTitle = await openFacebookPageFromYourPagesTitle(detailPage, candidate);
    if (!openedByTitle.ok && candidate.href) {
      await detailPage.goto(candidate.href, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
    }
    await detailPage.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await detailPage.waitForTimeout(1200);

    const businessIdentity = await openMetaBusinessSuiteFromPage(detailPage)
      .then(async result => {
        const identity = await scanFacebookPageIdentity(detailPage).catch(err => ({ url: detailPage.url(), error: err.message }));
        return { ...identity, businessSuiteOpen: result };
      })
      .catch(err => ({ url: detailPage.url(), error: err.message, businessSuiteOpen: { ok: false, error: err.message } }));
    scanResults.push({ ...businessIdentity, scanType: 'your_pages_business_suite', candidateHref: candidate.href, candidateName: candidate.name || candidate.cardText || '' });
    if (businessIdentity.assetId && /business\.facebook\.com/i.test(businessIdentity.sourceUrl || businessIdentity.url || '')) {
      const item = {
        assetId: businessIdentity.assetId,
        name: candidate.name || candidate.cardText || businessIdentity.pageName || `Page ${businessIdentity.assetId}`,
        sourceUrl: businessIdentity.sourceUrl || businessIdentity.url || candidate.href,
        source: 'your_pages_business_suite'
      };
      const current = discovered.get(item.assetId);
      if (!current || scoreDiscoveredPage(item) > scoreDiscoveredPage(current)) discovered.set(item.assetId, item);
      continue;
    }

    const identity = await scanFacebookPageIdentity(detailPage).catch(err => ({ url: detailPage.url(), error: err.message }));
    scanResults.push({ ...identity, scanType: 'your_pages_detail_fallback', candidateHref: candidate.href, candidateName: candidate.name || candidate.cardText || '' });
    const links = await scanManagedPageLinks(detailPage).catch(err => ({ url: detailPage.url(), pages: [], error: err.message }));
    scanResults.push({ ...links, scanType: 'your_pages_detail_links', candidateHref: candidate.href, candidateName: candidate.name || candidate.cardText || '' });
    for (const linkItem of links.pages || []) {
      const item = {
        ...linkItem,
        name: linkItem.name || candidate.name || candidate.cardText || `Page ${linkItem.assetId}`,
        source: linkItem.source === 'asset_link' ? 'your_pages_detail_asset' : linkItem.source
      };
      const current = discovered.get(item.assetId);
      if (!current || scoreDiscoveredPage(item) > scoreDiscoveredPage(current)) discovered.set(item.assetId, item);
    }
    if (opened % 6 === 0) await page.waitForTimeout(400);
  }
  await detailPage.close({ runBeforeUnload: false }).catch(() => {});
}

async function openFacebookPageFromYourPagesTitle(page, candidate) {
  const name = String(candidate.name || candidate.cardText || '').trim();
  if (!name) return { ok: false, reason: 'empty_name' };
  await page.goto('https://www.facebook.com/pages/?category=your_pages', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
  await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
  await page.waitForTimeout(900);
  const key = await page.evaluate(targetName => {
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const isVisible = el => {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width >= 40
        && rect.height >= 16
        && rect.top > 80
        && style.visibility !== 'hidden'
        && style.display !== 'none';
    };
    const sameName = text => normalize(text) === normalize(targetName);
    const candidates = [...document.querySelectorAll('a, h1, h2, h3, strong, span, div[role="heading"], div')]
      .filter(isVisible)
      .map(el => ({ el, text: normalize(el.textContent || el.getAttribute('aria-label') || el.getAttribute('title')), rect: el.getBoundingClientRect() }))
      .filter(item => sameName(item.text))
      .sort((a, b) => {
        const aAnchor = a.el.closest('a[href]') ? 0 : 1;
        const bAnchor = b.el.closest('a[href]') ? 0 : 1;
        return aAnchor - bAnchor || a.rect.top - b.rect.top || a.rect.left - b.rect.left;
      });
    const base = candidates[0]?.el;
    const target = base?.closest('a[href], [role="link"], [role="button"]') || base;
    if (!target) return '';
    const id = `codex-page-title-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-page-title', id);
    return id;
  }, name).catch(() => '');
  if (!key) return { ok: false, reason: 'title_not_found', name };
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {}),
    page.locator(`[data-codex-page-title="${key}"]`).click({ timeout: 8000 }).catch(() => null)
  ]);
  await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
  await page.waitForTimeout(1000);
  return { ok: !/\/pages\/\?category=your_pages/i.test(page.url()), method: 'title_click', name, url: page.url() };
}

async function openMetaBusinessSuiteFromPage(page) {
  const businessHref = await page.evaluate(() => {
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const anchors = [...document.querySelectorAll('a[href]')];
    const direct = anchors
      .map(anchor => ({
        href: anchor.href,
        text: normalize(anchor.textContent || anchor.getAttribute('aria-label') || anchor.getAttribute('title')),
        rect: anchor.getBoundingClientRect()
      }))
      .filter(item => item.href && /business\.facebook\.com/i.test(item.href))
      .filter(item => !/meta_verified|verified_landing|consolidatedad|adsmanager|\/ads\//i.test(item.href))
      .filter(item => /Meta Business Suite|Business Suite|商务管理平台/i.test(item.text) || /mbs_button|manage_page.*mbs|\/latest\/?\?[^#]*asset_id=/i.test(item.href))
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)[0];
    return direct?.href || '';
  }).catch(() => '');

  if (businessHref) {
    await page.goto(businessHref, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1200);
    return { ok: true, method: 'href', href: businessHref, url: page.url() };
  }

  const key = await page.evaluate(() => {
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const candidates = [...document.querySelectorAll('a, button, [role="button"]')]
      .map(el => ({ el, text: normalize(el.textContent || el.getAttribute('aria-label') || el.getAttribute('title')), rect: el.getBoundingClientRect() }))
      .filter(item => item.rect.width >= 40 && item.rect.height >= 20)
      .filter(item => /Meta Business Suite|Business Suite|商务管理平台/i.test(item.text))
      .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
    const target = candidates[0]?.el;
    if (!target) return '';
    const id = `codex-business-suite-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    target.setAttribute('data-codex-business-suite', id);
    return id;
  }).catch(() => '');
  if (!key) return { ok: false, reason: 'business_suite_link_not_found', url: page.url() };
  await page.locator(`[data-codex-business-suite="${key}"]`).click({ timeout: 5000 }).catch(() => null);
  await page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1200);
  return { ok: /business\.facebook\.com/i.test(page.url()), method: 'click', url: page.url() };
}

async function collectDiscoveredFromPage(page, discovered, scanResults, scanType) {
  const result = await scanManagedPageLinks(page).catch(err => ({ url: page.url(), pages: [], error: err.message }));
  scanResults.push({ ...result, scanType });
  for (const item of result.pages || []) {
    if (!item.assetId) continue;
    const current = discovered.get(item.assetId);
    if (!current || scoreDiscoveredPage(item) > scoreDiscoveredPage(current)) {
      discovered.set(item.assetId, item);
    }
  }
}

async function scanBusinessSuitePageSwitcher(page, discovered, scanResults) {
  const buttons = await page.locator('button, [role="button"], [aria-haspopup="menu"], [aria-haspopup="listbox"]').all().catch(() => []);
  const limit = Math.min(buttons.length, 10);
  for (let index = 0; index < limit; index += 1) {
    const button = buttons[index];
    const canTry = await button.evaluate(el => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 30 || rect.height < 24 || rect.top > 360 || rect.left > 520) return false;
      const style = window.getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && el.getAttribute('aria-disabled') !== 'true';
    }).catch(() => false);
    if (!canTry) continue;
    await button.click({ timeout: 3000 }).catch(() => null);
    await page.waitForTimeout(900);
    await collectDiscoveredFromPage(page, discovered, scanResults, 'page_switcher');
    await page.keyboard.press('Escape').catch(() => null);
    await page.waitForTimeout(250);
  }
}

async function scanManagedPageLinks(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
  return page.evaluate(() => {
    const currentUrl = window.location.href;
    const bodyText = String(document.body?.innerText || '');
    const blocked = /\/latest\/consolidatedad|ad_account_id=/i.test(currentUrl)
      || /\/adsmanager|\/ads\//i.test(currentUrl)
      || /Certification Required|Phone number required|non-discrimination policy|Create new ad|Certify compliance|Start Authentication/i.test(bodyText)
      || /广告认证|手机号|合规认证|创建广告|认证 required/i.test(bodyText);
    if (blocked) {
      return {
        url: currentUrl,
        title: document.title || '',
        pages: [],
        blockedReason: 'ad_or_checkpoint'
      };
    }

    const normalizeName = text => String(text || '')
      .replace(/\s+/g, ' ')
      .replace(/^\W+|\W+$/g, '')
      .trim()
      .slice(0, 80);
    const extractAssetId = href => {
      try {
        const url = new URL(href, window.location.href);
        if (!/facebook\.com$/i.test(url.hostname) && !/\.facebook\.com$/i.test(url.hostname)) return '';
        const assetId = url.searchParams.get('asset_id') || url.searchParams.get('page_id');
        if (assetId && /^\d{5,}$/.test(assetId)) return assetId;
        const profileId = url.pathname === '/profile.php' ? url.searchParams.get('id') : '';
        if (profileId && /^\d{5,}$/.test(profileId)) return profileId;
        const pagePath = url.pathname.match(/\/pages\/(?:[^/]+\/)?(\d{5,})(?:\/|$)/i);
        if (pagePath) return pagePath[1];
      } catch {}
      return '';
    };

    const pageMap = new Map();
    const add = (assetId, name, sourceUrl, source) => {
      if (!assetId || !/^\d{5,}$/.test(assetId)) return;
      if (/\/latest\/consolidatedad|ad_account_id=|\/adsmanager|\/ads\//i.test(sourceUrl || '')) return;
      const item = {
        assetId,
        name: normalizeName(name) || `Page ${assetId}`,
        sourceUrl,
        source
      };
      const current = pageMap.get(assetId);
      if (!current || item.name.length > current.name.length || item.source === 'asset_link') pageMap.set(assetId, item);
    };

    for (const link of [...document.querySelectorAll('a[href]')]) {
      const href = link.href;
      const assetId = extractAssetId(href);
      if (!assetId) continue;
      const text = normalizeName(link.textContent)
        || normalizeName(link.getAttribute('aria-label'))
        || normalizeName(link.getAttribute('title'));
      const source = /profile\.php\?id=|\/pages\//i.test(href)
        ? 'page_profile_link'
        : href.includes('asset_id=') ? 'asset_link' : 'page_link';
      add(assetId, text, href, source);
    }

    const html = document.documentElement.innerHTML;
    for (const match of html.matchAll(/(?:asset_id|page_id)[\\"'=:%26?&]+(\d{5,})/gi)) {
      add(match[1], '', window.location.href, 'html');
    }
    for (const match of html.matchAll(/profile\.php(?:\?|%3F|\\u003F)[^"'<>]{0,120}(?:id=|id%3D|id\\u003D)(\d{5,})/gi)) {
      add(match[1], '', `https://www.facebook.com/profile.php?id=${match[1]}`, 'page_profile_html');
    }
    for (const match of html.matchAll(/\/pages\/[^"'<>]{0,160}?\/(\d{5,})(?:[/?#"']|\\u002F|%2F)/gi)) {
      add(match[1], '', `https://www.facebook.com/pages/${match[1]}`, 'page_path_html');
    }

    return {
      url: window.location.href,
      title: document.title || '',
      pages: [...pageMap.values()]
    };
  });
}

function scoreDiscoveredPage(item) {
  let score = 0;
  if (item.source === 'page_profile') score += 30;
  if (item.source === 'page_profile_link') score += 28;
  if (item.source === 'page_profile_html') score += 26;
  if (item.source === 'page_path_html') score += 24;
  if (item.source === 'your_pages_business_suite') score += 40;
  if (item.source === 'your_pages_detail') score += 32;
  if (item.source === 'your_pages_detail_asset') score += 18;
  if (item.source === 'open_tab') score += 20;
  if (item.source === 'asset_link') score += 10;
  if (item.source === 'page_link') score += 5;
  if (item.name && !/^Page \d+$/.test(item.name)) score += 3;
  if (/business\.facebook\.com/i.test(item.sourceUrl || '')) score += 2;
  return score;
}

async function scanFacebookPageIdentity(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
  return page.evaluate(() => {
    const normalizeName = text => String(text || '')
      .replace(/\s+/g, ' ')
      .replace(/^\W+|\W+$/g, '')
      .trim()
      .slice(0, 80);
    const extractId = value => {
      const raw = String(value || '').trim();
      if (!raw) return '';
      try {
        const url = new URL(raw, window.location.href);
        const direct = url.searchParams.get('asset_id') || url.searchParams.get('page_id');
        if (direct && /^\d{5,}$/.test(direct)) return direct;
        const pathMatch = url.pathname.match(/\/(?:pages|profile\.php|page)\/(?:[^/]+\/)?(\d{5,})/i);
        if (pathMatch) return pathMatch[1];
      } catch {}
      const textMatch = raw.match(/(?:asset_id|page_id)=(\d{5,})/i);
      return textMatch ? textMatch[1] : '';
    };

    const currentUrl = window.location.href;
    const bodyText = String(document.body?.innerText || '');
    const isAdOrCheckpoint = /\/latest\/consolidatedad|ad_account_id=/i.test(currentUrl)
      || /\/adsmanager|\/ads\//i.test(currentUrl)
      || /Certification Required|Phone number required|non-discrimination policy|Create new ad|Certify compliance|Start Authentication/i.test(bodyText)
      || /广告认证|手机号|合规认证|创建广告/i.test(bodyText);
    const currentId = extractId(currentUrl);
    const url = new URL(currentUrl);
    const profileId = url.pathname === '/profile.php' ? url.searchParams.get('id') : '';
    const isProfilePageUrl = Boolean(profileId && /^\d{5,}$/.test(profileId));
    const title = normalizeName(String(document.title || '').replace(/\s*\|\s*Facebook.*$/i, ''));
    const h1 = [...document.querySelectorAll('h1, [role="heading"]')]
      .map(el => normalizeName(el.textContent))
      .find(text => text && text.length <= 80) || '';

    if (isAdOrCheckpoint) {
      return {
        url: currentUrl,
        assetId: '',
        sourceUrl: '',
        source: 'blocked',
        confidence: 'low',
        pageName: h1 || title,
        blockedReason: 'ad_or_checkpoint'
      };
    }

    if (isProfilePageUrl) {
      return {
        url: currentUrl,
        assetId: profileId,
        sourceUrl: currentUrl,
        source: 'page_profile',
        confidence: 'high',
        pageName: h1 || title || `Page ${profileId}`
      };
    }

    const links = [...document.querySelectorAll('a[href]')]
      .map(link => link.href)
      .filter(Boolean)
      .slice(0, 300);
    const linkMatch = links
      .map(href => ({ href, id: extractId(href) }))
      .find(item => item.id && /business\.facebook\.com|\/pages\//i.test(item.href));

    return {
      url: currentUrl,
      assetId: currentId || linkMatch?.id || '',
      sourceUrl: currentId ? currentUrl : linkMatch?.href || '',
      source: currentId ? 'current_url' : (linkMatch?.id ? 'link' : ''),
      confidence: currentUrl.includes('asset_id=') || currentUrl.includes('page_id=') ? 'high' : (linkMatch?.id ? 'medium' : 'low'),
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
  const uploadUrl = page?.asset_id
    ? `https://business.facebook.com/latest/bulk_upload_composer?asset_id=${encodeURIComponent(page.asset_id)}`
    : normalizeBulkUploadUrl(body.target?.contentUrl || body.target?.uploadUrl || '');
  const target = page ? {
    name: `${page.seq || ''}-${page.browser_name || ''}-${page.page_name}`,
    browserId: page.browser_id,
    contentUrl: uploadUrl,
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
        contentUrl: normalizeBulkUploadUrl(target.contentUrl) || target.contentUrl,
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

function normalizeBulkUploadUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const assetId = url.searchParams.get('asset_id') || url.searchParams.get('page_id') || (url.pathname === '/profile.php' ? url.searchParams.get('id') : '');
    if (!assetId || !/^\d{5,}$/.test(assetId)) return '';
    return `https://business.facebook.com/latest/bulk_upload_composer?asset_id=${encodeURIComponent(assetId)}`;
  } catch {
    return '';
  }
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

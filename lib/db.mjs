import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = path.join(DATA_DIR, 'facebook-upload.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS browser_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    browser_id TEXT NOT NULL UNIQUE,
    seq INTEGER,
    browser_name TEXT,
    platform TEXT,
    note TEXT DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    last_checked_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS facebook_pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    browser_account_id INTEGER NOT NULL,
    page_name TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    business_url TEXT NOT NULL,
    upload_url TEXT NOT NULL,
    video_dir TEXT NOT NULL DEFAULT '',
    default_description TEXT NOT NULL DEFAULT '',
    max_videos INTEGER NOT NULL DEFAULT 5,
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    last_error TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(browser_account_id, asset_id),
    FOREIGN KEY(browser_account_id) REFERENCES browser_accounts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS upload_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_job_id TEXT UNIQUE,
    browser_account_id INTEGER,
    facebook_page_id INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    started_at TEXT,
    finished_at TEXT,
    error_message TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(browser_account_id) REFERENCES browser_accounts(id) ON DELETE SET NULL,
    FOREIGN KEY(facebook_page_id) REFERENCES facebook_pages(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS uploaded_videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    facebook_page_id INTEGER,
    upload_job_id INTEGER,
    video_key TEXT,
    video_path TEXT NOT NULL,
    video_name TEXT NOT NULL,
    file_size INTEGER DEFAULT 0,
    file_mtime_ms INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'selected',
    description TEXT DEFAULT '',
    uploaded_at TEXT,
    manual_published_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(facebook_page_id, video_path),
    FOREIGN KEY(facebook_page_id) REFERENCES facebook_pages(id) ON DELETE CASCADE,
    FOREIGN KEY(upload_job_id) REFERENCES upload_jobs(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

ensureUploadedVideoColumns();
backfillVideoKeys();

const DEFAULT_SETTINGS = {
  pagesTxtPath: '',
  videoDir: '',
  description: '',
  maxVideos: '5',
  uploadMinutes: '30',
  publishMode: 'now',
  publishAction: 'manual',
  scheduleDate: '',
  scheduleTime: '09:00',
  scheduleRandom: '0',
  scheduleRandomMinutes: '0',
  scheduleRows: '[]',
  batchDelayMinSec: '30',
  batchDelayMaxSec: '120',
  dailyAccountPageLimit: '6'
};

ensureDefaultSettings();

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM app_settings').all();
  const settings = { ...DEFAULT_SETTINGS };
  for (const row of rows) settings[row.key] = row.value;
  return {
    pagesTxtPath: settings.pagesTxtPath || '',
    videoDir: settings.videoDir,
    description: settings.description,
    maxVideos: clampMaxVideos(settings.maxVideos),
    uploadMinutes: Math.max(1, Number(settings.uploadMinutes || 30)),
    publishMode: settings.publishMode === 'scheduled' ? 'scheduled' : 'now',
    publishAction: settings.publishAction === 'auto' ? 'auto' : 'manual',
    scheduleDate: /^\d{4}-\d{2}-\d{2}$/.test(settings.scheduleDate || '') ? settings.scheduleDate : todayValue(),
    scheduleTime: /^\d{2}:\d{2}$/.test(settings.scheduleTime || '') ? settings.scheduleTime : '09:00',
    scheduleRandom: settings.scheduleRandom === '1',
    scheduleRandomMinutes: Math.max(0, Number(settings.scheduleRandomMinutes || 0)),
    scheduleRows: parseScheduleRows(settings.scheduleRows),
    batchDelayMinSec: Math.max(0, Number(settings.batchDelayMinSec || 0)),
    batchDelayMaxSec: Math.max(0, Number(settings.batchDelayMaxSec || settings.batchDelayMinSec || 0)),
    dailyAccountPageLimit: Math.max(1, Number(settings.dailyAccountPageLimit || 6))
  };
}

export function updateSettings(input) {
  const delayMin = Math.max(0, Number(input.batchDelayMinSec || 0));
  const delayMax = Math.max(delayMin, Number(input.batchDelayMaxSec || delayMin));
  const next = {
    pagesTxtPath: input.pagesTxtPath || '',
    videoDir: input.videoDir || '',
    description: input.description || '',
    maxVideos: String(clampMaxVideos(input.maxVideos || 5)),
    uploadMinutes: String(Math.max(1, Number(input.uploadMinutes || 30))),
    publishMode: input.publishMode === 'scheduled' ? 'scheduled' : 'now',
    publishAction: input.publishAction === 'auto' ? 'auto' : 'manual',
    scheduleDate: /^\d{4}-\d{2}-\d{2}$/.test(String(input.scheduleDate || '')) ? String(input.scheduleDate) : todayValue(),
    scheduleTime: /^\d{2}:\d{2}$/.test(String(input.scheduleTime || '')) ? String(input.scheduleTime) : '09:00',
    scheduleRandom: Number(input.scheduleRandomMinutes || 0) > 0 ? '1' : '0',
    scheduleRandomMinutes: String(Math.max(0, Number(input.scheduleRandomMinutes || 0))),
    scheduleRows: JSON.stringify(normalizeScheduleRows(input.scheduleRows, clampMaxVideos(input.maxVideos || 5))),
    batchDelayMinSec: String(delayMin),
    batchDelayMaxSec: String(delayMax),
    dailyAccountPageLimit: String(Math.max(1, Number(input.dailyAccountPageLimit || 6)))
  };
  const stmt = db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `);
  const now = new Date().toISOString();
  for (const [key, value] of Object.entries(next)) stmt.run(key, value, now);
  return getSettings();
}

function todayValue() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseScheduleRows(value) {
  try {
    return normalizeScheduleRows(JSON.parse(value || '[]'), 5);
  } catch {
    return [];
  }
}

function normalizeScheduleRows(rows, maxVideos) {
  const limit = clampMaxVideos(maxVideos || 5);
  const source = Array.isArray(rows) ? rows : [];
  return Array.from({ length: limit }, (_, index) => {
    const row = source[index] || {};
    return {
      index: index + 1,
      dayOffset: Math.max(0, Number(row.dayOffset || 0)),
      time: /^\d{2}:\d{2}$/.test(String(row.time || '')) ? String(row.time) : defaultScheduleTime(index)
    };
  });
}

function defaultScheduleTime(index) {
  const hour = Math.min(23, 9 + index * 2);
  return `${String(hour).padStart(2, '0')}:00`;
}

export function syncBrowsers(browsers) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO browser_accounts (browser_id, seq, browser_name, platform, last_checked_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(browser_id) DO UPDATE SET
      seq = excluded.seq,
      browser_name = excluded.browser_name,
      platform = excluded.platform,
      last_checked_at = excluded.last_checked_at,
      updated_at = excluded.updated_at
  `);
  for (const browser of browsers) {
    stmt.run(browser.id, browser.seq || null, browser.name || '', browser.platformIcon || browser.platform || '', now, now);
  }
}

export function listAccountsWithPages() {
  const accounts = db.prepare(`
    SELECT * FROM browser_accounts
    ORDER BY COALESCE(seq, 999999), browser_name
  `).all();
  const pages = db.prepare(`
    SELECT p.*, a.browser_id, a.seq, a.browser_name
    FROM facebook_pages p
    JOIN browser_accounts a ON a.id = p.browser_account_id
    ORDER BY a.seq, p.page_name
  `).all();
  return accounts.map(account => ({
    ...account,
    pages: pages.filter(page => page.browser_account_id === account.id)
  }));
}

export function replaceAccountPages(browserId, pages) {
  const browser = db.prepare('SELECT * FROM browser_accounts WHERE browser_id = ?').get(browserId);
  if (!browser) throw new Error('请先刷新比特浏览器窗口，再保存主页');
  if (!Array.isArray(pages) || !pages.length) return { cleared: 0, saved: [] };

  const oldPages = db.prepare('SELECT id FROM facebook_pages WHERE browser_account_id = ?').all(browser.id);
  const oldIds = oldPages.map(page => page.id);
  if (oldIds.length) {
    const placeholders = oldIds.map(() => '?').join(',');
    db.prepare(`UPDATE uploaded_videos SET facebook_page_id = NULL WHERE facebook_page_id IN (${placeholders})`).run(...oldIds);
    db.prepare(`UPDATE upload_jobs SET facebook_page_id = NULL WHERE facebook_page_id IN (${placeholders})`).run(...oldIds);
  }
  const cleared = db.prepare('DELETE FROM facebook_pages WHERE browser_account_id = ?').run(browser.id).changes || 0;
  const saved = pages.map(page => upsertPage({ ...page, browserId }));
  return { cleared, saved };
}

export function upsertPage(input) {
  const browser = db.prepare('SELECT * FROM browser_accounts WHERE browser_id = ?').get(input.browserId);
  if (!browser) throw new Error('请先刷新比特浏览器窗口，再保存主页');

  const assetId = extractAssetId(input.businessUrl || input.uploadUrl || input.assetId);
  if (!assetId) throw new Error('没有找到 asset_id');
  const uploadUrl = `https://business.facebook.com/latest/bulk_upload_composer?asset_id=${encodeURIComponent(assetId)}`;
  const businessUrl = input.businessUrl || uploadUrl;
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO facebook_pages (
      browser_account_id, page_name, asset_id, business_url, upload_url,
      video_dir, default_description, max_videos, enabled, status, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(browser_account_id, asset_id) DO UPDATE SET
      page_name = excluded.page_name,
      business_url = excluded.business_url,
      upload_url = excluded.upload_url,
      video_dir = excluded.video_dir,
      default_description = excluded.default_description,
      max_videos = excluded.max_videos,
      enabled = excluded.enabled,
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run(
    browser.id,
    input.pageName || `Page ${assetId}`,
    assetId,
    businessUrl,
    uploadUrl,
    input.videoDir || '',
    input.description || '',
    clampMaxVideos(input.maxVideos || 5),
    input.enabled === false ? 0 : 1,
    input.status || 'active',
    now
  );

  return getPageByBrowserAndAsset(browser.id, assetId);
}

export function importPagesFromText(text, options = {}) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
  const result = {
    imported: 0,
    failed: 0,
    failures: []
  };

  const parsedRows = [];
  for (const [index, line] of lines.entries()) {
    try {
      const parsed = parsePageImportLine(line);
      const browser = findImportBrowser(parsed);
      if (!browser) throw new Error(`找不到比特窗口：${parsed.browserRef || '未填写'}`);
      const assetId = extractAssetId(parsed.assetSource);
      if (!assetId) throw new Error('找不到主页 ID');
      const assetSource = String(parsed.assetSource || '');
      parsedRows.push({
        browserId: browser.browser_id,
        pageName: parsed.pageName || `Page ${assetId}`,
        assetId,
        businessUrl: /^https?:\/\//i.test(assetSource) ? assetSource : '',
        enabled: parsed.status !== 'disabled',
        status: parsed.status || 'active'
      });
    } catch (err) {
      result.failed += 1;
      result.failures.push({
        line: index + 1,
        text: line,
        error: err.message || String(err)
      });
    }
  }

  if (options.replaceAll && parsedRows.length) {
    const oldPages = db.prepare('SELECT id FROM facebook_pages').all();
    const oldIds = oldPages.map(page => page.id);
    if (oldIds.length) {
      const placeholders = oldIds.map(() => '?').join(',');
      db.prepare(`UPDATE uploaded_videos SET facebook_page_id = NULL WHERE facebook_page_id IN (${placeholders})`).run(...oldIds);
      db.prepare(`UPDATE upload_jobs SET facebook_page_id = NULL WHERE facebook_page_id IN (${placeholders})`).run(...oldIds);
    }
    result.cleared = db.prepare('DELETE FROM facebook_pages').run().changes || 0;
  } else {
    result.cleared = 0;
  }

  for (const row of parsedRows) {
    upsertPage(row);
    result.imported += 1;
  }

  return result;
}

export function updatePageStatus(pageId, patch) {
  const current = db.prepare('SELECT * FROM facebook_pages WHERE id = ?').get(Number(pageId));
  if (!current) throw new Error('主页不存在');
  db.prepare(`
    UPDATE facebook_pages
    SET enabled = ?, status = ?, last_error = ?, updated_at = ?
    WHERE id = ?
  `).run(
    patch.enabled === undefined ? current.enabled : (patch.enabled ? 1 : 0),
    patch.status || current.status,
    patch.lastError === undefined ? current.last_error : patch.lastError,
    new Date().toISOString(),
    current.id
  );
  return db.prepare('SELECT * FROM facebook_pages WHERE id = ?').get(current.id);
}

export function getRunnablePage(pageId) {
  return db.prepare(`
    SELECT p.*, a.browser_id, a.browser_name, a.seq, a.enabled AS account_enabled, a.status AS account_status
    FROM facebook_pages p
    JOIN browser_accounts a ON a.id = p.browser_account_id
    WHERE p.id = ?
  `).get(Number(pageId));
}

export function createUploadJobRecord({ externalJobId, page }) {
  db.prepare(`
    INSERT INTO upload_jobs (external_job_id, browser_account_id, facebook_page_id, status, started_at)
    VALUES (?, ?, ?, 'running', ?)
  `).run(externalJobId, page?.browser_account_id || null, page?.id || null, new Date().toISOString());
}

export function finishUploadJobRecord(externalJobId, status, errorMessage = '') {
  db.prepare(`
    UPDATE upload_jobs
    SET status = ?, error_message = ?, finished_at = ?
    WHERE external_job_id = ?
  `).run(status, errorMessage, new Date().toISOString(), externalJobId);
}

export function recordSelectedVideos({ pageId, externalJobId, videos, description }) {
  const job = db.prepare('SELECT * FROM upload_jobs WHERE external_job_id = ?').get(externalJobId);
  const stmt = db.prepare(`
    INSERT INTO uploaded_videos (
      facebook_page_id, upload_job_id, video_key, video_path, video_name, file_size, file_mtime_ms, status, description, uploaded_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 'selected', ?, ?)
    ON CONFLICT(facebook_page_id, video_path) DO UPDATE SET
      upload_job_id = excluded.upload_job_id,
      video_key = excluded.video_key,
      file_size = excluded.file_size,
      file_mtime_ms = excluded.file_mtime_ms,
      status = excluded.status,
      description = excluded.description,
      uploaded_at = excluded.uploaded_at
  `);
  const now = new Date().toISOString();
  for (const video of videos) {
    let size = video.size || video.fileSize || 0;
    let mtimeMs = video.mtimeMs || 0;
    try {
      const stat = fs.statSync(video.path);
      size = stat.size;
      mtimeMs = Math.round(stat.mtimeMs);
    } catch {}
    const videoKey = video.videoKey || makeVideoKey(video.path, size, mtimeMs);
    stmt.run(pageId, job?.id || null, videoKey, video.path, video.name, size, mtimeMs, description || '', now);
  }
}

export function getReservedVideoKeys(videoKeys) {
  const uniqueKeys = [...new Set(videoKeys.filter(Boolean))];
  if (!uniqueKeys.length) return new Set();
  const placeholders = uniqueKeys.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT DISTINCT video_key
    FROM uploaded_videos
    WHERE video_key IN (${placeholders})
      AND status IN ('selected', 'waiting_publish', 'published_confirmed')
  `).all(...uniqueKeys);
  return new Set(rows.map(row => row.video_key));
}

export function getVideoStatusMap(videoKeys) {
  const uniqueKeys = [...new Set(videoKeys.filter(Boolean))];
  if (!uniqueKeys.length) return new Map();
  const placeholders = uniqueKeys.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT
      v.video_key,
      v.video_path,
      v.video_name,
      v.status,
      v.created_at,
      v.uploaded_at,
      v.manual_published_at,
      p.page_name,
      p.asset_id,
      j.external_job_id
    FROM uploaded_videos v
    LEFT JOIN facebook_pages p ON p.id = v.facebook_page_id
    LEFT JOIN upload_jobs j ON j.id = v.upload_job_id
    WHERE v.video_key IN (${placeholders})
    ORDER BY v.created_at DESC
  `).all(...uniqueKeys);
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.video_key)) map.set(row.video_key, row);
  }
  return map;
}

export function markJobSelectedVideosFailed(externalJobId) {
  const job = db.prepare('SELECT id FROM upload_jobs WHERE external_job_id = ?').get(externalJobId);
  if (!job) return;
  db.prepare(`
    UPDATE uploaded_videos
    SET status = 'failed'
    WHERE upload_job_id = ? AND status = 'selected'
  `).run(job.id);
}

export function markPageVideosWaitingPublish(pageId) {
  db.prepare(`
    UPDATE uploaded_videos
    SET status = 'waiting_publish'
    WHERE facebook_page_id = ? AND status = 'selected'
  `).run(Number(pageId));
}

export function markPageVideosPublished(pageId) {
  db.prepare(`
    UPDATE uploaded_videos
    SET status = 'published_confirmed', manual_published_at = ?
    WHERE facebook_page_id = ? AND status IN ('selected', 'waiting_publish')
  `).run(new Date().toISOString(), Number(pageId));
}

export function resetDailyTaskMarks() {
  const videos = db.prepare('SELECT COUNT(*) AS count FROM uploaded_videos').get().count || 0;
  const jobs = db.prepare('SELECT COUNT(*) AS count FROM upload_jobs').get().count || 0;
  db.prepare('DELETE FROM uploaded_videos').run();
  db.prepare('DELETE FROM upload_jobs').run();
  return { videos, jobs };
}

export function extractAssetId(value) {
  if (!value) return '';
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return raw;
  try {
    const url = new URL(raw);
    const direct = url.searchParams.get('asset_id') || url.searchParams.get('page_id');
    if (direct && /^\d{5,}$/.test(direct)) return direct;
    const profileId = url.pathname === '/profile.php' ? url.searchParams.get('id') : '';
    if (profileId && /^\d{5,}$/.test(profileId)) return profileId;
    const pagePath = url.pathname.match(/\/pages\/(?:[^/]+\/)?(\d{5,})(?:\/|$)/i);
    return pagePath ? pagePath[1] : '';
  } catch {
    return '';
  }
}

function ensureDefaultSettings() {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO app_settings (key, value)
    VALUES (?, ?)
  `);
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) stmt.run(key, value);
}

function ensureUploadedVideoColumns() {
  const columns = db.prepare('PRAGMA table_info(uploaded_videos)').all().map(column => column.name);
  if (!columns.includes('video_key')) db.exec('ALTER TABLE uploaded_videos ADD COLUMN video_key TEXT');
  if (!columns.includes('file_mtime_ms')) db.exec('ALTER TABLE uploaded_videos ADD COLUMN file_mtime_ms INTEGER DEFAULT 0');
}

function backfillVideoKeys() {
  const rows = db.prepare(`
    SELECT id, video_path, file_size, file_mtime_ms
    FROM uploaded_videos
    WHERE video_key IS NULL OR video_key = ''
  `).all();
  const stmt = db.prepare(`
    UPDATE uploaded_videos
    SET video_key = ?, file_size = ?, file_mtime_ms = ?
    WHERE id = ?
  `);
  for (const row of rows) {
    let size = row.file_size || 0;
    let mtimeMs = row.file_mtime_ms || 0;
    try {
      const stat = fs.statSync(row.video_path);
      size = stat.size;
      mtimeMs = Math.round(stat.mtimeMs);
    } catch {}
    stmt.run(makeVideoKey(row.video_path, size, mtimeMs), size, mtimeMs, row.id);
  }
}

function makeVideoKey(videoPath, size, mtimeMs) {
  return `${videoPath}::${Number(size || 0)}::${Number(mtimeMs || 0)}`;
}

function parsePageImportLine(line) {
  const kv = {};
  for (const match of line.matchAll(/(\w+)\s*=\s*("[^"]+"|'[^']+'|\S+)/g)) {
    kv[match[1].toLowerCase()] = stripQuote(match[2]);
  }
  if (Object.keys(kv).length) {
    return {
      browserRef: kv.browser_id || kv.browserid || kv.seq || kv.browser_seq || kv.browser || '',
      assetSource: kv.asset_id || kv.assetid || kv.url || kv.page_url || kv.business_url || '',
      pageName: kv.name || kv.page_name || kv.pagename || '',
      status: normalizePageStatus(kv.status || '')
    };
  }

  const parts = line.includes('|')
    ? line.split('|').map(part => part.trim()).filter(Boolean)
    : line.split(/\s+/).map(part => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const status = normalizePageStatus(parts.at(-1));
    const nameEnd = status ? parts.length - 1 : parts.length;
    const pageName = parts.slice(2, nameEnd).join(' ');
    return {
      browserRef: parts[0],
      assetSource: parts[1],
      pageName,
      status: status || 'active'
    };
  }
  const assetIndex = parts.findIndex(part => extractAssetId(part));
  const browserIndex = parts.findIndex((part, index) => index !== assetIndex && (/\d+/.test(part) || /^[a-f0-9-]{10,}$/i.test(part)));
  if (assetIndex === -1) throw new Error('找不到 asset_id');
  if (browserIndex === -1) throw new Error('找不到浏览器 seq 或 browser_id');
  const used = new Set([assetIndex, browserIndex]);
  const statusIndex = parts.findIndex((part, index) => !used.has(index) && normalizePageStatus(part));
  if (statusIndex >= 0) used.add(statusIndex);
  return {
    browserRef: parts[browserIndex],
    assetSource: parts[assetIndex],
    pageName: parts.filter((_, index) => !used.has(index)).join(' '),
    status: statusIndex >= 0 ? normalizePageStatus(parts[statusIndex]) : 'active'
  };
}

function findImportBrowser(parsed) {
  const ref = String(parsed.browserRef || '').trim();
  if (!ref) return null;
  if (/^\d+$/.test(ref)) {
    const bySeq = db.prepare('SELECT * FROM browser_accounts WHERE seq = ? ORDER BY id DESC LIMIT 1').get(Number(ref));
    if (bySeq) return bySeq;
  }
  return db.prepare(`
    SELECT *
    FROM browser_accounts
    WHERE browser_id = ? OR browser_name = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(ref, ref);
}

function normalizePageStatus(status) {
  const value = String(status || '').trim().toLowerCase();
  const map = {
    active: 'active',
    ok: 'active',
    enabled: 'active',
    '可用': 'active',
    disabled: 'disabled',
    off: 'disabled',
    '停用': 'disabled',
    permission_lost: 'permission_lost',
    permission: 'permission_lost',
    '无权限': 'permission_lost',
    checkpoint: 'checkpoint',
    verify: 'checkpoint',
    '需验证': 'checkpoint',
    error: 'error',
    '异常': 'error'
  };
  return map[value] || '';
}

function stripQuote(value) {
  return String(value || '').replace(/^["']|["']$/g, '');
}

function clampMaxVideos(value) {
  return Math.max(1, Math.min(Number(value || 5), 5));
}

function getPageByBrowserAndAsset(browserAccountId, assetId) {
  return db.prepare(`
    SELECT p.*, a.browser_id, a.seq, a.browser_name
    FROM facebook_pages p
    JOIN browser_accounts a ON a.id = p.browser_account_id
    WHERE p.browser_account_id = ? AND p.asset_id = ?
  `).get(browserAccountId, assetId);
}

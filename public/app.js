const state = {
  browsers: [],
  videos: [],
  videoStatuses: [],
  videoStatusPage: 1,
  videoStatusPageSize: 10,
  taskAccountPage: 1,
  taskAccountPageSize: 6,
  accounts: [],
  selectedTaskAccountId: null,
  selectedPageId: null,
  pageJobs: {},
  activeJobIds: new Set(),
  batchQueue: [],
  batchRunning: false,
  batchPaused: false,
  batchPumpActive: false,
  batchStartedCount: 0,
  pollTimer: null
};

const els = {
  bitApiBase: document.querySelector('#bitApiBase'),
  browserId: document.querySelector('#browserId'),
  contentUrl: document.querySelector('#contentUrl'),
  pagesTxtPath: document.querySelector('#pagesTxtPath'),
  videoDir: document.querySelector('#videoDir'),
  description: document.querySelector('#description'),
  pageName: document.querySelector('#pageName'),
  pageStatus: document.querySelector('#pageStatus'),
  maxVideos: document.querySelector('#maxVideos'),
  uploadMinutes: document.querySelector('#uploadMinutes'),
  publishMode: document.querySelector('#publishMode'),
  publishAction: document.querySelector('#publishAction'),
  scheduleConfig: document.querySelector('#scheduleConfig'),
  scheduleDate: document.querySelector('#scheduleDate'),
  scheduleTime: document.querySelector('#scheduleTime'),
  scheduleRandomMinutes: document.querySelector('#scheduleRandomMinutes'),
  batchDelayMinSec: document.querySelector('#batchDelayMinSec'),
  batchDelayMaxSec: document.querySelector('#batchDelayMaxSec'),
  dailyAccountPageLimit: document.querySelector('#dailyAccountPageLimit'),
  appVersion: document.querySelector('#appVersion'),
  statusLine: document.querySelector('#statusLine'),
  selectedBrowser: document.querySelector('#selectedBrowser'),
  videoCount: document.querySelector('#videoCount'),
  videoList: document.querySelector('#videoList'),
  videoStatusList: document.querySelector('#videoStatusList'),
  videoStatusCount: document.querySelector('#videoStatusCount'),
  videoStatusPrev: document.querySelector('#videoStatusPrev'),
  videoStatusNext: document.querySelector('#videoStatusNext'),
  videoStatusPageInfo: document.querySelector('#videoStatusPageInfo'),
  jobBadge: document.querySelector('#jobBadge'),
  jobId: document.querySelector('#jobId'),
  logs: document.querySelector('#logs'),
  refreshBrowsers: document.querySelector('#refreshBrowsers'),
  scanVideos: document.querySelector('#scanVideos'),
  dryRun: document.querySelector('#dryRun'),
  startUpload: document.querySelector('#startUpload'),
  batchConcurrency: document.querySelector('#batchConcurrency'),
  batchRun: document.querySelector('#batchRun'),
  pauseBatch: document.querySelector('#pauseBatch'),
  saveSettings: document.querySelector('#saveSettings'),
  resetDay: document.querySelector('#resetDay'),
  savePage: document.querySelector('#savePage'),
  createPageName: document.querySelector('#createPageName'),
  createPageCategory: document.querySelector('#createPageCategory'),
  createPageBio: document.querySelector('#createPageBio'),
  openCreatePage: document.querySelector('#openCreatePage'),
  detectCreatedPage: document.querySelector('#detectCreatedPage'),
  discoverAccountPages: document.querySelector('#discoverAccountPages'),
  copyCreateName: document.querySelector('#copyCreateName'),
  createPageResult: document.querySelector('#createPageResult'),
  pageImportText: document.querySelector('#pageImportText'),
  importPagesTxt: document.querySelector('#importPagesTxt'),
  loadPagesTxtFile: document.querySelector('#loadPagesTxtFile'),
  downloadPagesTemplate: document.querySelector('#downloadPagesTemplate'),
  pageImportResult: document.querySelector('#pageImportResult'),
  stopJob: document.querySelector('#stopJob'),
  confirmPublish: document.querySelector('#confirmPublish'),
  clearLogs: document.querySelector('#clearLogs'),
  refreshSaved: document.querySelector('#refreshSaved'),
  savedTree: document.querySelector('#savedTree'),
  runningTaskList: document.querySelector('#runningTaskList'),
  taskPageList: document.querySelector('#taskPageList'),
  taskAccountPrev: document.querySelector('#taskAccountPrev'),
  taskAccountNext: document.querySelector('#taskAccountNext'),
  taskAccountPageInfo: document.querySelector('#taskAccountPageInfo'),
  selectedPageTitle: document.querySelector('#selectedPageTitle'),
  selectedPageMeta: document.querySelector('#selectedPageMeta'),
  navItems: document.querySelectorAll('.nav-item'),
  views: document.querySelectorAll('.view')
};

els.navItems.forEach(item => {
  item.addEventListener('click', () => showView(item.dataset.view));
});
els.refreshBrowsers.addEventListener('click', refreshBrowsers);
els.scanVideos.addEventListener('click', scanVideos);
els.videoStatusPrev.addEventListener('click', () => changeVideoStatusPage(-1));
els.videoStatusNext.addEventListener('click', () => changeVideoStatusPage(1));
els.taskAccountPrev.addEventListener('click', () => changeTaskAccountPage(-1));
els.taskAccountNext.addEventListener('click', () => changeTaskAccountPage(1));
els.dryRun.addEventListener('click', () => startSelectedPage(true));
els.startUpload.addEventListener('click', () => startSelectedPage(false));
els.batchRun.addEventListener('click', startBatchRun);
els.pauseBatch.addEventListener('click', toggleBatchPause);
els.saveSettings.addEventListener('click', saveSettings);
els.resetDay.addEventListener('click', resetDay);
els.savePage.addEventListener('click', savePage);
els.openCreatePage.addEventListener('click', openCreatePageAssistant);
els.detectCreatedPage.addEventListener('click', detectCreatedPage);
els.discoverAccountPages.addEventListener('click', discoverAccountPages);
els.copyCreateName.addEventListener('click', () => {
  els.createPageName.value = els.pageName.value.trim();
});
els.importPagesTxt.addEventListener('click', importPagesTxt);
els.loadPagesTxtFile.addEventListener('click', loadPagesTxtFile);
els.downloadPagesTemplate.addEventListener('click', () => {
  window.location.href = '/api/pages-template.txt';
});
els.stopJob.addEventListener('click', stopJob);
els.confirmPublish.addEventListener('click', confirmPublish);
els.clearLogs.addEventListener('click', () => {
  els.logs.textContent = '';
});
els.browserId.addEventListener('change', renderSelection);
els.maxVideos.addEventListener('change', () => {
  scanVideos();
});
els.publishMode.addEventListener('change', renderScheduleConfig);
els.refreshSaved.addEventListener('click', refreshSaved);

loadVersion();
loadSettings().then(refreshBrowsers).then(refreshSaved);

async function loadVersion() {
  try {
    const data = await api('/api/version');
    if (data.version && els.appVersion) els.appVersion.textContent = data.version;
  } catch {}
}

async function loadSettings() {
  try {
    const data = await api('/api/settings');
    applySettings(data.settings || {});
    await scanVideos();
  } catch (err) {
    appendLog('error', err.message);
  }
}

function applySettings(settings) {
  els.pagesTxtPath.value = settings.pagesTxtPath || '';
  els.videoDir.value = settings.videoDir || '';
  els.description.value = settings.description || '';
  els.maxVideos.value = settings.maxVideos || 5;
  els.uploadMinutes.value = settings.uploadMinutes || 30;
  els.publishMode.value = settings.publishMode || 'now';
  els.publishAction.value = settings.publishAction || 'manual';
  els.scheduleDate.value = settings.scheduleDate || todayValue();
  els.scheduleTime.value = settings.scheduleTime || '09:00';
  els.scheduleRandomMinutes.value = settings.scheduleRandomMinutes || 0;
  els.batchDelayMinSec.value = settings.batchDelayMinSec ?? 30;
  els.batchDelayMaxSec.value = settings.batchDelayMaxSec ?? 120;
  els.dailyAccountPageLimit.value = settings.dailyAccountPageLimit ?? 6;
  renderScheduleConfig();
}

async function saveSettings() {
  try {
    const data = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify(readSettingsForm())
    });
    applySettings(data.settings || {});
    appendLog('saved', '已保存公共配置');
    await scanVideos();
  } catch (err) {
    appendLog('error', err.message);
  }
}

async function resetDay() {
  if (getRunningJobCount() > 0) {
    appendLog('error', '还有任务运行中，不能重置新的一天');
    return;
  }
  const ok = window.confirm('确认开始新的一天？这会清空视频占用、待发布、已确认发布标记和历史任务记录，但不会删除主页配置。');
  if (!ok) return;
  try {
    const data = await api('/api/reset-day', { method: 'POST' });
    state.pageJobs = {};
    state.activeJobIds.clear();
    state.batchQueue = [];
    state.batchRunning = false;
    state.batchPaused = false;
    state.accounts = data.accounts || state.accounts;
    updateBatchControls();
    await scanVideos();
    renderTaskPages();
    renderSelectedPageDetail();
    appendLog('reset_day', `已重置：清理 ${data.videos || 0} 条视频标记、${data.jobs || 0} 条任务记录`);
    setStatus('新的一天已重置');
  } catch (err) {
    appendLog('error', err.message);
    setStatus(err.message);
  }
}

function readSettingsForm() {
  return {
    pagesTxtPath: els.pagesTxtPath.value.trim(),
    videoDir: els.videoDir.value.trim(),
    description: els.description.value,
    maxVideos: Number(els.maxVideos.value || 5),
    uploadMinutes: Number(els.uploadMinutes.value || 30),
    publishMode: els.publishMode.value,
    publishAction: els.publishAction.value,
    scheduleDate: els.scheduleDate.value || todayValue(),
    scheduleTime: els.scheduleTime.value || '09:00',
    scheduleRandomMinutes: Number(els.scheduleRandomMinutes.value || 0),
    batchDelayMinSec: Number(els.batchDelayMinSec.value || 0),
    batchDelayMaxSec: Number(els.batchDelayMaxSec.value || 0),
    dailyAccountPageLimit: Number(els.dailyAccountPageLimit.value || 6)
  };
}

function renderScheduleConfig() {
  els.scheduleConfig.hidden = els.publishMode.value !== 'scheduled';
}

function todayValue() {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

async function refreshBrowsers() {
  setStatus('正在读取比特浏览器窗口');
  try {
    const data = await api(`/api/browsers?bitApiBase=${encodeURIComponent(els.bitApiBase.value)}`);
    state.browsers = data.browsers || [];
    renderBrowsers();
    setStatus(`已读取 ${state.browsers.length} 个窗口`);
    await refreshSaved();
  } catch (err) {
    setStatus(err.message);
    appendLog('error', err.message);
  }
}

async function refreshSaved() {
  try {
    const data = await api('/api/accounts');
    state.accounts = data.accounts || [];
    renderSavedTree();
    renderRunningTasks();
    renderTaskPages();
    renderSelectedPageDetail();
  } catch (err) {
    appendLog('error', err.message);
  }
}

async function scanVideos() {
  const dir = els.videoDir.value.trim();
  if (!dir) {
    state.videos = [];
    state.videoStatuses = [];
    state.videoStatusPage = 1;
    renderVideos();
    renderVideoStatuses();
    return;
  }
  setStatus('正在扫描 MP4');
  try {
    const [data, statusData] = await Promise.all([
      api(`/api/videos?dir=${encodeURIComponent(dir)}&max=${encodeURIComponent(els.maxVideos.value)}`),
      api(`/api/video-status?dir=${encodeURIComponent(dir)}`)
    ]);
    state.videos = data.videos || [];
    state.videoStatuses = statusData.videos || [];
    state.videoStatusPage = 1;
    renderVideos();
    renderVideoStatuses();
    renderTaskPages();
    setStatus(`已选择 ${state.videos.length} 个未占用 MP4`);
    return state.videos;
  } catch (err) {
    setStatus(err.message);
    appendLog('error', err.message);
    return [];
  }
}

async function startSavedPage(pageId, dryRun = false) {
  if (isBrowserBusyForPage(pageId)) {
    appendLog('skip', '同一个比特账号窗口已有主页正在运行，已跳过本次启动');
    return null;
  }
  state.selectedPageId = Number(pageId);
  const page = findSavedPage(pageId);
  if (page) state.selectedTaskAccountId = Number(page.browser_account_id);
  renderTaskPages();
  renderSelectedPageDetail();
  const videos = await scanVideos();
  if (!videos.length) {
    appendLog('error', '视频目录没有可用 MP4，请先确认公共配置里的目录路径');
    return;
  }
  try {
    const job = await api('/api/jobs', {
      method: 'POST',
      body: JSON.stringify({
        dryRun,
        pageId,
        bitApiBase: els.bitApiBase.value.trim(),
        timeouts: {
          navigationMs: 90000,
          uploadMs: Number(els.uploadMinutes.value || 30) * 60 * 1000
        }
      })
    });
    rememberJob(job);
    renderSelectedPageDetail();
    renderRunningTasks();
    renderTaskPages();
    startPolling();
    return job;
  } catch (err) {
    appendLog('error', err.message);
    setStatus(err.message);
    return null;
  }
}

async function startSelectedPage(dryRun = false) {
  if (!state.selectedPageId) {
    appendLog('error', '请先从左侧选择一个可执行公共主页');
    return;
  }
  await startSavedPage(state.selectedPageId, dryRun);
}

async function startBatchRun() {
  const pages = getRunnablePages()
    .filter(page => !isPageBusy(page.id))
    .map(page => Number(page.id));
  if (!pages.length) {
    appendLog('error', '没有可批量运行的公共主页');
    return;
  }
  state.batchQueue = pages;
  state.batchRunning = true;
  state.batchPaused = false;
  state.batchStartedCount = 0;
  updateBatchControls();
  appendLog('batch', `批量运行已开始，队列 ${pages.length} 个主页；最多 3 个账号并发，同账号只跑 1 个主页`);
  await pumpBatchQueue();
}

async function toggleBatchPause() {
  if (!state.batchRunning) return;
  state.batchPaused = !state.batchPaused;
  updateBatchControls();
  appendLog('batch', state.batchPaused ? '已暂停队列：当前运行任务不受影响，后续主页暂不启动' : '已继续队列');
  if (!state.batchPaused) await pumpBatchQueue();
}

async function savePage() {
  const selected = getSelectedBrowser();
  if (!selected) {
    appendLog('error', '请先选择比特浏览器窗口');
    return;
  }
  try {
    const data = await api('/api/pages', {
      method: 'POST',
      body: JSON.stringify({
        browserId: selected.id,
        pageName: els.pageName.value.trim() || `Page ${new Date().toLocaleString()}`,
        businessUrl: els.contentUrl.value.trim(),
        status: els.pageStatus.value,
        enabled: els.pageStatus.value !== 'disabled'
      })
    });
    state.accounts = data.accounts || [];
    renderSavedTree();
    renderTaskPages();
    appendLog('saved', `已保存主页：${data.page.page_name}`);
  } catch (err) {
    appendLog('error', err.message);
  }
}

async function openCreatePageAssistant() {
  const selected = getSelectedBrowser();
  if (!selected) {
    appendLog('error', '请先选择比特浏览器窗口');
    return;
  }
  const pageName = els.createPageName.value.trim();
  if (!pageName) {
    els.createPageResult.textContent = '请先填写新主页名称。';
    return;
  }
  els.openCreatePage.disabled = true;
  els.createPageResult.textContent = '正在打开 Facebook 创建页，不会点击最终创建按钮...';
  try {
    const data = await api('/api/page-create/open', {
      method: 'POST',
      body: JSON.stringify({
        bitApiBase: els.bitApiBase.value.trim(),
        browserId: selected.id,
        pageName,
        category: els.createPageCategory.value.trim(),
        bio: els.createPageBio.value.trim()
      })
    });
    const filled = data.fillResult?.assignments?.length || 0;
    els.createPageResult.textContent = `已打开创建页，预填 ${filled} 项。请到 Facebook 窗口人工检查并点击创建。`;
    appendLog('page_create_opened', `已打开新建主页助手：${pageName}`);
  } catch (err) {
    els.createPageResult.textContent = err.message;
    appendLog('error', err.message);
  } finally {
    els.openCreatePage.disabled = false;
  }
}

async function detectCreatedPage() {
  const selected = getSelectedBrowser();
  if (!selected) {
    appendLog('error', '请先选择比特浏览器窗口');
    return;
  }
  els.detectCreatedPage.disabled = true;
  els.createPageResult.textContent = '正在检测当前比特窗口里的新主页 ID...';
  try {
    const data = await api('/api/page-create/detect', {
      method: 'POST',
      body: JSON.stringify({
        bitApiBase: els.bitApiBase.value.trim(),
        browserId: selected.id
      })
    });
    if (data.pageName && !els.pageName.value.trim()) els.pageName.value = data.pageName;
    if (els.createPageName.value.trim()) els.pageName.value = els.createPageName.value.trim();
    els.contentUrl.value = data.uploadUrl;
    els.pageStatus.value = 'active';
    els.createPageResult.textContent = `检测成功：asset_id=${data.assetId}。已回填主页 URL，请检查后点“保存主页”。`;
    appendLog('page_detected', `检测到新主页：asset_id=${data.assetId}`);
  } catch (err) {
    els.createPageResult.textContent = err.message;
    appendLog('error', err.message);
  } finally {
    els.detectCreatedPage.disabled = false;
  }
}

async function discoverAccountPages() {
  const selected = getSelectedBrowser();
  if (!selected) {
    appendLog('error', '请先选择比特浏览器窗口');
    return;
  }
  els.discoverAccountPages.disabled = true;
  els.createPageResult.textContent = '正在重新扫描该账号公共主页。扫描成功后会替换该账号旧主页列表...';
  try {
    const data = await api('/api/pages/discover', {
      method: 'POST',
      body: JSON.stringify({
        bitApiBase: els.bitApiBase.value.trim(),
        browserId: selected.id
      })
    });
    state.accounts = data.accounts || [];
    renderSavedTree();
    renderTaskPages();
    renderSelectedPageDetail();
    const names = (data.discovered || []).slice(0, 5).map(item => item.name || item.assetId).join('、');
    const scanCount = (data.scanResults || []).length;
    els.createPageResult.textContent = `重新扫描完成：检查 ${scanCount} 个入口，清空旧主页 ${data.cleared || 0} 个，保存新主页 ${data.imported || 0} 个${names ? `：${names}` : ''}`;
    appendLog('pages_discovered', `重新扫描账号主页完成：清空 ${data.cleared || 0} 个，保存 ${data.imported || 0} 个`);
  } catch (err) {
    els.createPageResult.textContent = err.message;
    appendLog('error', err.message);
  } finally {
    els.discoverAccountPages.disabled = false;
  }
}

async function importPagesTxt() {
  const text = els.pageImportText.value.trim();
  if (!text) {
    els.pageImportResult.textContent = '请先粘贴 TXT 内容。';
    return;
  }
  try {
    const data = await api('/api/pages/import-txt', {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    state.accounts = data.accounts || [];
    renderSavedTree();
    renderTaskPages();
    renderSelectedPageDetail();
    const failures = data.failures || [];
    els.pageImportResult.textContent = `导入完成：成功 ${data.imported || 0} 行，失败 ${data.failed || 0} 行${failures.length ? `；第 ${failures.slice(0, 3).map(item => item.line).join('、')} 行需检查` : ''}`;
    if (failures.length) {
      appendLog('import_failed', failures.map(item => `第 ${item.line} 行：${item.error} | ${item.text}`).join('\n'));
    } else {
      appendLog('import', `已导入 ${data.imported || 0} 个公共主页`);
    }
  } catch (err) {
    els.pageImportResult.textContent = err.message;
    appendLog('error', err.message);
  }
}

async function loadPagesTxtFile() {
  const filePath = els.pagesTxtPath.value.trim();
  if (!filePath) {
    els.pageImportResult.textContent = '请先填写 TXT 文件路径。';
    return;
  }
  els.loadPagesTxtFile.disabled = true;
  els.pageImportResult.textContent = '正在从 TXT 文件加载主页...';
  try {
    const data = await api('/api/pages/import-file', {
      method: 'POST',
      body: JSON.stringify({ path: filePath })
    });
    if (data.settings) applySettings(data.settings);
    state.accounts = data.accounts || [];
    renderSavedTree();
    renderTaskPages();
    renderSelectedPageDetail();
    const failures = data.failures || [];
    els.pageImportResult.textContent = `文件加载完成：清空旧主页 ${data.cleared || 0} 个，成功 ${data.imported || 0} 行，失败 ${data.failed || 0} 行${failures.length ? `；第 ${failures.slice(0, 3).map(item => item.line).join('、')} 行需检查` : ''}`;
    if (failures.length) {
      appendLog('pages_file_failed', failures.map(item => `第 ${item.line} 行：${item.error} | ${item.text}`).join('\n'));
    } else {
      appendLog('pages_file_loaded', `已从文件加载 ${data.imported || 0} 个公共主页：${data.filePath}`);
    }
  } catch (err) {
    els.pageImportResult.textContent = err.message;
    appendLog('error', err.message);
  } finally {
    els.loadPagesTxtFile.disabled = false;
  }
}

async function stopJob() {
  const job = getSelectedJob();
  if (!job) return;
  const next = await api(`/api/jobs/${job.id}/stop`, { method: 'POST' });
  rememberJob(next);
  renderRunningTasks();
  renderSelectedPageDetail();
  renderTaskPages();
}

async function confirmPublish() {
  const job = getSelectedJob();
  if (!job) return;
  els.confirmPublish.disabled = true;
  const next = await api(`/api/jobs/${job.id}/confirm`, { method: 'POST' });
  rememberJob(next);
  renderRunningTasks();
  renderSelectedPageDetail();
  renderTaskPages();
  await refreshSaved();
  startPolling();
  setTimeout(async () => {
    await pollJobOnce(next.id);
    await pumpBatchQueue();
  }, 1200);
}

function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    if (!state.activeJobIds.size) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      return;
    }
    try {
      const ids = [...state.activeJobIds];
      const jobs = await Promise.all(ids.map(id => api(`/api/jobs/${id}`).catch(err => ({ id, status: 'failed', logs: [{ at: new Date().toISOString(), type: 'error', message: err.message }] }))));
      for (const job of jobs) {
        rememberJob(job);
        if (job.finishedAt || ['finished', 'failed', 'paused_security'].includes(job.status)) state.activeJobIds.delete(job.id);
      }
      renderTaskPages();
      renderRunningTasks();
      renderSelectedPageDetail();
      await pumpBatchQueue();
    } catch (err) {
      appendLog('error', err.message);
    }
  }, 1200);
}

async function pumpBatchQueue() {
  if (!state.batchRunning) return;
  if (state.batchPaused) return;
  if (state.batchPumpActive) return;
  state.batchPumpActive = true;
  try {
    const max = Math.max(1, Math.min(Number(els.batchConcurrency.value || 3), 3));
    while (state.batchQueue.length && getRunningJobCount() < max && state.batchRunning && !state.batchPaused) {
      dropDailyLimitedQueueItems();
      const pageIndex = state.batchQueue.findIndex(pageId => !isPageBusy(pageId) && !isBrowserBusyForPage(pageId) && !isDailyAccountLimitReachedForPage(pageId));
      if (pageIndex === -1) break;
      const [pageId] = state.batchQueue.splice(pageIndex, 1);
      if (isPageBusy(pageId)) continue;

      const delayMs = state.batchStartedCount > 0 ? randomBatchDelayMs() : 0;
      if (delayMs > 0) {
        appendLog('batch_delay', `等待 ${Math.round(delayMs / 1000)} 秒后启动下一个主页`);
        await sleep(delayMs);
        if (!state.batchRunning || state.batchPaused) {
          state.batchQueue.unshift(pageId);
          break;
        }
      }

      const previousSelected = state.selectedPageId;
      state.selectedPageId = Number(pageId);
      const job = await startSavedPage(pageId, false);
      state.selectedPageId = previousSelected || Number(pageId);
      renderSelectedPageDetail();
      if (job) state.batchStartedCount++;
    }
    if (!state.batchQueue.length && getRunningJobCount() === 0) {
      state.batchRunning = false;
      state.batchPaused = false;
      updateBatchControls();
      appendLog('batch', '批量运行队列已结束');
    }
  } finally {
    state.batchPumpActive = false;
  }
}

async function pollJobOnce(jobId) {
  if (!jobId) return;
  try {
    const job = await api(`/api/jobs/${jobId}`);
    rememberJob(job);
    if (job.finishedAt || ['finished', 'failed', 'paused_security'].includes(job.status)) state.activeJobIds.delete(job.id);
    renderTaskPages();
    renderRunningTasks();
    renderSelectedPageDetail();
  } catch (err) {
    appendLog('error', err.message);
  }
}

function renderBrowsers() {
  els.browserId.innerHTML = '';
  for (const browser of state.browsers) {
    const option = document.createElement('option');
    option.value = browser.id;
    const status = browser.status === 1 ? '打开' : '未打开';
    option.textContent = `seq ${browser.seq} · ${browser.name || '未命名'} · ${browser.platformIcon || browser.platform || '-'} · ${status}`;
    els.browserId.append(option);
  }
  renderSelection();
}

function renderSelection() {
  const selected = getSelectedBrowser();
  els.selectedBrowser.textContent = selected ? `${selected.seq}-${selected.name || selected.id}` : '未选择';
}

function renderVideos() {
  els.videoCount.textContent = String(state.videos.length);
  els.videoList.innerHTML = '';
  if (!state.videos.length) {
    const empty = document.createElement('div');
    empty.className = 'video-item';
    empty.innerHTML = '<span>没有可用 MP4</span><em>-</em>';
    els.videoList.append(empty);
    return;
  }
  state.videos.forEach((video, index) => {
    const item = document.createElement('div');
    item.className = 'video-item';
    item.innerHTML = `<span>${escapeHtml(video.name)}</span><em>${index + 1}</em>`;
    els.videoList.append(item);
  });
}

function renderVideoStatuses() {
  if (!els.videoStatusList) return;
  const videos = state.videoStatuses;
  const totalPages = Math.max(1, Math.ceil(videos.length / state.videoStatusPageSize));
  state.videoStatusPage = Math.min(Math.max(1, state.videoStatusPage), totalPages);
  const start = (state.videoStatusPage - 1) * state.videoStatusPageSize;
  const pageItems = videos.slice(start, start + state.videoStatusPageSize);
  els.videoStatusCount.textContent = `${videos.length} 个视频`;
  els.videoStatusPageInfo.textContent = `第 ${state.videoStatusPage} / ${totalPages} 页`;
  els.videoStatusPrev.disabled = state.videoStatusPage <= 1;
  els.videoStatusNext.disabled = state.videoStatusPage >= totalPages;
  els.videoStatusList.innerHTML = '';
  if (!pageItems.length) {
    els.videoStatusList.innerHTML = '<div class="saved-empty">目录里没有 MP4。</div>';
    return;
  }
  for (const video of pageItems) {
    const item = document.createElement('div');
    item.className = 'video-status-row';
    item.innerHTML = `
      <div>
        <strong>${escapeHtml(video.name)}</strong>
        <span>${escapeHtml(video.pageName || statusHint(video.status))}</span>
      </div>
      <em class="${escapeHtml(video.status)}">${escapeHtml(videoStatusLabel(video.status))}</em>
    `;
    els.videoStatusList.append(item);
  }
}

function changeVideoStatusPage(delta) {
  const totalPages = Math.max(1, Math.ceil(state.videoStatuses.length / state.videoStatusPageSize));
  state.videoStatusPage = Math.min(Math.max(1, state.videoStatusPage + delta), totalPages);
  renderVideoStatuses();
}

function renderSavedTree() {
  els.savedTree.innerHTML = '';
  if (!state.accounts.length) {
    els.savedTree.innerHTML = '<div class="saved-empty">暂无保存记录。先刷新窗口，然后保存主页。</div>';
    return;
  }

  for (const account of state.accounts) {
    const group = document.createElement('div');
    group.className = 'account-group';
    const status = account.enabled ? account.status : 'disabled';
    group.innerHTML = `
      <div class="account-title">
        <strong>seq ${account.seq || '-'} · ${escapeHtml(account.browser_name || account.browser_id)}</strong>
        <span>${escapeHtml(status)}</span>
      </div>
    `;
    const pages = document.createElement('div');
    pages.className = 'page-list';
    for (const page of account.pages || []) {
      const row = document.createElement('div');
      row.className = `page-row ${page.enabled ? '' : 'muted'}`;
      row.innerHTML = `
        <div>
          <strong>${escapeHtml(page.page_name)}</strong>
          <span>asset_id=${escapeHtml(page.asset_id)} · ${escapeHtml(page.status)}${page.enabled ? '' : ' · 已停用'}</span>
        </div>
        <div class="page-actions">
          <select data-action="status" data-id="${page.id}" class="page-status-select">
            ${pageStatusOptions(page)}
          </select>
          <button data-action="load" data-id="${page.id}" class="secondary">加载</button>
          <button data-action="run" data-id="${page.id}" class="primary">运行</button>
          <button data-action="toggle" data-id="${page.id}" data-enabled="${page.enabled}" class="danger">${page.enabled ? '停用' : '启用'}</button>
        </div>
      `;
      pages.append(row);
    }
    if (!pages.children.length) {
      pages.innerHTML = '<div class="saved-empty">这个账号还没有绑定主页。</div>';
    }
    group.append(pages);
    els.savedTree.append(group);
  }

  els.savedTree.querySelectorAll('button[data-action]').forEach(button => {
    button.addEventListener('click', async () => {
      const page = findSavedPage(button.dataset.id);
      if (!page) return;
      if (button.dataset.action === 'load') loadSavedPage(page);
      if (button.dataset.action === 'run') startSavedPage(page.id, false);
      if (button.dataset.action === 'toggle') toggleSavedPage(page);
    });
  });
  els.savedTree.querySelectorAll('select[data-action="status"]').forEach(select => {
    select.addEventListener('change', async event => {
      const page = findSavedPage(event.target.dataset.id);
      if (!page) return;
      await updateSavedPageStatus(page, event.target.value);
    });
  });
}

function renderRunningTasks() {
  if (!els.runningTaskList) return;
  const runningJobs = Object.values(state.pageJobs)
    .filter(job => job.status === 'running' && !job.finishedAt)
    .slice(0, 3);
  els.runningTaskList.innerHTML = '';
  if (!runningJobs.length) {
    els.runningTaskList.innerHTML = '<div class="saved-empty">当前没有运行中的主页。</div>';
    return;
  }
  for (const job of runningJobs) {
    const page = findSavedPage(job.pageId);
    const row = document.createElement('div');
    row.className = 'running-task-row';
    row.innerHTML = `
      <button type="button" class="running-task-main" data-action="select-running" data-page-id="${job.pageId}">
        <div>
          <strong>${escapeHtml(page?.page_name || `Page ${job.pageId}`)}</strong>
          <span>seq ${page?.seq || '-'} · ${escapeHtml(page?.browser_name || page?.browser_id || '-')} · ${escapeHtml(page?.asset_id || '')}</span>
        </div>
        <em class="${hasManualPrompt(job.logs) ? 'waiting_publish' : 'running'}">${hasManualPrompt(job.logs) ? '待人工发布' : '运行中'}</em>
      </button>
      <button type="button" class="danger small" data-action="stop-running" data-page-id="${job.pageId}">停止</button>
    `;
    els.runningTaskList.append(row);
  }
  els.runningTaskList.querySelectorAll('[data-action="select-running"]').forEach(button => {
    button.addEventListener('click', () => selectTaskPage(button.dataset.pageId));
  });
  els.runningTaskList.querySelectorAll('[data-action="stop-running"]').forEach(button => {
    button.addEventListener('click', event => {
      event.stopPropagation();
      stopPageJob(button.dataset.pageId);
    });
  });
}

function renderTaskPages() {
  if (!els.taskPageList) return;
  const accounts = getAllTaskAccounts();
  els.taskPageList.innerHTML = '';
  if (!accounts.length) {
    els.taskPageList.innerHTML = '<div class="saved-empty">暂无账号或公共主页。请先刷新窗口并在主页维护里保存主页。</div>';
    renderTaskAccountPagination(accounts);
    return;
  }
  const totalPages = Math.max(1, Math.ceil(accounts.length / state.taskAccountPageSize));
  state.taskAccountPage = Math.min(Math.max(1, state.taskAccountPage), totalPages);
  let start = (state.taskAccountPage - 1) * state.taskAccountPageSize;
  let pageAccounts = accounts.slice(start, start + state.taskAccountPageSize);
  const selectedPage = findSavedPage(state.selectedPageId);
  if (!state.selectedTaskAccountId || !accounts.some(account => Number(account.id) === Number(state.selectedTaskAccountId))) {
    state.selectedTaskAccountId = selectedPage?.browser_account_id || pageAccounts[0]?.id || accounts[0].id;
  }
  const selectedAccountIndex = accounts.findIndex(account => Number(account.id) === Number(state.selectedTaskAccountId));
  if (selectedAccountIndex >= 0) {
    const selectedAccountPage = Math.floor(selectedAccountIndex / state.taskAccountPageSize) + 1;
    if (selectedAccountPage !== state.taskAccountPage) {
      state.taskAccountPage = selectedAccountPage;
      start = (state.taskAccountPage - 1) * state.taskAccountPageSize;
      pageAccounts = accounts.slice(start, start + state.taskAccountPageSize);
    }
  }
  const selectedAccount = accounts.find(account => Number(account.id) === Number(state.selectedTaskAccountId));
  if (!state.selectedPageId || !accounts.some(account => account.pages.some(page => Number(page.id) === Number(state.selectedPageId)))) {
    state.selectedPageId = Number((selectedAccount || accounts[0]).pages[0].id);
  }

  for (const account of pageAccounts) {
    const group = document.createElement('div');
    group.className = `task-account-group ${Number(account.id) === Number(state.selectedTaskAccountId) ? 'active' : ''}`;

    const accountButton = document.createElement('button');
    accountButton.type = 'button';
    accountButton.className = 'task-account-row';
    accountButton.innerHTML = `
      <div>
        <strong>seq ${account.seq || '-'} · ${escapeHtml(account.browser_name || account.browser_id)}</strong>
        <span>${account.pages.length} 个公共主页 · ${escapeHtml(account.enabled ? account.status : 'disabled')}</span>
      </div>
      <em class="${escapeHtml(accountStatusClass(account))}">${escapeHtml(accountStatusLabel(account))}</em>
    `;
    accountButton.addEventListener('click', () => selectTaskAccount(account.id));
    group.append(accountButton);

    if (Number(account.id) === Number(state.selectedTaskAccountId)) {
      const pageList = document.createElement('div');
      pageList.className = 'task-account-pages';
      for (const page of account.pages) {
        const job = state.pageJobs[String(page.id)];
        const lockedByAccount = !job && isBrowserBusyForPage(page.id);
        const row = document.createElement('div');
        row.className = `task-page-row ${Number(page.id) === Number(state.selectedPageId) ? 'active' : ''}`;
        row.dataset.id = page.id;
        row.innerHTML = `
          <button type="button" class="task-page-main" data-action="select-page" data-page-id="${page.id}">
            <div>
              <strong>${escapeHtml(page.page_name)}</strong>
              <span>asset_id=${escapeHtml(page.asset_id)}</span>
            </div>
            <em class="${job?.status || (lockedByAccount ? 'account_busy' : 'idle')}">${job ? taskStatusLabel(job) : (lockedByAccount ? '账号运行中' : '待执行')}</em>
          </button>
          <div class="task-page-actions">
            ${taskPageActionButtons(page, job, lockedByAccount)}
          </div>
        `;
        pageList.append(row);
      }
      group.append(pageList);
    }

    els.taskPageList.append(group);
  }
  renderTaskAccountPagination(accounts);

  els.taskPageList.querySelectorAll('[data-action="select-page"]').forEach(button => {
    button.addEventListener('click', () => selectTaskPage(button.dataset.pageId));
  });
  els.taskPageList.querySelectorAll('[data-action="start-page"]').forEach(button => {
    button.addEventListener('click', event => {
      event.stopPropagation();
      startSavedPage(button.dataset.pageId, false);
    });
  });
  els.taskPageList.querySelectorAll('[data-action="stop-page"]').forEach(button => {
    button.addEventListener('click', event => {
      event.stopPropagation();
      stopPageJob(button.dataset.pageId);
    });
  });
  els.taskPageList.querySelectorAll('[data-action="queue-page"]').forEach(button => {
    button.addEventListener('click', event => {
      event.stopPropagation();
      queuePage(button.dataset.pageId);
    });
  });
}

function taskPageActionButtons(page, job, lockedByAccount) {
  if (!isTaskPageRunnable(page)) {
    return `<button type="button" class="secondary small" disabled>${page.enabled ? pageStatusLabel(page.status) : '已停用'}</button>`;
  }
  if (job?.status === 'running' && !job.finishedAt) {
    return `<button type="button" class="danger small" data-action="stop-page" data-page-id="${page.id}">停止</button>`;
  }
  if (lockedByAccount) {
    return '<button type="button" class="secondary small" disabled>账号忙</button>';
  }
  if (job && ['failed', 'stopped', 'finished', 'paused_security'].includes(job.status)) {
    return `
      <button type="button" class="primary small" data-action="start-page" data-page-id="${page.id}">重跑</button>
      <button type="button" class="secondary small" data-action="queue-page" data-page-id="${page.id}">加入待执行</button>
    `;
  }
  if (state.batchQueue.includes(Number(page.id))) {
    return '<button type="button" class="secondary small" disabled>已在队列</button>';
  }
  return `
    <button type="button" class="primary small" data-action="start-page" data-page-id="${page.id}">开始</button>
    <button type="button" class="secondary small" data-action="queue-page" data-page-id="${page.id}">加入待执行</button>
  `;
}

function queuePage(pageId) {
  const id = Number(pageId);
  if (!id || state.batchQueue.includes(id) || isPageBusy(id)) return;
  state.batchQueue.push(id);
  state.batchRunning = true;
  state.batchPaused = false;
  updateBatchControls();
  appendLog('queued', `已加入待执行：${findSavedPage(id)?.page_name || id}`);
  renderTaskPages();
  pumpBatchQueue();
}

async function stopPageJob(pageId) {
  const job = state.pageJobs[String(pageId)];
  if (!job?.id) return;
  const next = await api(`/api/jobs/${job.id}/stop`, { method: 'POST' });
  rememberJob(next);
  renderRunningTasks();
  renderTaskPages();
  renderSelectedPageDetail();
  await pumpBatchQueue();
}

function isTaskPageRunnable(page) {
  return Boolean(page?.enabled) && !['permission_lost', 'not_found', 'disabled', 'checkpoint'].includes(page.status);
}

function renderTaskAccountPagination(accounts) {
  if (!els.taskAccountPageInfo) return;
  const totalPages = Math.max(1, Math.ceil(accounts.length / state.taskAccountPageSize));
  els.taskAccountPageInfo.textContent = `第 ${state.taskAccountPage} / ${totalPages} 页`;
  els.taskAccountPrev.disabled = state.taskAccountPage <= 1;
  els.taskAccountNext.disabled = state.taskAccountPage >= totalPages;
}

function changeTaskAccountPage(delta) {
  const totalPages = Math.max(1, Math.ceil(getAllTaskAccounts().length / state.taskAccountPageSize));
  state.taskAccountPage = Math.min(Math.max(1, state.taskAccountPage + delta), totalPages);
  const accounts = getAllTaskAccounts();
  const start = (state.taskAccountPage - 1) * state.taskAccountPageSize;
  const pageAccounts = accounts.slice(start, start + state.taskAccountPageSize);
  if (!pageAccounts.some(account => Number(account.id) === Number(state.selectedTaskAccountId))) {
    state.selectedTaskAccountId = pageAccounts[0]?.id || null;
    state.selectedPageId = pageAccounts[0]?.pages[0]?.id || null;
  }
  renderTaskPages();
  renderSelectedPageDetail();
}

function selectTaskAccount(accountId) {
  state.selectedTaskAccountId = Number(accountId);
  const account = getAllTaskAccounts().find(item => Number(item.id) === Number(accountId));
  if (account && !account.pages.some(page => Number(page.id) === Number(state.selectedPageId))) {
    state.selectedPageId = Number(account.pages[0].id);
  }
  renderTaskPages();
  renderSelectedPageDetail();
}

function selectTaskPage(pageId) {
  state.selectedPageId = Number(pageId);
  const page = findSavedPage(pageId);
  if (page) state.selectedTaskAccountId = Number(page.browser_account_id);
  if (page) loadSavedPage(page, false);
  renderTaskPages();
  renderSelectedPageDetail();
}

function renderSelectedPageDetail() {
  const page = findSavedPage(state.selectedPageId);
  const job = page ? state.pageJobs[String(page.id)] : null;
  if (!page) {
    els.selectedPageTitle.textContent = '未选择公共主页';
    els.selectedPageMeta.textContent = '从左侧选择一个可执行主页。';
    els.selectedBrowser.textContent = '未选择';
    els.jobId.textContent = '-';
    els.jobBadge.className = 'badge';
    els.jobBadge.textContent = '空闲';
    els.logs.textContent = '';
    setControlsRunning(false);
    return;
  }
  els.selectedPageTitle.textContent = page.page_name;
  els.selectedPageMeta.textContent = `asset_id=${page.asset_id} · seq ${page.seq || '-'} · ${page.browser_name || page.browser_id}`;
  els.browserId.value = page.browser_id;
  els.contentUrl.value = page.business_url;
  els.pageName.value = page.page_name;
  els.pageStatus.value = page.enabled ? page.status : 'disabled';
  renderSelection();
  if (job) {
    renderJobDetail(job);
  } else if (isBrowserBusyForPage(page.id)) {
    els.jobId.textContent = '-';
    els.jobBadge.className = 'badge running';
    els.jobBadge.textContent = '账号运行中';
    els.confirmPublish.disabled = true;
    els.logs.textContent = '同一个比特账号窗口已有公共主页正在运行。为了性能稳定，请等待该账号当前任务结束后再运行这个主页。';
    setControlsRunning(true);
    els.stopJob.disabled = true;
  } else {
    els.jobId.textContent = '-';
    els.jobBadge.className = 'badge';
    els.jobBadge.textContent = '空闲';
    els.confirmPublish.disabled = true;
    els.logs.textContent = '';
    setControlsRunning(false);
  }
}

function getRunnablePages() {
  const pages = [];
  for (const account of state.accounts) {
    if (!account.enabled || ['login_failed', 'checkpoint', 'disabled'].includes(account.status)) continue;
    for (const page of account.pages || []) {
      if (!page.enabled || ['permission_lost', 'not_found', 'disabled', 'checkpoint'].includes(page.status)) continue;
      pages.push({ ...page, seq: account.seq, browser_name: account.browser_name, browser_id: account.browser_id });
    }
  }
  return pages;
}

function getRunnableAccounts() {
  return state.accounts
    .filter(account => account.enabled && !['login_failed', 'checkpoint', 'disabled'].includes(account.status))
    .map(account => ({
      ...account,
      pages: (account.pages || [])
        .filter(page => page.enabled && !['permission_lost', 'not_found', 'disabled', 'checkpoint'].includes(page.status))
        .map(page => ({ ...page, seq: account.seq, browser_name: account.browser_name, browser_id: account.browser_id }))
    }))
    .filter(account => account.pages.length);
}

function getAllTaskAccounts() {
  return state.accounts
    .map(account => ({
      ...account,
      pages: (account.pages || [])
        .map(page => ({ ...page, seq: account.seq, browser_name: account.browser_name, browser_id: account.browser_id }))
    }))
    .filter(account => account.pages.length);
}

function getSavedPageById(pageId) {
  return findSavedPage(pageId);
}

function findSavedPage(id) {
  for (const account of state.accounts) {
    const page = (account.pages || []).find(page => String(page.id) === String(id));
    if (page) return page;
  }
  return null;
}

function loadSavedPage(page, switchToRunner = true) {
  state.selectedPageId = Number(page.id);
  state.selectedTaskAccountId = Number(page.browser_account_id);
  els.browserId.value = page.browser_id;
  els.pageName.value = page.page_name;
  els.contentUrl.value = page.business_url;
  els.pageStatus.value = page.enabled ? page.status : 'disabled';
  renderSelection();
  scanVideos();
  renderSelectedPageDetail();
  renderTaskPages();
  if (switchToRunner) showView('runnerView');
}

async function toggleSavedPage(page) {
  const enabled = !page.enabled;
  try {
    const data = await api(`/api/pages/${page.id}/status`, {
      method: 'POST',
      body: JSON.stringify({
        enabled,
        status: enabled ? 'active' : 'disabled',
        lastError: enabled ? '' : page.last_error
      })
    });
    state.accounts = data.accounts || [];
    renderSavedTree();
    renderTaskPages();
    renderSelectedPageDetail();
  } catch (err) {
    appendLog('error', err.message);
  }
}

async function updateSavedPageStatus(page, status) {
  try {
    const data = await api(`/api/pages/${page.id}/status`, {
      method: 'POST',
      body: JSON.stringify({
        enabled: status !== 'disabled',
        status,
        lastError: status === 'active' ? '' : page.last_error
      })
    });
    state.accounts = data.accounts || [];
    renderSavedTree();
    renderTaskPages();
    renderSelectedPageDetail();
    appendLog('saved', `已更新主页状态：${page.page_name} -> ${status}`);
  } catch (err) {
    appendLog('error', err.message);
    renderSavedTree();
  }
}

function pageStatusOptions(page) {
  const value = page.enabled ? page.status : 'disabled';
  const options = [
    ['active', '可用'],
    ['disabled', '停用'],
    ['permission_lost', '无权限'],
    ['checkpoint', '需验证'],
    ['error', '异常']
  ];
  return options.map(([optionValue, label]) => {
    const selected = optionValue === value ? 'selected' : '';
    return `<option value="${optionValue}" ${selected}>${label}</option>`;
  }).join('');
}

function rememberJob(job) {
  if (job.pageId) state.pageJobs[String(job.pageId)] = job;
  if (job.id && !job.finishedAt && ['running'].includes(job.status)) state.activeJobIds.add(job.id);
  if (job.id && (job.finishedAt || ['finished', 'failed', 'paused_security', 'stopped'].includes(job.status))) state.activeJobIds.delete(job.id);
}

function renderJobDetail(job) {
  renderTaskPages();
  els.jobBadge.className = `badge ${job.status}`;
  els.jobBadge.textContent = taskStatusLabel(job);
  els.jobId.textContent = job.id || '-';
  els.confirmPublish.disabled = !(job.status === 'running' && hasManualPrompt(job.logs));
  setControlsRunning(job.status === 'running');
  els.logs.textContent = (job.logs || []).map(row => {
    const time = new Date(row.at).toLocaleTimeString();
    return `[${time}] ${row.type}: ${row.message}`;
  }).join('\n');
  els.logs.scrollTop = els.logs.scrollHeight;
}

function getSelectedJob() {
  return state.selectedPageId ? state.pageJobs[String(state.selectedPageId)] : null;
}

function getRunningJobCount() {
  return Object.values(state.pageJobs).filter(job => job.status === 'running' && !job.finishedAt).length;
}

function isPageBusy(pageId) {
  const job = state.pageJobs[String(pageId)];
  return Boolean(job && job.status === 'running' && !job.finishedAt);
}

function isBrowserBusyForPage(pageId) {
  const page = getSavedPageById(pageId);
  if (!page) return false;
  return Object.entries(state.pageJobs).some(([runningPageId, job]) => {
    if (!(job.status === 'running' && !job.finishedAt)) return false;
    const runningPage = getSavedPageById(runningPageId);
    return runningPage?.browser_id === page.browser_id;
  });
}

function randomBatchDelayMs() {
  const min = Math.max(0, Number(els.batchDelayMinSec.value || 0));
  const max = Math.max(min, Number(els.batchDelayMaxSec.value || min));
  if (!max) return 0;
  const seconds = min + Math.random() * (max - min);
  return Math.round(seconds * 1000);
}

function isDailyAccountLimitReachedForPage(pageId) {
  const limit = Math.max(1, Number(els.dailyAccountPageLimit.value || 6));
  if (!limit) return false;
  const page = getSavedPageById(pageId);
  if (!page) return false;
  return getTodayStartedCountForAccount(page.browser_account_id) >= limit;
}

function getTodayStartedCountForAccount(accountId) {
  const today = new Date().toDateString();
  return Object.values(state.pageJobs).filter(job => {
    const page = getSavedPageById(job.pageId);
    if (!page || Number(page.browser_account_id) !== Number(accountId)) return false;
    if (!job.startedAt) return false;
    return new Date(job.startedAt).toDateString() === today;
  }).length;
}

function dropDailyLimitedQueueItems() {
  if (!Math.max(1, Number(els.dailyAccountPageLimit.value || 6))) return;
  const kept = [];
  for (const pageId of state.batchQueue) {
    if (isDailyAccountLimitReachedForPage(pageId)) {
      const page = getSavedPageById(pageId);
      appendLog('batch_skip', `已达到账号每日主页上限，跳过：${page?.page_name || pageId}`);
    } else {
      kept.push(pageId);
    }
  }
  state.batchQueue = kept;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function taskStatusLabel(job) {
  if (!job) return '待执行';
  if (job.status === 'running' && hasManualSchedulePrompt(job.logs)) return '需人工设定时';
  if (job.status === 'running' && hasManualPrompt(job.logs)) return '待人工发布';
  return statusLabel(job.status);
}

function accountTaskLabel(account) {
  const jobs = account.pages.map(page => state.pageJobs[String(page.id)]).filter(Boolean);
  const running = jobs.find(job => job.status === 'running' && !job.finishedAt);
  if (running) return hasManualSchedulePrompt(running.logs) ? '需人工设定时' : hasManualPrompt(running.logs) ? '待人工发布' : '运行中';
  if (jobs.some(job => job.status === 'failed')) return '有失败';
  if (jobs.some(job => job.status === 'paused_security')) return '安全暂停';
  if (jobs.some(job => job.status === 'finished')) return '有完成';
  return '待执行';
}

function accountTaskClass(account) {
  const jobs = account.pages.map(page => state.pageJobs[String(page.id)]).filter(Boolean);
  const running = jobs.find(job => job.status === 'running' && !job.finishedAt);
  if (running) return hasManualPrompt(running.logs) ? 'waiting_publish' : 'running';
  if (jobs.some(job => job.status === 'failed')) return 'failed';
  if (jobs.some(job => job.status === 'paused_security')) return 'paused_security';
  if (jobs.some(job => job.status === 'finished')) return 'finished';
  return 'idle';
}

function accountStatusLabel(account) {
  if (!account.enabled) return '已停用';
  return {
    active: '账号可用',
    login_failed: '登录异常',
    checkpoint: '需验证',
    disabled: '已停用'
  }[account.status] || account.status || '未知';
}

function accountStatusClass(account) {
  if (!account.enabled || ['login_failed', 'checkpoint', 'disabled'].includes(account.status)) return 'paused_security';
  return 'idle';
}

function pageStatusLabel(status) {
  return {
    active: '可用',
    disabled: '已停用',
    permission_lost: '无权限',
    not_found: '不存在',
    checkpoint: '需验证',
    error: '异常'
  }[status] || status || '未知';
}

function hasManualPrompt(logs) {
  return (logs || []).some(row => /manual_publish_required|manual_schedule_required|人工发布|已停在发布页/.test(row.message));
}

function hasManualSchedulePrompt(logs) {
  return (logs || []).some(row => /manual_schedule_required|需人工设定时|scheduled time was not fully set/.test(row.message));
}

function setControlsRunning(running) {
  els.dryRun.disabled = running;
  els.startUpload.disabled = running;
  els.stopJob.disabled = !running;
}

function updateBatchControls() {
  els.pauseBatch.disabled = !state.batchRunning;
  els.pauseBatch.textContent = state.batchPaused ? '继续队列' : '暂停队列';
}

function showView(viewId) {
  els.views.forEach(view => view.classList.toggle('active', view.id === viewId));
  els.navItems.forEach(item => item.classList.toggle('active', item.dataset.view === viewId));
}

function getSelectedBrowser() {
  return state.browsers.find(browser => browser.id === els.browserId.value);
}

function setStatus(message) {
  els.statusLine.textContent = message;
}

function appendLog(type, message) {
  const time = new Date().toLocaleTimeString();
  els.logs.textContent += `[${time}] ${type}: ${message}\n`;
  els.logs.scrollTop = els.logs.scrollHeight;
}

function statusLabel(status) {
  return {
    running: '运行中',
    finished: '完成',
    failed: '失败',
    paused_security: '安全暂停',
    stopped: '已停止'
  }[status] || '空闲';
}

function videoStatusLabel(status) {
  return {
    available: '可用',
    selected: '已占用',
    waiting_publish: '待人工发布',
    published_confirmed: '已确认发布',
    failed: '失败可重试'
  }[status] || status || '未知';
}

function statusHint(status) {
  return {
    available: '未被任何任务使用',
    selected: '已被任务选中',
    waiting_publish: '已上传，等待人工发布确认',
    published_confirmed: '已发布或已自动发布，后续会跳过',
    failed: '上次任务失败，可重新使用'
  }[status] || '';
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    headers: { 'content-type': 'application/json' },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

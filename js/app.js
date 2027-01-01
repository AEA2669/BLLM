(() => {
  const {
    escapeHtml,
    estTokens,
    checkWebLLMAdapter,
    describeError,
    checkGgufFile,
    describeGgufFileError,
    streamLiteRTResponse,
    redactPII,
    sha256,
    renderMarkdown,
    codeStore,
    parseCsv,
    parseVersionedJson,
    serializeVersionedJson
  } = window.LBAIUtils;
  const documentTools = window.LBAIDocumentTools;
  // ============================================================
  // STATE & PERSISTENCE
  // ============================================================
  const STORAGE_THREADS = 'lbai_threads_v2';
  const STORAGE_SETTINGS = 'lbai_settings_v2';
  const STORAGE_TASK_CACHE = 'lbai_task_cache_v2';
  const STORAGE_CSV_JOB = 'lbai_csv_job_v1';
  const STORAGE_PROMPTS = 'lbai_prompt_library_v1';
  const STORAGE_WORKFLOWS = 'lbai_workflows_v1';
  const STORAGE_TASK_QUEUE = 'lbai_task_queue_v1';
  const STORAGE_FOOTPRINT = 'lbai_model_footprint_v1';
  const STORAGE_WRITING_PROFILE = 'lbai_writing_profile_v1';
  const STORAGE_MODEL_CARDS = 'lbai_model_cards_v1';
  const STORAGE_DOCUMENT_SECTIONS = 'lbai_document_sections_v1';
  const storageIssues = [];
  const storageFailuresReported = new Set();
  let storageReadBlocked = false;
  const $ = (id) => document.getElementById(id);

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  function assertRemoteAllowed(label) {
    if (settings.noNetworkMode) throw new Error(`${label} is blocked while no-network mode is enabled. Turn it off to download or request remote resources.`);
  }
  function isLoopbackAddress(urlString) {
    try {
      const { hostname } = new URL(urlString);
      return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  function isValidThreads(value) {
    return Array.isArray(value) && value.every(thread =>
      isRecord(thread) &&
      typeof thread.id === 'string' && thread.id.length > 0 &&
      typeof thread.title === 'string' &&
      Array.isArray(thread.messages) &&
      thread.messages.every(message =>
        isRecord(message) &&
        ['user', 'assistant', 'error'].includes(message.role) &&
        typeof message.content === 'string'
      )
    );
  }

  function isValidSettings(value) {
    if (!isRecord(value)) return false;
    const stringKeys = ['systemPrompt', 'lmBaseUrl', 'lmModel', 'lmApiKey'];
    const numberKeys = ['temperature', 'topK', 'requestTimeoutMs', 'maxOutputTokens'];
    const booleanKeys = ['persistApiKey', 'piiRedact', 'privacyReview', 'jsonSchemaEnabled', 'noNetworkMode'];
    if (stringKeys.some(key => key in value && typeof value[key] !== 'string')) return false;
    if (numberKeys.some(key => key in value && (!Number.isFinite(value[key]) || value[key] < 0))) return false;
    if (booleanKeys.some(key => key in value && typeof value[key] !== 'boolean')) return false;
    if ('engine' in value && !['nano', 'webllm', 'wllama', 'transformers', 'litert', 'lmstudio'].includes(value.engine)) return false;
    if ('samplingMode' in value && !(value.samplingMode in {
      'most-predictable': true, predictable: true, balanced: true, creative: true, 'most-creative': true
    })) return false;
    return !('enginePresets' in value) || (Array.isArray(value.enginePresets) && value.enginePresets.every(preset =>
      isRecord(preset) && typeof preset.name === 'string' && typeof preset.engine === 'string'
    ));
  }

  function isValidCsvJob(value) {
    return isRecord(value) &&
      Array.isArray(value.headers) && value.headers.every(header => typeof header === 'string') &&
      Array.isArray(value.rows) && value.rows.every(row =>
        isRecord(row) && Object.values(row).every(cell => typeof cell === 'string')
      ) &&
      typeof value.instruction === 'string' &&
      typeof value.jsonOutput === 'boolean' &&
      typeof value.completed === 'boolean';
  }
  function isValidPromptLibrary(value) {
    return Array.isArray(value) && value.length <= 200 && value.every(item =>
      isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string' &&
      Array.isArray(item.versions) && item.versions.length <= 50 &&
      item.versions.every(version => isRecord(version) && typeof version.prompt === 'string')
    );
  }
  function isValidWorkflowLibrary(value) {
    const steps = ['none', 'classify', 'summarize', 'rewrite', 'proofread', 'format'];
    return Array.isArray(value) && value.length <= 100 && value.every(item =>
      isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string' &&
      Array.isArray(item.steps) && item.steps.length === 3 && item.steps.every(step => steps.includes(step)) &&
      ['always', 'positive', 'negative', 'uncertain'].includes(item.branch)
    );
  }
  function isValidTaskQueue(value) {
    return Array.isArray(value) && value.length <= 100 && value.every(item =>
      isRecord(item) && typeof item.id === 'string' && typeof item.task === 'string' &&
      typeof item.input === 'string' && ['pending', 'running', 'done', 'failed'].includes(item.status)
    );
  }
  function isValidModelCards(value) {
    return Array.isArray(value) && value.length <= 100 && value.every(item =>
      isRecord(item) && typeof item.model === 'string' && typeof item.notes === 'string'
    );
  }

  function readStoredJson(key, fallback, validate) {
    if (storageReadBlocked) return fallback;
    let raw;
    try {
      raw = localStorage.getItem(key);
    } catch (error) {
      storageReadBlocked = true;
      storageIssues.push({ key, raw: null, reason: `Browser storage could not be read: ${error.message}` });
      return fallback;
    }
    if (raw === null) return fallback;
    try {
      const { value, needsMigration } = parseVersionedJson(raw);
      if (!validate(value)) throw new Error('Saved data has an unexpected structure.');
      if (needsMigration) {
        const backupKey = `${key}_backup_v0`;
        const backupValue = key === STORAGE_SETTINGS && !value.persistApiKey
          ? JSON.stringify({ ...value, lmApiKey: '' })
          : raw;
        try {
          if (localStorage.getItem(backupKey) === null) localStorage.setItem(backupKey, backupValue);
          persistJson(key, value);
        } catch (error) {
          toast(`Could not migrate ${key}; the original saved value is still intact. Export important data before retrying. ${error.message}`, 'err');
        }
      }
      return value;
    } catch (error) {
      storageIssues.push({ key, raw, reason: error.message });
      return fallback;
    }
  }

  function persistJson(key, value) {
    try {
      localStorage.setItem(key, serializeVersionedJson(value));
      storageFailuresReported.delete(key);
      return true;
    } catch (error) {
      if (!storageFailuresReported.has(key)) {
        storageFailuresReported.add(key);
        const label = key.replace(/^lbai_/, '').replace(/_v\d+$/, '');
        toast(`Could not save ${label}. Browser storage may be full or blocked; export important data and free storage before retrying.`, 'err');
      }
      return false;
    }
  }

  let settings = {
    engine: 'nano',
    samplingMode: 'balanced',
    systemPrompt: 'You are a concise, helpful local AI assistant.',
    temperature: 0.7,
    topK: 40,
    lmBaseUrl: 'http://localhost:1234/v1',
    lmModel: 'local-model',
    lmApiKey: '',
    persistApiKey: false,
    piiRedact: false,
    privacyReview: true,
    jsonSchemaEnabled: false,
    noNetworkMode: false,
    requestTimeoutMs: 120000,
    maxOutputTokens: 512,
    enginePresets: []
  };
  Object.assign(settings, readStoredJson(STORAGE_SETTINGS, {}, isValidSettings));
  const removeLegacyApiKey = Boolean(settings.lmApiKey) && !settings.persistApiKey;
  if (!settings.persistApiKey) settings.lmApiKey = '';

  let threads = readStoredJson(STORAGE_THREADS, [], isValidThreads);
  let activeThreadId = null;

  let taskCache = readStoredJson(STORAGE_TASK_CACHE, {}, value =>
    isRecord(value) && Object.values(value).every(item => typeof item === 'string')
  );
  let savedCsvJob = readStoredJson(STORAGE_CSV_JOB, null, isValidCsvJob);
  let promptLibrary = readStoredJson(STORAGE_PROMPTS, [], isValidPromptLibrary);
  let workflowLibrary = readStoredJson(STORAGE_WORKFLOWS, [], isValidWorkflowLibrary);
  let taskQueue = readStoredJson(STORAGE_TASK_QUEUE, [], isValidTaskQueue);
  let modelFootprint = readStoredJson(STORAGE_FOOTPRINT, [], value =>
    Array.isArray(value) && value.every(item => isRecord(item) && Number.isFinite(item.at) && Number.isFinite(item.bytes))
  );
  let writingProfile = readStoredJson(STORAGE_WRITING_PROFILE, '', value => typeof value === 'string' && value.length <= 10000);
  let modelCards = readStoredJson(STORAGE_MODEL_CARDS, [], isValidModelCards);
  const documentSections = readStoredJson(STORAGE_DOCUMENT_SECTIONS, [], value =>
    Array.isArray(value) && value.length <= 30 && value.every(section =>
      isRecord(section) && typeof section.title === 'string' && section.title.length <= 120 &&
      typeof section.text === 'string'
    ) && value.reduce((sum, section) => sum + section.text.length, 0) <= 100000
  );
  let workspaceUI = null;
  let activeQueueJob = null;
  let queuePauseRequested = false;

  let attachments = [];
  let activeRecognition = null;
  let ragDocs = []; // In-memory + IndexedDB mirrored
  let lastRagMatches = [];
  let ragChunkCache = new Map();
  let semanticPipeline = null;
  let semanticVectors = new Map();
  let contextWindowLimit = 6144;
  let contextUsage = 0;
  let abortController = null;
  let isGenerating = false;
  let activeInference = null;
  let followChatScroll = true;
  let privacyReviewResolver = null;

  // Runtime instances (lazy-loaded)
  let nanoSession = null;
  let webllmEngine = null;
  let wllamaInstance = null;
  let transformersPipe = null;
  let transformersStreamerCls = null;
  let litertEngine = null;

  let hwInfo = {
    webgpu: false,
    adapter: 'Checking…',
    ram: navigator.deviceMemory ? `~${navigator.deviceMemory} GB` : 'Unknown',
    coi: !!self.crossOriginIsolated,
    quota: 'Unknown',
    webMcp: 'modelContext' in navigator ? 'Available' : 'Not exposed'
  };

  const SAMPLING_PRESETS = {
    'most-predictable': { temperature: 0.1, topK: 5 },
    'predictable': { temperature: 0.35, topK: 16 },
    'balanced': { temperature: 0.7, topK: 40 },
    'creative': { temperature: 1.0, topK: 64 },
    'most-creative': { temperature: 1.35, topK: 96 }
  };

  function saveSettings() {
    const storedSettings = { ...settings };
    if (!storedSettings.persistApiKey) storedSettings.lmApiKey = '';
    persistJson(STORAGE_SETTINGS, storedSettings);
  }
  function saveThreads() {
    persistJson(STORAGE_THREADS, threads);
  }
  function saveTaskCache() {
    persistJson(STORAGE_TASK_CACHE, taskCache);
  }
  if (removeLegacyApiKey) saveSettings();

  // ============================================================
  // UTILITIES: TOAST, MARKDOWN, ESCAPE, TOKENS, PII, HASH
  // ============================================================
  function toast(msg, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  function downloadBlob(blob, filename) {
    let url = '';
    let anchor = null;
    let clicked = false;
    try {
      url = URL.createObjectURL(blob);
      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      clicked = true;
      return true;
    } catch (error) {
      toast(`Download could not be created: ${error.message}`, 'err');
      return false;
    } finally {
      anchor?.remove();
      if (url) {
        if (clicked) setTimeout(() => URL.revokeObjectURL(url), 1000);
        else URL.revokeObjectURL(url);
      }
    }
  }

  function safeFilename(value) {
    return String(value || 'local-ai-studio')
      .normalize('NFKD')
      .replace(/[^\w.-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'local-ai-studio';
  }

  function normalizeImportedThreads(value) {
    if (!Array.isArray(value) || !value.length) throw new Error('The file must contain at least one conversation.');
    if (!isValidThreads(value)) throw new Error('Conversation IDs, titles, or message fields are invalid.');
    const ids = new Set();
    return value.map(thread => {
      let id = thread.id;
      if (ids.has(id)) throw new Error(`The file contains duplicate conversation ID “${id}”.`);
      ids.add(id);
      return {
        id,
        title: thread.title.slice(0, 100),
        messages: thread.messages.map(message => ({
          role: message.role,
          content: message.content,
          ...(isRecord(message.telemetry) && Number.isFinite(Number(message.telemetry.ttft)) && Number.isFinite(Number(message.telemetry.tokens))
            ? { telemetry: { ttft: Number(message.telemetry.ttft), tps: String(message.telemetry.tps || ''), tokens: Number(message.telemetry.tokens) } }
            : {}),
          ...(Array.isArray(message.citations) ? { citations: message.citations.filter(isRecord).map(citation => ({
            id: String(citation.id || ''),
            name: String(citation.name || '').slice(0, 120),
            text: String(citation.text || '').slice(0, 500),
            matches: Array.isArray(citation.matches) ? citation.matches.filter(item => typeof item === 'string').slice(0, 12) : [],
            score: Number(citation.score) || 0,
            chunk: Number(citation.chunk) || 0
          })) } : {})
        })),
        labels: Array.isArray(thread.labels) ? [...new Set(thread.labels.filter(label => typeof label === 'string').map(label => label.trim()).filter(Boolean))].slice(0, 8) : [],
        archived: Boolean(thread.archived),
        customInstruction: typeof thread.customInstruction === 'string' ? thread.customInstruction.slice(0, 4000) : '',
        updatedAt: Number.isFinite(Number(thread.updatedAt)) ? Number(thread.updatedAt) : Date.now()
      };
    });
  }

  function showStorageRecovery() {
    const modal = $('storageRecoveryModal');
    const list = $('storageIssueList');
    list.replaceChildren();
    for (const issue of storageIssues) {
      const item = document.createElement('li');
      item.textContent = `${issue.key}: ${issue.reason}`;
      list.appendChild(item);
    }
    $('storageRecoveryMessage').textContent = storageReadBlocked
      ? 'Browser storage could not be read. The app is using temporary defaults for this session; saved data may still exist.'
      : 'Some saved data could not be loaded. The app is using safe defaults for those entries and kept the original values available to export.';
    openOverlay(modal, null);
  }

  $('closeStorageRecoveryBtn').onclick = () => closeOverlay($('storageRecoveryModal'));
  $('exportDamagedStorageBtn').onclick = () => {
    const backup = {
      exportedAt: new Date().toISOString(),
      entries: storageIssues.map(({ key, raw, reason }) => ({ key, raw, reason }))
    };
    downloadBlob(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }), 'local-ai-studio-storage-recovery.json');
  };
  $('resetDamagedStorageBtn').onclick = () => {
    const resettable = storageIssues.filter(issue => issue.raw !== null);
    if (!resettable.length) {
      toast('Storage is unavailable, so saved entries cannot be reset right now.', 'err');
      return;
    }
    try {
      resettable.forEach(issue => localStorage.removeItem(issue.key));
      storageIssues.splice(0, storageIssues.length, ...storageIssues.filter(issue => issue.raw === null));
      closeOverlay($('storageRecoveryModal'));
      toast('Invalid saved entries were removed. Your current session is still available.', 'ok');
    } catch (error) {
      toast(`Could not reset saved data: ${error.message}`, 'err');
    }
  };

  let overlayTrigger = null;
  function openOverlay(overlay, trigger = document.activeElement) {
    overlayTrigger = trigger;
    overlay.inert = false;
    overlay.classList.add('open');
    overlay.setAttribute('aria-hidden', 'false');
    const firstControl = [...overlay.querySelectorAll('button:not(:disabled):not([hidden]), input:not(:disabled):not([hidden]), select:not(:disabled):not([hidden]), textarea:not(:disabled):not([hidden])')]
      .find(element => element.getClientRects().length);
    firstControl?.focus();
  }
  function closeOverlay(overlay) {
    overlay.classList.remove('open');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.inert = true;
    if (overlayTrigger?.isConnected) overlayTrigger.focus();
    overlayTrigger = null;
  }
  function getActiveOverlay() {
    return [...document.querySelectorAll('.drawer.open, .modal-backdrop.open')].at(-1) || null;
  }
  document.addEventListener('keydown', event => {
    const overlay = getActiveOverlay();
    if (event.key === 'Escape' && overlay) {
      if (overlay.id === 'privacyReviewModal') resolvePrivacyReview(null);
      else closeOverlay(overlay);
      return;
    }
    if (event.key !== 'Tab' || !overlay) return;
    const controls = [...overlay.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')]
      .filter(el => el.getClientRects().length);
    if (!controls.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  function updateGenerationControls() {
    const busy = Boolean(activeInference);
    workspaceUI?.setBusy(busy);
    ['sendBtn', 'emailGenerateBtn', 'runTaskBtn', 'csvRunBtn', 'arenaRunBtn', 'runWorkflowBtn', 'runBenchmarkBtn', 'proposeToolActionsBtn', 'testSavedPromptBtn', 'arenaEvaluateBtn', 'processQueueBtn', 'retryQueueBtn'].forEach(id => {
      const button = $(id);
      if (button) button.disabled = busy;
    });
    ['headerEngineSelect', 'drawerEngineSelect', 'noNetworkModeToggle'].forEach(id => {
      $(id).disabled = busy;
    });
    const stopButton = $('stopGenerationBtn');
    stopButton.hidden = !busy;
    stopButton.disabled = false;
    stopButton.textContent = 'Stop generation';
    $('stopBtn').style.display = isGenerating && busy ? 'inline-flex' : 'none';
    syncTaskQueueControls();
  }
  function beginGeneration(label) {
    if (activeInference) {
      toast(`${activeInference.label} is already running. Stop it before starting another job.`, 'warn');
      return null;
    }
    const controller = new AbortController();
    const job = { label, controller, timer: null, timedOut: false };
    const timeoutMs = Number(settings.requestTimeoutMs) || 0;
    if (timeoutMs > 0) {
      job.timer = setTimeout(() => {
        job.timedOut = true;
        controller.abort(new DOMException('The request timed out.', 'TimeoutError'));
      }, timeoutMs);
    }
    activeInference = job;
    abortController = controller;
    updateGenerationControls();
    return job;
  }
  function endGeneration(job) {
    if (job.timer) clearTimeout(job.timer);
    if (activeInference !== job) return;
    activeInference = null;
    abortController = null;
    updateGenerationControls();
  }
  function throwIfAborted(signal) {
    if (signal?.aborted) {
      const reason = signal.reason;
      if (reason?.name === 'TimeoutError') throw reason;
      throw new DOMException('The operation was stopped.', 'AbortError');
    }
  }

  function copyText(text, label = 'Copied!') {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast(label, 'ok')).catch(() => fallbackCopy(text, label));
    } else {
      fallbackCopy(text, label);
    }
  }
  function fallbackCopy(text, label) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const copied = document.execCommand('copy');
    ta.remove();
    if (copied) toast(label, 'ok');
    else toast('Copy failed. Select and copy the text manually.', 'err');
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error(`Could not read ${file.name}.`));
      reader.readAsDataURL(file);
    });
  }

  const MAX_IMPORT_FILE_BYTES = 25 * 1024 * 1024;
  const MAX_EXTRACTED_TEXT_LENGTH = 250000;
  function limitExtractedText(text, filename) {
    if (text.length > MAX_EXTRACTED_TEXT_LENGTH) {
      throw new Error(`${filename} contains more than ${MAX_EXTRACTED_TEXT_LENGTH.toLocaleString()} characters of text. Split the file and import the relevant sections.`);
    }
    return text;
  }

  async function extractFileText(file) {
    const extension = file.name.split('.').pop()?.toLowerCase();
    if (file.size > MAX_IMPORT_FILE_BYTES) throw new Error('Files larger than 25 MB are not supported.');
    if (extension === 'pdf' || file.type === 'application/pdf') {
      assertRemoteAllowed('PDF text extraction library download');
      const pdfjs = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.worker.min.mjs';
      const documentTask = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
      try {
        const pdf = await documentTask.promise;
        if (pdf.numPages > 80) throw new Error('PDFs are limited to 80 pages per import.');
        const pages = [];
        let textLength = 0;
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
          const page = await pdf.getPage(pageNumber);
          const content = await page.getTextContent();
          const pageText = content.items.map(item => 'str' in item ? item.str : '').join(' ');
          textLength += pageText.length;
          if (textLength > MAX_EXTRACTED_TEXT_LENGTH) {
            throw new Error(`PDF text exceeds ${MAX_EXTRACTED_TEXT_LENGTH.toLocaleString()} characters. Split the file and import the relevant sections.`);
          }
          pages.push(pageText);
        }
        return pages.join('\n\n');
      } finally {
        await documentTask.destroy();
      }
    }
    if (['html', 'htm'].includes(extension) || file.type === 'text/html') {
      if (typeof DOMParser !== 'function') throw new Error('HTML text extraction is unavailable in this browser.');
      const parsed = new DOMParser().parseFromString(await file.text(), 'text/html');
      parsed.querySelectorAll('script,style,noscript,template,svg').forEach(node => node.remove());
      return limitExtractedText((parsed.body.textContent || '').replace(/\s+/g, ' ').trim(), file.name);
    }
    if (file.type.startsWith('text/') || /\.(txt|md|csv|json|log|xml|yaml|yml)$/i.test(file.name)) {
      return limitExtractedText(await file.text(), file.name);
    }
    throw new Error(`${file.name} is not a supported text, HTML, or PDF document.`);
  }

  // ============================================================
  // INDEXEDDB FOR LOCAL RAG
  // ============================================================
  function openRagDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('lbai_rag_db', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('docs')) {
          db.createObjectStore('docs', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadRagDocs() {
    let db;
    try {
      db = await openRagDB();
      const tx = db.transaction('docs', 'readonly');
      const req = tx.objectStore('docs').getAll();
      const docs = await new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error || new Error('Could not read the knowledge base.'));
        tx.onabort = () => reject(tx.error || new Error('Knowledge-base read was aborted.'));
      });
      ragDocs = docs;
      ragChunkCache.clear();
      renderRagList();
    } catch (error) {
      toast(`Knowledge base could not be loaded from browser storage: ${error.message}`, 'err');
    } finally {
      db?.close();
    }
  }

  const MAX_RAG_DOCUMENTS = 100;
  const MAX_RAG_STORED_CHARACTERS = 5000000;
  function getRagStoredCharacterCount(documents) {
    return documents.reduce((total, doc) => {
      const historyLength = Array.isArray(doc.history)
        ? doc.history.reduce((sum, version) => sum + (typeof version?.content === 'string' ? version.content.length : 0), 0)
        : 0;
      return total + (typeof doc.content === 'string' ? doc.content.length : 0) + historyLength;
    }, 0);
  }

  async function saveRagDoc(name, content) {
    const text = String(content || '');
    name = String(name || 'Untitled document').trim().slice(0, 120) || 'Untitled document';
    if (text.length > MAX_EXTRACTED_TEXT_LENGTH) {
      throw new Error(`Documents are limited to ${MAX_EXTRACTED_TEXT_LENGTH.toLocaleString()} characters. Split the file and import the relevant sections.`);
    }
    if (!text.trim()) return toast(`No readable text was found in ${name}.`, 'warn');
    const hash = await sha256(text);
    const existing = ragDocs.find(doc => doc.name === name);
    if (existing?.hash === hash) return toast(`${name} is already up to date.`, 'info');
    if (!existing && ragDocs.length >= MAX_RAG_DOCUMENTS) {
      throw new Error(`The knowledge base is limited to ${MAX_RAG_DOCUMENTS} documents. Remove a document before adding another.`);
    }
    const doc = existing ? {
      ...existing,
      content: text,
      hash,
      version: (existing.version || 1) + 1,
      history: [...(existing.history || []), { version: existing.version || 1, content: existing.content, hash: existing.hash || '' }].slice(-2),
      updatedAt: Date.now()
    } : {
      id: `rag_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      content: text,
      hash,
      version: 1,
      history: [],
      updatedAt: Date.now()
    };
    const nextRagDocs = existing
      ? ragDocs.map(candidate => candidate.id === existing.id ? doc : candidate)
      : [...ragDocs, doc];
    if (getRagStoredCharacterCount(nextRagDocs) > MAX_RAG_STORED_CHARACTERS) {
      throw new Error(`The knowledge base is limited to ${MAX_RAG_STORED_CHARACTERS.toLocaleString()} stored text characters, including saved document versions. Remove documents or older versions before adding more.`);
    }
    let db;
    try {
      db = await openRagDB();
      const tx = db.transaction('docs', 'readwrite');
      tx.objectStore('docs').put(doc);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('The document could not be saved.'));
        tx.onabort = () => reject(tx.error || new Error('The document save was aborted.'));
      });
    } catch (error) {
      throw new Error(`Could not save ${name} to the browser knowledge base: ${error.message}`);
    } finally {
      db?.close();
    }
    ragDocs = nextRagDocs;
    ragChunkCache.delete(doc.id);
    semanticVectors.clear();
    renderRagList();
    toast(existing ? `Updated ${name}; kept its previous version for comparison.` : `Indexed for RAG: ${name}`, 'ok');
  }

  async function deleteRagDoc(id) {
    let db;
    try {
      db = await openRagDB();
      const tx = db.transaction('docs', 'readwrite');
      tx.objectStore('docs').delete(id);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('The document could not be deleted.'));
        tx.onabort = () => reject(tx.error || new Error('The document delete was aborted.'));
      });
      ragDocs = ragDocs.filter(d => d.id !== id);
      ragChunkCache.delete(id);
      semanticVectors.clear();
      renderRagList();
    } catch (error) {
      toast(`Document could not be deleted from browser storage: ${error.message}`, 'err');
    } finally {
      db?.close();
    }
  }

  function renderRagList() {
    const list = $('ragList');
    list.replaceChildren();
    if (!ragDocs.length) {
      const empty = document.createElement('div');
      empty.className = 'rag-empty';
      empty.textContent = 'No reference docs loaded';
      list.appendChild(empty);
      return;
    }
    for (const doc of ragDocs) {
      const item = document.createElement('div');
      item.className = 'rag-item';
      const name = document.createElement('span');
      name.textContent = doc.name;
      name.title = doc.name;
      item.appendChild(name);
      const actions = document.createElement('div');
      actions.className = 'rag-item-actions';
      const view = document.createElement('button');
      view.type = 'button';
      view.textContent = 'View';
      view.title = `Inspect ${doc.name}`;
      view.onclick = () => openRagInspector(doc.id);
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.textContent = '✎';
      rename.title = `Rename ${doc.name}`;
      rename.setAttribute('aria-label', `Rename ${doc.name}`);
      rename.onclick = () => renameRagDoc(doc.id);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = `Delete ${doc.name}`;
      remove.setAttribute('aria-label', `Delete ${doc.name}`);
      remove.onclick = () => deleteRagDoc(doc.id);
      actions.append(view, rename, remove);
      item.appendChild(actions);
      list.appendChild(item);
    }
  }

  function openRagInspector(id) {
    const doc = ragDocs.find(candidate => candidate.id === id);
    if (!doc) return toast('That knowledge source is no longer available.', 'warn');
    $('ragInspectorTitle').textContent = doc.name;
    $('ragInspectorSummary').textContent = `${doc.content.length.toLocaleString()} characters · ${doc.content.split(/\n{2,}/).filter(chunk => chunk.trim()).length} text chunks · stored in this browser`;
    $('ragInspectorText').textContent = doc.content;
    $('ragRenameInput').value = doc.name;
    $('ragRenameInput').dataset.docId = doc.id;
    const versionSelect = $('ragVersionSelect');
    versionSelect.innerHTML = '<option value="">Choose version…</option>';
    (doc.history || []).forEach((version, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `Version ${version.version || index + 1}`;
      versionSelect.appendChild(option);
    });
    $('ragVersionText').textContent = '';
    const scores = $('ragInspectorScores');
    scores.replaceChildren();
    const related = lastRagMatches.filter(match => match.id === id);
    if (related.length) {
      for (const match of related) {
        const row = document.createElement('div');
        row.className = 'rag-score-row';
        row.textContent = `Chunk ${match.chunk + 1} · ${match.score} matched terms · ${match.matches.join(', ')}`;
        scores.appendChild(row);
      }
    } else {
      const empty = document.createElement('p');
      empty.textContent = 'No retrieval score yet. Ask a question with the knowledge base enabled to see matching chunks here.';
      scores.appendChild(empty);
    }
    openOverlay($('ragInspectorModal'));
  }

  async function renameRagDoc(id) {
    const doc = ragDocs.find(candidate => candidate.id === id);
    if (!doc) return;
    const name = window.prompt('New source name', doc.name)?.trim();
    if (!name) return;
    const updated = { ...doc, name: name.slice(0, 120) };
    let db;
    try {
      db = await openRagDB();
      const tx = db.transaction('docs', 'readwrite');
      tx.objectStore('docs').put(updated);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('The source could not be renamed.'));
        tx.onabort = () => reject(tx.error || new Error('The rename was aborted.'));
      });
      ragDocs = ragDocs.map(candidate => candidate.id === id ? updated : candidate);
      ragChunkCache.delete(id);
      semanticVectors.clear();
      renderRagList();
      toast('Knowledge source renamed.', 'ok');
    } catch (error) {
      toast(`Could not rename source: ${error.message}`, 'err');
    } finally {
      db?.close();
    }
  }

  async function retrieveRagSnippets(query) {
    if (!$('ragEnabledToggle').checked || !ragDocs.length) return [];
    const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])];
    if (!terms.length) return [];
    const strategy = $('ragStrategySelect').value;
    if (strategy !== 'keyword') await rankSemanticQuery(query);
    const scored = [];
    for (const doc of ragDocs) {
      let chunks = ragChunkCache.get(doc.id);
      if (!chunks) {
        chunks = window.LBAIDocumentTools.chunkDocument(doc.content, { maxTokens: 400 })
          .filter(chunk => chunk.text.trim().length > 10)
          .map(chunk => ({ ...chunk, id: doc.id, name: doc.name }));
        ragChunkCache.set(doc.id, chunks);
      }
      for (const chunk of chunks) {
        const lower = chunk.text.toLowerCase();
        const matches = terms.filter(term => lower.includes(term));
        const keywordScore = matches.length / terms.length;
        const semanticScore = semanticVectors.get(`${doc.id}:${chunk.index}`)?.scoreForQuery;
        if (keywordScore || (strategy !== 'keyword' && Number.isFinite(semanticScore))) {
          const score = strategy === 'semantic' ? (semanticScore || 0)
            : strategy === 'hybrid' ? keywordScore * 0.55 + (semanticScore || 0) * 0.45
              : keywordScore;
          scored.push({
            score: Number(score.toFixed(3)),
            id: doc.id,
            name: doc.name,
            text: chunk.text.slice(0, 700),
            matches,
            chunk: chunk.index,
            keywordScore,
            semanticScore: semanticScore || 0
          });
        }
      }
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, 4);
  }

  function getRagChunks() {
    return ragDocs.flatMap(doc => {
      let chunks = ragChunkCache.get(doc.id);
      if (!chunks) {
        chunks = window.LBAIDocumentTools.chunkDocument(doc.content, { maxTokens: 400 })
          .filter(chunk => chunk.text.trim().length > 10)
          .map(chunk => ({ ...chunk, id: doc.id, name: doc.name }));
        ragChunkCache.set(doc.id, chunks);
      }
      return chunks;
    });
  }

  function cosineSimilarity(left, right) {
    let dot = 0, leftNorm = 0, rightNorm = 0;
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      dot += left[index] * right[index];
      leftNorm += left[index] ** 2;
      rightNorm += right[index] ** 2;
    }
    return leftNorm && rightNorm ? dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm)) : 0;
  }

  async function embedText(text) {
    const output = await semanticPipeline(text, { pooling: 'mean', normalize: true });
    const vector = output?.data;
    if (!vector || !vector.length) throw new Error('The local embedding model returned no vector.');
    return Array.from(vector);
  }

  async function loadSemanticSearch() {
    const button = $('semanticRagBtn');
    if (button.disabled) return;
    if (!ragDocs.length) return toast('Index at least one local document first.', 'warn');
    button.disabled = true;
    $('semanticRagStatus').textContent = 'Loading a local embedding model from the model registry…';
    try {
      const chunks = getRagChunks();
      if (chunks.length > 500) throw new Error('Semantic indexing is limited to 500 chunks per session. Reduce document size or remove documents.');
      assertRemoteAllowed('Semantic model download');
      const { pipeline } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3/dist/transformers.min.js');
      semanticPipeline = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
        device: hwInfo.webgpu ? 'webgpu' : 'wasm',
        dtype: 'q8'
      });
      semanticVectors.clear();
      for (const [index, chunk] of chunks.entries()) {
        semanticVectors.set(`${chunk.id}:${chunk.index}`, { vector: await embedText(chunk.text) });
        $('semanticRagStatus').textContent = `Embedding local documents: ${index + 1} / ${chunks.length}`;
      }
      $('semanticRagStatus').textContent = `Local semantic model ready · ${chunks.length} chunks embedded`;
      toast('Semantic retrieval is ready. Document text and queries are processed in this browser.', 'ok');
    } catch (error) {
      semanticPipeline = null;
      semanticVectors.clear();
      $('semanticRagStatus').textContent = `Semantic model unavailable: ${error.message}`;
      toast(`Could not load local semantic search: ${error.message}`, 'err');
    } finally {
      button.disabled = false;
    }
  }

  async function rankSemanticQuery(query) {
    if (!semanticPipeline) throw new Error('Load the local semantic model first.');
    if (semanticVectors.size !== getRagChunks().length) {
      throw new Error('Documents changed since indexing. Reload local semantic search to rebuild their embeddings.');
    }
    const queryVector = await embedText(query);
    for (const chunk of getRagChunks()) {
      const key = `${chunk.id}:${chunk.index}`;
      const item = semanticVectors.get(key);
      if (item) item.scoreForQuery = cosineSimilarity(queryVector, item.vector);
    }
  }

  async function compareRetrieval(query) {
    if (!query.trim()) return toast('Enter a chat question before comparing retrieval.', 'warn');
    if (!ragDocs.length) return toast('Index documents before comparing retrieval strategies.', 'warn');
    const previousStrategy = $('ragStrategySelect').value;
    try {
      await rankSemanticQuery(query);
      const results = [];
      for (const strategy of ['keyword', 'semantic', 'hybrid']) {
        $('ragStrategySelect').value = strategy;
        results.push({ strategy, matches: await retrieveRagSnippets(query) });
      }
      const container = $('retrievalComparison');
      container.replaceChildren();
      results.forEach(({ strategy, matches }) => {
        const row = document.createElement('div');
        row.textContent = `${strategy}: ${matches.length ? matches.map(match => `${match.name} (${match.score})`).join(', ') : 'no matches'}`;
        container.appendChild(row);
      });
    } catch (error) {
      $('retrievalComparison').textContent = `Comparison unavailable: ${error.message}`;
      toast(`Retrieval comparison failed: ${error.message}`, 'err');
    } finally {
      $('ragStrategySelect').value = previousStrategy;
    }
  }

  function renderKnowledgeGraph() {
    if (!ragDocs.length) return toast('Index documents before building the knowledge graph.', 'warn');
    const graph = window.LBAIDocumentTools.buildKnowledgeGraph(ragDocs.map(doc => ({
      id: doc.id, title: doc.name, text: doc.content
    })));
    const output = $('knowledgeGraphOutput');
    output.replaceChildren();
    const note = document.createElement('p');
    note.textContent = graph.nodes.length
      ? `${graph.nodes.length} repeated concepts · ${graph.edges.length} co-occurrence links. Heuristic only; review source documents.`
      : 'No concepts repeated across documents yet.';
    output.appendChild(note);
    graph.nodes.slice(0, 24).forEach(node => {
      const chip = document.createElement('span');
      chip.className = 'rag-graph-node';
      chip.title = `Appears in ${node.documentIds.map(id => ragDocs.find(doc => doc.id === id)?.name || id).join(', ')}`;
      chip.textContent = node.label;
      output.appendChild(chip);
    });
  }

  // ============================================================
  // HARDWARE PROBE & STATUS UI
  // ============================================================
  function setStatus(text, level = '') {
    $('statusText').textContent = text;
    $('statusBadge').className = `badge ${level}`.trim();
  }

  function setRuntimeProgress(label, pct, show = true) {
    $('runtimeProgressWrap').style.display = show ? 'flex' : 'none';
    $('runtimeProgressLabel').textContent = label;
    const p = Math.max(0, Math.min(100, Math.round(pct)));
    $('runtimeProgressPct').textContent = `${p}%`;
    $('runtimeProgressFill').style.width = `${p}%`;
    $('runtimeProgressTrack').setAttribute('aria-valuenow', String(p));
  }

  function updateContextMeter(used, limit = contextWindowLimit, estimated = settings.engine !== 'nano') {
    contextUsage = used;
    contextWindowLimit = limit || 6144;
    const pct = Math.min(100, Math.round((contextUsage / contextWindowLimit) * 100));
    $('contextLabel').textContent = estimated ? 'Estimated context:' : 'Context window:';
    $('contextText').textContent = `${estimated ? '~' : ''}${contextUsage} / ${contextWindowLimit} tokens (${pct}%)`;
    const contextTrack = document.querySelector('.context-track');
    contextTrack.setAttribute('aria-label', estimated ? 'Estimated context window use' : 'Context window use');
    contextTrack.setAttribute('aria-valuenow', String(pct));
    const fill = $('contextFill');
    fill.style.width = `${pct}%`;
    fill.className = 'context-fill' + (pct >= 85 ? ' crit' : pct >= 80 ? ' warn' : '');
    $('compactBanner').classList.toggle('show', pct >= 85);
  }

  async function probeHardware() {
    hwInfo.webgpu = !!navigator.gpu;
    if (navigator.gpu) {
      try {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) {
          const info = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo() : null);
          hwInfo.adapter = info ? [info.vendor, info.architecture, info.description].filter(Boolean).join(' · ') || 'WebGPU Adapter' : 'WebGPU Adapter';
        } else {
          hwInfo.webgpu = false;
          hwInfo.adapter = 'No adapter found';
        }
      } catch (error) {
        hwInfo.adapter = `WebGPU restricted: ${error.message}`;
      }
    } else {
      hwInfo.adapter = 'Unavailable';
    }
    if (navigator.storage && navigator.storage.estimate) {
      try {
        const est = await navigator.storage.estimate();
        const usedMB = ((est.usage || 0) / 1048576).toFixed(1);
        const quotaGB = ((est.quota || 0) / 1073741824).toFixed(1);
        hwInfo.quota = `${usedMB} MB / ${quotaGB} GB`;
      } catch (error) {
        hwInfo.quota = `Unavailable: ${error.message}`;
      }
    }
    $('hwBadge').textContent = `GPU: ${hwInfo.webgpu ? 'On' : 'Off'} · RAM: ${hwInfo.ram} · COI: ${hwInfo.coi ? 'Yes' : 'No'}`;
    $('hwBadge').className = `badge hw-text-desktop ${hwInfo.webgpu ? 'ok' : 'warn'}`;
    $('webMcpBadge').textContent = `WebMCP: ${hwInfo.webMcp}`;
  }

  // ============================================================
  // THREAD MANAGEMENT
  // ============================================================
  function getActiveThread() {
    return threads.find(t => t.id === activeThreadId) || null;
  }

  function createThread(title = 'New Chat') {
    const t = {
      id: `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      messages: [],
      labels: [],
      archived: false,
      customInstruction: '',
      updatedAt: Date.now()
    };
    threads.unshift(t);
    activeThreadId = t.id;
    followChatScroll = true;
    saveThreads();
    renderThreads();
    renderMessages(true);
    $('threadInstructionInput').value = '';
    updateContextMeter(0);
    return t;
  }

  function renderThreads() {
    const q = $('searchChatsInput').value.trim().toLowerCase();
    const filter = $('chatFilterSelect').value;
    const selectedLabel = $('chatLabelFilter').value;
    const labels = [...new Set(threads.flatMap(thread => Array.isArray(thread.labels) ? thread.labels : []))].sort();
    $('chatLabelFilter').innerHTML = '<option value="">All labels</option>' + labels.map(label =>
      `<option value="${escapeHtml(label)}">${escapeHtml(label)}</option>`
    ).join('');
    $('chatLabelFilter').value = labels.includes(selectedLabel) ? selectedLabel : '';
    const filtered = threads.filter(thread => {
      const archived = Boolean(thread.archived);
      if (filter === 'active' && archived) return false;
      if (filter === 'archived' && !archived) return false;
      if (selectedLabel && !(thread.labels || []).includes(selectedLabel)) return false;
      const queryText = `${thread.title} ${(thread.messages || []).map(message => message.content).join(' ')}`.toLowerCase();
      return !q || queryText.includes(q);
    });
    $('chatCountBadge').textContent = filtered.length;
    const list = $('chatList');
    list.replaceChildren();
    for (const thread of filtered) {
      const item = document.createElement('div');
      item.className = `chat-item ${thread.id === activeThreadId ? 'active' : ''}`;

      const title = document.createElement('button');
      title.className = 'chat-item-title';
      title.type = 'button';
      title.textContent = thread.title;
      title.setAttribute('aria-current', thread.id === activeThreadId ? 'page' : 'false');
      title.onclick = () => {
        activeThreadId = thread.id;
        followChatScroll = true;
        $('threadInstructionInput').value = thread.customInstruction || '';
        if (sidebarMediaQuery.matches) setSidebarOpen(false);
        renderThreads();
        renderMessages(true);
      };
      item.appendChild(title);

      if (thread.labels?.length) {
        const labelRow = document.createElement('div');
        labelRow.className = 'chat-item-labels';
        thread.labels.forEach(label => {
          const chip = document.createElement('span');
          chip.textContent = label;
          labelRow.appendChild(chip);
        });
        item.appendChild(labelRow);
      }

      const actions = document.createElement('div');
      actions.className = 'chat-item-actions';
      const makeAction = (label, titleText, callback) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'chat-action';
        button.textContent = label;
        button.title = titleText;
        button.setAttribute('aria-label', `${titleText}: ${thread.title}`);
        button.onclick = event => {
          event.stopPropagation();
          callback();
        };
        actions.appendChild(button);
      };
      makeAction('✎', 'Rename conversation', () => {
        const value = window.prompt('Conversation name', thread.title);
        if (value === null) return;
        const name = value.trim();
        if (!name) return toast('A conversation name cannot be empty.', 'warn');
        thread.title = name.slice(0, 100);
        thread.updatedAt = Date.now();
        saveThreads();
        renderThreads();
      });
      makeAction('◇', 'Edit labels', () => {
        const value = window.prompt('Labels, separated by commas', (thread.labels || []).join(', '));
        if (value === null) return;
        thread.labels = [...new Set(value.split(',').map(label => label.trim()).filter(Boolean))].slice(0, 8);
        saveThreads();
        renderThreads();
      });
      makeAction(thread.archived ? '↥' : '⇩', thread.archived ? 'Restore conversation' : 'Archive conversation', () => {
        thread.archived = !thread.archived;
        thread.updatedAt = Date.now();
        saveThreads();
        renderThreads();
      });
      makeAction('×', 'Delete conversation', () => {
        if (!window.confirm(`Delete “${thread.title}” permanently?`)) return;
        threads = threads.filter(candidate => candidate.id !== thread.id);
        if (activeThreadId === thread.id) {
          activeThreadId = threads.find(candidate => !candidate.archived)?.id || threads[0]?.id || null;
        }
        if (!activeThreadId) createThread();
        saveThreads();
        renderThreads();
        renderMessages(true);
      });
      item.appendChild(actions);
      list.appendChild(item);
    }
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'chat-list-empty';
      empty.textContent = q ? 'No conversations match this search.' : 'No conversations in this filter.';
      list.appendChild(empty);
    }
  }

  function isNearChatBottom() {
    const scroller = $('chatScroll');
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 72;
  }

  function renderMessages(forceScroll = false) {
    const scrollElement = $('chatScroll');
    const shouldFollow = forceScroll || followChatScroll || isNearChatBottom();
    followChatScroll = false;
    const inner = $('chatInner');
    const thread = getActiveThread();
    if (!thread || !thread.messages.length) {
      inner.innerHTML = `
        <div class="empty-state">
          <span class="logo-badge" style="width:44px;height:44px;font-size:17px;">AI</span>
          <h2>Local Browser AI Studio</h2>
          <p style="max-width:480px;font-size:13px;">Run private AI models directly inside your browser via <strong>Chrome Gemini Nano</strong>, <strong>WebLLM</strong>, <strong>wllama GGUF</strong>, <strong>Transformers.js</strong>, <strong>LiteRT-LM</strong>, or <strong>LM Studio</strong>.</p>
          <div class="quick-grid">
            <button class="quick-card" data-quick="Build a sleek single-file HTML pomodoro timer widget in a fenced html code block.">
              <strong>⚡ Build HTML Widget</strong>
              <span>Preview live in sandboxed iframe</span>
            </button>
            <button class="quick-card" data-quick="Explain the difference between WebGPU, WASM, and Chrome's built-in Gemini Nano in a markdown table.">
              <strong>📊 Compare Local Runtimes</strong>
              <span>Generates structured table</span>
            </button>
            <button class="quick-card" data-quick="Give me 5 practical tips for getting the best results from small 1B-3B local language models.">
              <strong>💡 Small Model Tips</strong>
              <span>Fast concise brainstorming</span>
            </button>
          </div>
        </div>`;
      inner.querySelectorAll('[data-quick]').forEach(b => {
        b.onclick = () => {
          $('composerInput').value = b.dataset.quick;
          updateDraftTokens();
          sendMessage();
        };
      });
      if (shouldFollow) scrollElement.scrollTop = scrollElement.scrollHeight;
      return;
    }

    inner.innerHTML = '';
    thread.messages.forEach((m, idx) => {
      const row = document.createElement('div');
      row.className = `msg-row ${m.role}`;
      row.dataset.messageIndex = String(idx);
      const bubble = document.createElement('div');
      bubble.className = `msg-bubble ${m.role === 'assistant' ? 'md' : ''}`;
      bubble.innerHTML = m.role === 'assistant' ? renderMarkdown(m.content) : escapeHtml(m.content);
      row.appendChild(bubble);

      if (m.role === 'assistant' && m.citations?.length) {
        const citations = document.createElement('details');
        citations.className = 'rag-citations';
        const summary = document.createElement('summary');
        summary.textContent = `Sources used (${m.citations.length})`;
        citations.appendChild(summary);
        const coverageSources = new Map();
        m.citations.forEach((citation, index) => {
          const id = citation.id || `excerpt-${index}`;
          const source = coverageSources.get(id) || { id, title: citation.name, text: '' };
          source.text += `${source.text ? '\n' : ''}${citation.text || ''}`;
          coverageSources.set(id, source);
        });
        const coverage = window.LBAIDocumentTools.measureCitationCoverage(m.content, [...coverageSources.values()]);
        const coverageNote = document.createElement('p');
        coverageNote.textContent = `Lexical citation coverage: ${Math.round(coverage.coverage * 100)}% · heuristic only; shared words do not prove a claim is supported.`;
        citations.appendChild(coverageNote);
        if (coverage.missingTerms.length) {
          const missing = document.createElement('p');
          missing.textContent = `Unmatched terms: ${coverage.missingTerms.slice(0, 18).join(', ')}`;
          citations.appendChild(missing);
        }
        m.citations.forEach(citation => {
          const source = document.createElement('div');
          source.className = 'rag-citation';
          const sourceName = document.createElement('strong');
          sourceName.textContent = `${citation.name} · matched ${citation.matches.join(', ')}`;
          const excerpt = document.createElement('p');
          excerpt.textContent = citation.text;
          const inspect = document.createElement('button');
          inspect.type = 'button';
          inspect.textContent = `Trace chunk ${(citation.chunk || 0) + 1}`;
          inspect.onclick = () => {
            lastRagMatches = [citation];
            openRagInspector(citation.id);
          };
          source.append(sourceName, inspect, excerpt);
          citations.appendChild(source);
        });
        row.appendChild(citations);
      }

      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      if (m.telemetry) {
        meta.innerHTML += `<span class="telemetry-chip">TTFT ${m.telemetry.ttft}ms</span>`;
        meta.innerHTML += `<span class="telemetry-chip">~${m.telemetry.tps} tok/s</span>`;
        meta.innerHTML += `<span class="telemetry-chip">~${m.telemetry.tokens} est. tok</span>`;
      }
      if (m.jsonValidation) {
        const validation = document.createElement('span');
        validation.className = 'telemetry-chip';
        validation.textContent = m.jsonValidation.valid ? 'JSON schema valid' : `JSON needs review · ${m.jsonValidation.errors.length} issue(s)`;
        meta.appendChild(validation);
        if (!m.jsonValidation.valid) {
          const repair = document.createElement('button');
          repair.textContent = 'Attempt JSON repair';
          repair.onclick = () => repairAssistantJson(thread, m);
          meta.appendChild(repair);
        }
      }
      if (m.role === 'assistant' && m.content) {
        const speakBtn = document.createElement('button');
        speakBtn.textContent = '🔊 Read';
        speakBtn.onclick = () => readAloud(m.content);
        meta.appendChild(speakBtn);
        const precedingUser = thread.messages[idx - 1];
        if (precedingUser?.role === 'user') {
          const regenerateBtn = document.createElement('button');
          regenerateBtn.textContent = '↻ Regenerate';
          regenerateBtn.onclick = () => {
            $('composerInput').value = precedingUser.content;
            thread.messages = thread.messages.slice(0, idx - 1);
            saveThreads();
            renderMessages(true);
            sendMessage();
          };
          meta.appendChild(regenerateBtn);
        }
      }
      if (m.role === 'user') {
        const editBtn = document.createElement('button');
        editBtn.textContent = '✎ Edit & resend';
        editBtn.onclick = () => {
          $('composerInput').value = m.content;
          thread.messages = thread.messages.slice(0, idx);
          saveThreads();
          renderMessages(true);
          $('composerInput').focus();
        };
        meta.appendChild(editBtn);
      }
      const branchBtn = document.createElement('button');
      branchBtn.textContent = '⑂ Branch';
      branchBtn.onclick = () => {
        const clone = {
          ...thread,
          id: `chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          title: `${thread.title} (Branch)`,
          messages: JSON.parse(JSON.stringify(thread.messages.slice(0, idx + 1))),
          updatedAt: Date.now()
        };
        threads.unshift(clone);
        activeThreadId = clone.id;
        followChatScroll = true;
        saveThreads();
        renderThreads();
        renderMessages(true);
        toast('Branched conversation', 'ok');
      };
      meta.appendChild(branchBtn);

      row.appendChild(meta);
      inner.appendChild(row);
    });
    if (shouldFollow) scrollElement.scrollTop = scrollElement.scrollHeight;
  }

  // Delegate copy & preview buttons inside code blocks
  document.addEventListener('click', (e) => {
    const copyId = e.target.dataset?.copyId;
    if (copyId && codeStore.has(copyId)) {
      copyText(codeStore.get(copyId).code, 'Code copied!');
    }
    const previewId = e.target.dataset?.previewId;
    if (previewId && codeStore.has(previewId)) {
      const item = codeStore.get(previewId);
      $('previewFrame').srcdoc = item.lang === 'svg'
        ? `<!DOCTYPE html><html><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0f172a;">${item.code}</body></html>`
        : item.code;
      openOverlay($('previewDrawer'));
    }
  });

  function readAloud(text) {
    if (!('speechSynthesis' in window)) {
      toast('Speech synthesis not supported in this browser', 'warn');
      return;
    }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/```[\s\S]*?```/g, 'Code block omitted.'));
    window.speechSynthesis.speak(u);
  }

  // ============================================================
  // ENGINE INITIALIZATION & LAZY LOADERS
  // ============================================================
  function syncEngineUI(engine, persist = true) {
    settings.engine = engine;
    $('headerEngineSelect').value = engine;
    $('drawerEngineSelect').value = engine;
    document.querySelectorAll('.engine-panel').forEach(p => p.classList.remove('active'));
    const panel = $(`panel-${engine}`);
    if (panel) panel.classList.add('active');
    const limits = {
      nano: 6144,
      webllm: 4096,
      wllama: Number($('wllamaCtxSelect').value) || 4096,
      transformers: 2048,
      litert: 4096,
      lmstudio: 8192
    };
    updateContextMeter(contextUsage, limits[engine] || 4096, engine !== 'nano');
    if (persist) saveSettings();
  }

  function getCurrentEnginePreset(name) {
    const config = {
      webllmModel: $('webllmModelSelect').value,
      webllmCustomModel: $('webllmCustomInput').value,
      wllamaRepo: $('wllamaRepoInput').value,
      wllamaFilename: $('wllamaFilenameInput').value,
      wllamaContext: $('wllamaCtxSelect').value,
      transformersModel: $('transformersModelSelect').value,
      transformersDevice: $('transformersDeviceSelect').value,
      transformersDtype: $('transformersDtypeSelect').value,
      litertUrl: $('litertUrlInput').value,
      lmBaseUrl: settings.lmBaseUrl,
      lmModel: settings.lmModel
    };
    return {
      name: name.trim().slice(0, 60),
      engine: settings.engine,
      samplingMode: settings.samplingMode,
      temperature: settings.temperature,
      topK: settings.topK,
      config
    };
  }

  function renderEnginePresets() {
    const select = $('enginePresetSelect');
    const current = select.value;
    select.replaceChildren(new Option('Choose preset…', ''));
    settings.enginePresets.forEach((preset, index) => {
      select.add(new Option(preset.name, String(index)));
    });
    if (current && Number(current) < select.options.length) select.value = current;
  }

  function applyEnginePreset(preset) {
    if (!preset || !['nano', 'webllm', 'wllama', 'transformers', 'litert', 'lmstudio'].includes(preset.engine)) {
      toast('This engine preset is invalid.', 'err');
      return;
    }
    const config = isRecord(preset.config) ? preset.config : {};
    for (const [id, key] of [
      ['webllmModelSelect', 'webllmModel'],
      ['webllmCustomInput', 'webllmCustomModel'],
      ['wllamaRepoInput', 'wllamaRepo'],
      ['wllamaFilenameInput', 'wllamaFilename'],
      ['wllamaCtxSelect', 'wllamaContext'],
      ['transformersModelSelect', 'transformersModel'],
      ['transformersDeviceSelect', 'transformersDevice'],
      ['transformersDtypeSelect', 'transformersDtype'],
      ['litertUrlInput', 'litertUrl']
    ]) {
      if (typeof config[key] === 'string') $(id).value = config[key];
    }
    if (typeof config.lmBaseUrl === 'string') { settings.lmBaseUrl = config.lmBaseUrl; $('lmBaseUrlInput').value = config.lmBaseUrl; }
    if (typeof config.lmModel === 'string') { settings.lmModel = config.lmModel; $('lmModelInput').value = config.lmModel; }
    settings.samplingMode = preset.samplingMode || settings.samplingMode;
    settings.temperature = Number(preset.temperature) || settings.temperature;
    settings.topK = Number(preset.topK) || settings.topK;
    $('tempSlider').value = settings.temperature;
    $('tempVal').textContent = settings.temperature;
    $('topKSlider').value = settings.topK;
    $('topKVal').textContent = settings.topK;
    syncEngineUI(preset.engine);
    $('webllmCustomInput').style.display = $('webllmModelSelect').value === 'custom' ? 'block' : 'none';
    toast(`Loaded preset “${preset.name}”. Load its model if it is not already ready.`, 'ok');
  }

  async function initNano() {
    if (typeof LanguageModel === 'undefined') {
      setStatus('Nano Unavailable', 'err');
      return false;
    }
    try {
      const avail = await LanguageModel.availability();
      if (avail === 'unavailable') {
        setStatus('Device Unavailable', 'err');
        return false;
      }
      setStatus('Loading Nano…', 'warn');
      if (nanoSession) {
        try { nanoSession.destroy(); }
        catch (error) { toast(`Previous Nano session did not close cleanly: ${error.message}`, 'warn'); }
        nanoSession = null;
      }
      nanoSession = await LanguageModel.create({
        initialPrompts: [{ role: 'system', content: settings.systemPrompt }],
        temperature: Number(settings.temperature),
        topK: Number(settings.topK),
        maxOutputTokens: Number(settings.maxOutputTokens) || 512,
        monitor(m) {
          m.addEventListener('downloadprogress', (e) => {
            const pct = Math.round(e.loaded * 100);
            setStatus(`Nano ${pct}%`, 'warn');
            setRuntimeProgress('Downloading Gemini Nano…', pct, true);
          });
        }
      });
      setStatus('Gemini Nano Ready', 'ok');
      setRuntimeProgress('Gemini Nano ready', 100, false);
      updateContextMeter(nanoSession.contextUsage || 0, nanoSession.contextWindow || 6144, !Number.isFinite(nanoSession.contextUsage));
      return true;
    } catch (err) {
      setStatus('Nano Error', 'err');
      toast(`Gemini Nano error: ${err.message}`, 'err');
      return false;
    }
  }

  async function loadWebLLM() {
    try { assertRemoteAllowed('WebLLM runtime/model download'); }
    catch (error) { return toast(error.message, 'warn'); }
    const sel = $('webllmModelSelect').value;
    const modelId = sel === 'custom' ? $('webllmCustomInput').value.trim() : sel;
    if (!modelId) return toast('Enter a valid MLC model ID', 'warn');
    try {
      setStatus('Loading WebLLM…', 'warn');
      setRuntimeProgress('Checking WebGPU compatibility…', 0, true);
      await checkWebLLMAdapter(navigator.gpu);
      setRuntimeProgress('Importing @mlc-ai/web-llm…', 5, true);
      const webllm = await import('https://esm.run/@mlc-ai/web-llm');
      webllmEngine = await webllm.CreateMLCEngine(modelId, {
        initProgressCallback: (rep) => {
          const pct = (rep.progress || 0) * 100;
          setRuntimeProgress(rep.text || 'Loading MLC weights…', pct, true);
          setStatus(`WebLLM ${Math.round(pct)}%`, 'warn');
        }
      });
      syncEngineUI('webllm');
      setStatus('WebLLM Ready', 'ok');
      setRuntimeProgress(`Loaded ${modelId}`, 100, true);
      toast(`WebLLM loaded: ${modelId}`, 'ok');
    } catch (err) {
      setStatus('WebLLM Failed', 'err');
      setRuntimeProgress(`Error: ${err.message}`, 0, true);
      toast(`WebLLM error: ${err.message}`, 'err');
    }
  }

  async function loadWllamaFromDisk(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const file = files.find(f => /-00001-of-\d+\.gguf$/i.test(f.name)) || files[0];
    const label = files.length > 1 ? `${file.name} (+${files.length - 1} parts)` : file.name;
    const input = $('wllamaFileInput');
    input.disabled = true;
    let instance;
    try {
      assertRemoteAllowed('wllama runtime download');
      setStatus('Loading GGUF…', 'warn');
      setRuntimeProgress(`Checking ${label}…`, 0, true);
      for (const part of files) await checkGgufFile(part);
      setRuntimeProgress(`Importing wllama for ${label}…`, 15, true);
      const { Wllama } = await import('https://cdn.jsdelivr.net/npm/@wllama/wllama@2/esm/index.js');
      if (wllamaInstance) {
        try { await wllamaInstance.exit(); }
        catch (error) { toast(`Previous wllama session did not close cleanly: ${error.message}`, 'warn'); }
      }
      wllamaInstance = null;
      instance = new Wllama({
        'single-thread/wllama.wasm': 'https://cdn.jsdelivr.net/npm/@wllama/wllama@2/esm/single-thread/wllama.wasm',
        'multi-thread/wllama.wasm': 'https://cdn.jsdelivr.net/npm/@wllama/wllama@2/esm/multi-thread/wllama.wasm'
      });
      await instance.loadModel(files, {
        n_ctx: Number($('wllamaCtxSelect').value) || 4096,
        n_gpu_layers: hwInfo.webgpu ? Number($('wllamaGpuInput').value) : 0
      });
      wllamaInstance = instance;
      syncEngineUI('wllama');
      setStatus('wllama Ready', 'ok');
      setRuntimeProgress(`Loaded ${label}`, 100, true);
      toast(`GGUF loaded: ${label}`, 'ok');
    } catch (err) {
      const detail = describeGgufFileError(err);
      setStatus('wllama Failed', 'err');
      setRuntimeProgress(`Error: ${detail}`, 0, true);
      toast(`wllama error: ${detail}`, 'err');
      if (instance && wllamaInstance !== instance) {
        try { await instance.exit(); }
        catch (error) { console.warn('Failed to release the partially loaded GGUF model.', error); }
      }
    } finally {
      input.value = '';
      input.disabled = false;
    }
  }

  async function loadWllamaFromHF() {
    const repo = $('wllamaRepoInput').value.trim();
    const file = $('wllamaFilenameInput').value.trim();
    if (!repo || !file) return toast('Enter HF repo and .gguf filename', 'warn');
    try {
      assertRemoteAllowed('Hugging Face model download');
      setStatus('Downloading GGUF…', 'warn');
      setRuntimeProgress('Importing wllama…', 5, true);
      const { Wllama } = await import('https://cdn.jsdelivr.net/npm/@wllama/wllama@2/esm/index.js');
      if (wllamaInstance) {
        try { await wllamaInstance.exit(); }
        catch (error) { toast(`Previous wllama session did not close cleanly: ${error.message}`, 'warn'); }
      }
      wllamaInstance = new Wllama({
        'single-thread/wllama.wasm': 'https://cdn.jsdelivr.net/npm/@wllama/wllama@2/esm/single-thread/wllama.wasm',
        'multi-thread/wllama.wasm': 'https://cdn.jsdelivr.net/npm/@wllama/wllama@2/esm/multi-thread/wllama.wasm'
      });
      await wllamaInstance.loadModelFromHF(repo, file, {
        n_ctx: Number($('wllamaCtxSelect').value) || 4096,
        n_gpu_layers: hwInfo.webgpu ? Number($('wllamaGpuInput').value) : 0,
        progressCallback: ({ loaded, total }) => {
          const pct = total ? (loaded / total) * 100 : 0;
          setRuntimeProgress(`Downloading ${file}…`, pct, true);
          setStatus(`GGUF ${Math.round(pct)}%`, 'warn');
        }
      });
      syncEngineUI('wllama');
      setStatus('wllama Ready', 'ok');
      setRuntimeProgress(`Loaded ${file}`, 100, true);
      toast(`GGUF loaded: ${file}`, 'ok');
    } catch (err) {
      setStatus('wllama Failed', 'err');
      setRuntimeProgress(`Error: ${err.message}`, 0, true);
      toast(`wllama error: ${err.message}`, 'err');
    }
  }

  async function loadTransformers() {
    const modelId = $('transformersModelSelect').value;
    const device = ($('transformersDeviceSelect').value === 'webgpu' && hwInfo.webgpu) ? 'webgpu' : 'wasm';
    const selectedDtype = $('transformersDtypeSelect').value;
    const dtype = device === 'wasm' && selectedDtype === 'q4f16' ? 'q8' : selectedDtype;
    try {
      assertRemoteAllowed('Transformers.js runtime/model download');
    } catch (error) {
      return toast(error.message, 'warn');
    }
    try {
      if (device !== $('transformersDeviceSelect').value || dtype !== selectedDtype) {
        $('transformersDeviceSelect').value = device;
        $('transformersDtypeSelect').value = dtype;
        toast(`Using Transformers.js with ${device} / ${dtype} for CPU compatibility.`, 'warn');
      }
      setStatus('Loading ONNX…', 'warn');
      setRuntimeProgress('Importing Transformers.js…', 5, true);
      const { pipeline, TextStreamer } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3/dist/transformers.min.js');
      transformersStreamerCls = TextStreamer;
      transformersPipe = await pipeline('text-generation', modelId, {
        device,
        dtype,
        progress_callback: (p) => {
          if (p.progress != null) {
            setRuntimeProgress(p.file || p.status || 'Downloading ONNX…', p.progress, true);
            setStatus(`ONNX ${Math.round(p.progress)}%`, 'warn');
          }
        }
      });
      syncEngineUI('transformers');
      setStatus('ONNX Ready', 'ok');
      setRuntimeProgress(`Loaded ${modelId}`, 100, true);
      toast(`Transformers.js ready: ${modelId}`, 'ok');
    } catch (err) {
      console.error(`Transformers.js model load failed (${modelId}, ${device}, ${dtype})`, err);
      const nextStep = device === 'webgpu'
        ? 'Try device wasm and dtype q8.'
        : 'Try the smaller SmolLM2-135M model with dtype q8, or use wllama (GGUF).';
      const message = `${describeError(err)} (${device} / ${dtype}) ${nextStep}`;
      setStatus('ONNX Failed', 'err');
      setRuntimeProgress(`Error: ${message}`, 0, true);
      toast(`Transformers.js error: ${message}`, 'err');
    }
  }

  async function loadLitert() {
    if (!hwInfo.webgpu) return toast('LiteRT-LM requires WebGPU', 'err');
    const model = $('litertFileInput').files[0] || $('litertUrlInput').value.trim();
    if (!model) return toast('Enter a LiteRT-LM model URL or choose a local .litertlm file.', 'warn');
    const button = $('loadLitertBtn');
    if (button.disabled) return;
    try {
      assertRemoteAllowed(typeof model === 'string' ? 'LiteRT-LM runtime/model download' : 'LiteRT-LM runtime download');
      button.disabled = true;
      setStatus('Loading LiteRT-LM…', 'warn');
      setRuntimeProgress('Importing @litert-lm/core…', 20, true);
      const { Engine } = await import('https://cdn.jsdelivr.net/npm/@litert-lm/core@0.21.0/+esm');
      if (litertEngine) {
        const previousEngine = litertEngine;
        litertEngine = null;
        await previousEngine.close();
      }
      setRuntimeProgress('Loading LiteRT-LM model…', 30, true);
      litertEngine = await Engine.create({ model });
      syncEngineUI('litert');
      setStatus('LiteRT-LM Loaded', 'ok');
      setRuntimeProgress('LiteRT-LM initialized', 100, true);
      toast('LiteRT-LM initialized', 'ok');
    } catch (err) {
      const detail = describeError(err);
      setStatus('LiteRT-LM Failed', 'err');
      setRuntimeProgress(`Error: ${detail}`, 0, true);
      toast(`LiteRT-LM error: ${detail}`, 'err');
    } finally {
      button.disabled = false;
    }
  }

  // Unified single-shot / streaming inference runner
  async function runInferenceEngine({ prompt, images = [], systemPrompt = settings.systemPrompt, samplingMode = settings.samplingMode, onChunk, signal }) {
    throwIfAborted(signal);
    if (images.length && settings.engine !== 'lmstudio') {
      throw new Error('Image input is currently available only through LM Studio. Select an LM Studio vision model to continue.');
    }
    const preset = SAMPLING_PRESETS[samplingMode] || SAMPLING_PRESETS.balanced;
    const temp = preset.temperature ?? settings.temperature;
    const topK = preset.topK ?? settings.topK;

    if (settings.engine === 'webllm') {
      if (!webllmEngine) throw new Error('WebLLM model not loaded. Open Settings → Load WebLLM Model.');
      const stream = await webllmEngine.chat.completions.create({
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
        stream: true,
        temperature: temp,
        max_tokens: Number(settings.maxOutputTokens) || 512
      });
      let full = '';
      for await (const ch of stream) {
        if (signal?.aborted) break;
        const d = ch.choices?.[0]?.delta?.content || '';
        if (d) { full += d; onChunk?.(full); }
      }
      throwIfAborted(signal);
      return full;
    }

    if (settings.engine === 'wllama') {
      if (!wllamaInstance) throw new Error('No GGUF loaded in wllama. Open Settings to pick a local .gguf or HF preset.');
      let full = '';
      await wllamaInstance.createCompletion(`${systemPrompt}\n\nUser: ${prompt}\nAssistant:`, {
        nPredict: Number(settings.maxOutputTokens) || 512,
        sampling: { temp, top_k: topK },
        onNewToken: (_, __, text) => {
          if (signal?.aborted) return;
          full = text;
          onChunk?.(full);
        }
      });
      throwIfAborted(signal);
      return full;
    }

    if (settings.engine === 'transformers') {
      if (!transformersPipe) throw new Error('Transformers.js pipeline not loaded. Open Settings → Load ONNX Pipeline.');
      let full = '';
      const streamer = transformersStreamerCls ? new transformersStreamerCls(transformersPipe.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (c) => { full += c; onChunk?.(full); }
      }) : undefined;
      const out = await transformersPipe([{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }], {
        max_new_tokens: Number(settings.maxOutputTokens) || 256,
        do_sample: samplingMode !== 'most-predictable',
        temperature: Math.max(0.1, temp),
        top_k: topK,
        repetition_penalty: 1.15,
        no_repeat_ngram_size: 8,
        streamer,
        signal
      });
      throwIfAborted(signal);
      if (!full) {
        const g = out?.[0]?.generated_text;
        full = Array.isArray(g) ? (g[g.length - 1]?.content || '') : String(g || '');
        onChunk?.(full);
      }
      return full;
    }

    if (settings.engine === 'litert') {
      if (!litertEngine) {
        throw new Error('LiteRT-LM engine is not ready. Open Settings to initialize a .litertlm model.');
      }
      return streamLiteRTResponse(litertEngine, {
        prompt,
        systemPrompt,
        signal,
        onChunk,
        maxOutputTokens: Number(settings.maxOutputTokens) || 512
      });
    }

    if (settings.engine === 'lmstudio') {
      const base = settings.lmBaseUrl.replace(/\/+$/, '');
      if (settings.noNetworkMode && !isLoopbackAddress(base)) {
        throw new Error('Remote LM Studio endpoints are blocked in no-network mode. Use localhost or disable the mode.');
      }
      const headers = { 'Content-Type': 'application/json' };
      if (settings.lmApiKey) headers.Authorization = `Bearer ${settings.lmApiKey}`;
      const userContent = images.length
        ? [{ type: 'text', text: prompt }, ...images.map(image => ({ type: 'image_url', image_url: { url: image.dataUrl } }))]
        : prompt;
      const resp = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model: settings.lmModel || 'local-model',
          stream: true,
          temperature: temp,
          max_tokens: Number(settings.maxOutputTokens) || 512,
          messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }]
        })
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${base}`);
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let full = '', buf = '';
      while (true) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          if (data === '[DONE]') break;
          try {
            const json = JSON.parse(data);
            const d = json.choices?.[0]?.delta?.content || '';
            if (d) { full += d; onChunk?.(full); }
          } catch (error) {
            throw new Error(`LM Studio returned malformed streaming data: ${error.message}`);
          }
        }
      }
      throwIfAborted(signal);
      return full;
    }

    // Default: Chrome Gemini Nano
    if (typeof LanguageModel === 'undefined') {
      throw new Error('Chrome LanguageModel API not found in this browser. Switch to WebLLM, wllama, Transformers.js, or LM Studio in the top bar.');
    }
    if (!nanoSession) {
      const ok = await initNano();
      if (!ok || !nanoSession) throw new Error('Could not initialize Chrome Gemini Nano.');
    }
    const opts = { signal };
    if (settings.jsonSchemaEnabled) opts.responseConstraint = getCurrentSchema();
    const stream = nanoSession.promptStreaming(prompt, opts);
    let full = '';
    for await (const chunk of stream) {
      throwIfAborted(signal);
      full += chunk;
      onChunk?.(full);
    }
    throwIfAborted(signal);
    const hasExactUsage = Number.isFinite(nanoSession.contextUsage);
    updateContextMeter(
      hasExactUsage ? nanoSession.contextUsage : estTokens(full),
      nanoSession.contextWindow || 6144,
      !hasExactUsage
    );
    return full;
  }

  async function runInference(options) {
    const signal = options.signal || activeInference?.controller.signal;
    throwIfAborted(signal);
    try {
      const result = await runInferenceEngine({ ...options, signal });
      throwIfAborted(signal);
      return result;
    } catch (error) {
      if (signal?.aborted) throwIfAborted(signal);
      const engineLabels = {
        nano: 'Chrome Gemini Nano',
        webllm: 'WebLLM',
        wllama: 'wllama',
        transformers: 'Transformers.js',
        litert: 'LiteRT-LM',
        lmstudio: 'LM Studio'
      };
      setStatus(`${engineLabels[settings.engine] || 'Model'} request failed`, 'err');
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${engineLabels[settings.engine] || 'Model'}: ${detail} Check that the selected model is loaded and its settings are correct.`);
    }
  }

  // ============================================================
  // CHAT SEND FLOW
  // ============================================================
  async function sendMessage() {
    if (isGenerating) return;
    let text = $('composerInput').value.trim();
    if (!text && !attachments.length) return;
    const imageAttachments = attachments.filter(file => file.dataUrl);
    if (imageAttachments.length && settings.engine !== 'lmstudio') {
      return toast('Image input requires LM Studio with a vision-capable model. Select that engine or remove the images.', 'warn');
    }
    if (imageAttachments.length && settings.piiRedact) {
      toast('Privacy review can redact text, but cannot inspect image contents.', 'warn');
    }
    let responseSchema = null;
    if (settings.jsonSchemaEnabled) {
      try { responseSchema = getCurrentSchema(); }
      catch (error) { return toast(error.message, 'err'); }
    }
    const generation = beginGeneration('Chat response');
    if (!generation) return;
    isGenerating = true;
    updateGenerationControls();

    let thread = getActiveThread() || createThread();
    let payload = text;
    if (attachments.length) {
      const textAtts = attachments.filter(a => a.textContent);
      if (textAtts.length) {
        payload += '\n\n' + textAtts.map(a => `[File: ${a.name}]\n${a.textContent}`).join('\n\n');
      }
      const imageNames = imageAttachments.map(image => image.name);
      if (imageNames.length) payload += `${payload ? '\n\n' : ''}[Images attached: ${imageNames.join(', ')}]`;
    }
    let ragMatches = [];
    try {
      ragMatches = await retrieveRagSnippets(text);
    } catch (error) {
      toast(`Knowledge retrieval failed: ${error.message}`, 'err');
    }
    lastRagMatches = ragMatches;
    if (ragMatches.length) {
      payload += '\n\n[Local RAG Context]\n' + ragMatches.map(match =>
        `(${match.name}; relevance ${match.score}; matched: ${match.matches.join(', ') || 'semantic match'}): ${match.text}`
      ).join('\n---\n');
      const distinctSources = new Set(ragMatches.map(match => match.id)).size;
      const avgScore = ragMatches.reduce((sum, match) => sum + match.score, 0) / ragMatches.length;
      const repeated = new Set(ragMatches.map(match => match.text.slice(0, 100))).size < ragMatches.length;
      const quality = avgScore >= 0.45 && distinctSources > 0 && !repeated ? 'strong lexical/semantic signal' : 'review matches for relevance or repetition';
      $('ragContextInfo').textContent = `Context quality: ${quality} · ${ragMatches.length} excerpts from ${distinctSources} source${distinctSources === 1 ? '' : 's'}: ${ragMatches.map(match => `${match.name} [${match.matches.join(', ') || 'semantic'}]`).join(' · ')}`;
      $('ragContextInfo').hidden = false;
    } else {
      $('ragContextInfo').hidden = true;
      $('ragContextInfo').textContent = '';
    }
    const redactedPayload = redactPII(payload);
    let redactStoredUserText = settings.piiRedact;
    if (settings.privacyReview && redactedPayload !== payload) {
      const reviewedPayload = await requestPrivacyReview(payload, generation.controller.signal, settings.piiRedact);
      if (reviewedPayload === null) {
        isGenerating = false;
        endGeneration(generation);
        return;
      }
      redactStoredUserText ||= reviewedPayload === redactedPayload;
      payload = reviewedPayload;
    } else if (settings.piiRedact) {
      payload = redactedPayload;
    }
    if (settings.jsonSchemaEnabled && settings.engine !== 'nano') {
      payload += `\n\nRespond ONLY with valid JSON matching this schema:\n${$('schemaInput').value}`;
    }

    const userMessageText = [text, ...imageAttachments.map(image => `[Image: ${image.name}]`)].filter(Boolean).join('\n\n');
    const storedUserMessage = redactStoredUserText ? redactPII(userMessageText) : userMessageText;
    if (!thread.messages.length && text) {
      thread.title = storedUserMessage.slice(0, 34) + (storedUserMessage.length > 34 ? '…' : '');
    }
    thread.messages.push({
      role: 'user',
      content: storedUserMessage,
      attachments: attachments.map(file => ({ name: file.name, type: file.type || 'unknown', size: file.size || 0 }))
    });
    const assistantMsg = {
      role: 'assistant',
      content: '',
      telemetry: null,
      citations: ragMatches.map(({ id, name, text: excerpt, matches, score, chunk }) =>
        ({ id, name, text: excerpt, matches, score, chunk })
      )
    };
    thread.messages.push(assistantMsg);

    $('composerInput').value = '';
    $('composerInput').style.height = 'auto';
    attachments = [];
    renderAttachments();
    updateDraftTokens();
    renderThreads();
    followChatScroll = true;
    renderMessages();

    $('sendBtn').style.display = 'none';
    $('stopBtn').style.display = 'inline-flex';
    const t0 = performance.now();
    let firstTokenAt = 0;

    try {
      const full = await runInference({
        prompt: payload,
        images: imageAttachments,
        signal: generation.controller.signal,
        systemPrompt: thread.customInstruction?.trim() || settings.systemPrompt,
        onChunk: (txt) => {
          if (generation.controller.signal.aborted || !threads.includes(thread) || !thread.messages.includes(assistantMsg)) return;
          if (!firstTokenAt) firstTokenAt = performance.now();
          assistantMsg.content = txt;
          if (activeThreadId !== thread.id) return;
          const messageIndex = thread.messages.indexOf(assistantMsg);
          const activeBubble = $('chatInner').querySelector(`.msg-row[data-message-index="${messageIndex}"] .msg-bubble`);
          if (!activeBubble) return;
          activeBubble.innerHTML = renderMarkdown(txt);
          if (isNearChatBottom()) $('chatScroll').scrollTop = $('chatScroll').scrollHeight;
        }
      });
      const elapsedSec = Math.max(0.05, (performance.now() - (firstTokenAt || t0)) / 1000);
      const toks = estTokens(full);
      assistantMsg.telemetry = {
        ttft: Math.round((firstTokenAt || performance.now()) - t0),
        tps: (toks / elapsedSec).toFixed(1),
        tokens: toks
      };
      if (responseSchema) {
        const report = documentTools.validateStructuredOutput(full, responseSchema);
        assistantMsg.jsonValidation = { valid: report.valid, errors: report.errors };
      }
      if (settings.engine !== 'nano') {
        const totalToks = thread.messages.reduce((s, m) => s + estTokens(m.content), 0);
        updateContextMeter(totalToks, 4096);
      }

      async function repairAssistantJson(thread, message) {
        if (!threads.includes(thread)) return toast('This conversation was removed.', 'warn');
        let schema;
        try { schema = getCurrentSchema(); }
        catch (error) { return toast(error.message, 'err'); }
        const generation = beginGeneration('JSON repair');
        if (!generation) return;
        try {
          const repaired = await runInference({
            prompt: `Repair the supplied response so it is valid JSON and matches this schema. Return JSON only. Do not invent missing facts; use null or an empty value only if the schema allows it.\n\nSchema:\n${JSON.stringify(schema)}\n\nResponse:\n${message.content}`,
            signal: generation.controller.signal,
            systemPrompt: 'You repair structured data conservatively. Output only valid JSON.'
          });
          const report = documentTools.validateStructuredOutput(repaired, schema);
          if (!report.valid) {
            message.jsonValidation = { valid: false, errors: report.errors };
            toast(`Repair did not satisfy the schema: ${report.errors.slice(0, 3).join(' ')}`, 'warn');
          } else {
            message.content = repaired;
            message.jsonValidation = { valid: true, errors: [] };
            message.telemetry = null;
            toast('JSON repair passed schema validation.', 'ok');
          }
        } catch (error) {
          toast(`JSON repair failed: ${error.message}`, 'err');
        } finally {
          saveThreads();
          renderMessages();
          endGeneration(generation);
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        assistantMsg.content += '\n\n[Stopped]';
      } else {
        assistantMsg.role = 'error';
        assistantMsg.content = `Error: ${err.message}`;
      }
    } finally {
      isGenerating = false;
      endGeneration(generation);
      $('sendBtn').style.display = 'inline-flex';
      $('stopBtn').style.display = 'none';
      saveThreads();
      renderMessages();
    }
  }

  // ============================================================
  // ATTACHMENTS & DRAFT TOKEN COUNTER
  // ============================================================
  function renderAttachments() {
    const container = $('attachments');
    container.replaceChildren();
    attachments.forEach((attachment, index) => {
      const chip = document.createElement('span');
      chip.className = 'attach-chip';
      const fileInfo = document.createElement('span');
      fileInfo.className = 'attach-info';
      fileInfo.textContent = `${attachment.name} · ${attachment.type || 'file'} · ${((attachment.size || 0) / 1024).toFixed(0)} KB`;
      fileInfo.title = fileInfo.textContent;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = `Remove ${attachment.name}`;
      remove.setAttribute('aria-label', `Remove attachment ${attachment.name}`);
      remove.onclick = () => {
        attachments.splice(index, 1);
        renderAttachments();
        updateDraftTokens();
      };
      chip.append(fileInfo, remove);
      container.appendChild(chip);
    });
  }

  function updateDraftTokens() {
    const draft = $('composerInput').value + attachments.map(a => a.textContent || '').join('');
    const toks = estTokens(draft);
    const badge = $('draftTokenBadge');
    badge.textContent = `~${toks} tokens`;
    badge.className = `draft-tokens ${toks > contextWindowLimit * 0.6 ? 'warn' : ''}`;
  }

  function getCurrentSchema() {
    try {
      const schema = JSON.parse($('schemaInput').value);
      if (!isRecord(schema)) throw new Error('The schema root must be a JSON object.');
      return schema;
    } catch (error) {
      throw new Error(`Invalid JSON schema: ${error.message}`);
    }
  }

  // ============================================================
  // EVENT WIRING
  // ============================================================
  const sidebarMediaQuery = window.matchMedia('(max-width: 1050px)');
  function setSidebarOpen(open) {
    const sidebar = $('sidebar');
    sidebar.classList.toggle('collapsed', !open);
    sidebar.setAttribute('aria-hidden', String(!open));
    sidebar.inert = !open;
    $('toggleSidebarBtn').setAttribute('aria-expanded', String(open));
    $('sidebarBackdrop').hidden = !open || !sidebarMediaQuery.matches;
  }
  function syncSidebarForViewport() {
    setSidebarOpen(!sidebarMediaQuery.matches);
  }
  syncSidebarForViewport();
  if (sidebarMediaQuery.addEventListener) sidebarMediaQuery.addEventListener('change', syncSidebarForViewport);
  else sidebarMediaQuery.addListener(syncSidebarForViewport);
  $('toggleSidebarBtn').onclick = () => setSidebarOpen($('sidebar').classList.contains('collapsed'));
  $('sidebarBackdrop').onclick = () => {
    setSidebarOpen(false);
    $('toggleSidebarBtn').focus();
  };
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && sidebarMediaQuery.matches && !$('sidebar').classList.contains('collapsed')) {
      setSidebarOpen(false);
      $('toggleSidebarBtn').focus();
    }
  });
  $('newChatBtn').onclick = () => {
    createThread();
    if (sidebarMediaQuery.matches) setSidebarOpen(false);
    if (nanoSession) initNano();
  };
  $('searchChatsInput').oninput = renderThreads;
  $('chatFilterSelect').onchange = renderThreads;
  $('chatLabelFilter').onchange = renderThreads;
  $('chatScroll').addEventListener('scroll', () => {
    followChatScroll = isNearChatBottom();
  }, { passive: true });
  $('threadInstructionInput').oninput = () => {
    const thread = getActiveThread();
    if (!thread) return;
    thread.customInstruction = $('threadInstructionInput').value;
    saveThreads();
  };

  $('openSettingsBtn').onclick = () => openOverlay($('settingsDrawer'));
  $('closeSettingsBtn').onclick = () => closeOverlay($('settingsDrawer'));
  $('closePreviewBtn').onclick = () => closeOverlay($('previewDrawer'));
  $('closeRagInspectorBtn').onclick = () => closeOverlay($('ragInspectorModal'));
  $('closeImportPreviewBtn').onclick = () => closeOverlay($('importPreviewModal'));
  $('cancelImportBtn').onclick = () => closeOverlay($('importPreviewModal'));
  $('renameRagDocBtn').onclick = async () => {
    const id = $('ragRenameInput').dataset.docId;
    const name = $('ragRenameInput').value.trim();
    if (!id || !name) return toast('Enter a source name first.', 'warn');
    const doc = ragDocs.find(candidate => candidate.id === id);
    if (!doc) return toast('That knowledge source is no longer available.', 'warn');
    const updated = { ...doc, name: name.slice(0, 120) };
    try {
      const db = await openRagDB();
      const tx = db.transaction('docs', 'readwrite');
      tx.objectStore('docs').put(updated);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('The source could not be renamed.'));
        tx.onabort = () => reject(tx.error || new Error('The rename was aborted.'));
      });
      db.close();
      ragDocs = ragDocs.map(candidate => candidate.id === id ? updated : candidate);
      $('ragInspectorTitle').textContent = updated.name;
      renderRagList();
      toast('Knowledge source renamed.', 'ok');
    } catch (error) {
      toast(`Could not rename source: ${error.message}`, 'err');
    }
  };

  $('openDiagBtn').onclick = () => {
    const rows = [
      ['LanguageModel API', typeof LanguageModel !== 'undefined' ? 'Present' : 'Missing'],
      ['WebGPU (navigator.gpu)', hwInfo.webgpu ? 'Supported' : 'Unavailable'],
      ['GPU Adapter', hwInfo.adapter],
      ['Device Memory', hwInfo.ram],
      ['crossOriginIsolated', hwInfo.coi ? 'Yes (multi-thread WASM)' : 'No (single-thread WASM)'],
      ['Storage Quota', hwInfo.quota],
      ['WebMCP (modelContext)', hwInfo.webMcp],
      ['Active Engine', settings.engine],
      ['Conversations', String(threads.length)],
      ['Indexed documents', String(ragDocs.length)],
      ['API key persistence', settings.persistApiKey ? 'Opted in' : 'Off'],
      ['Notifications', 'Notification' in window ? Notification.permission : 'Unavailable']
    ];
    $('diagRows').innerHTML = rows.map(([k, v]) => `<div class="diag-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join('');
    openOverlay($('diagModal'));
  };
  $('closeDiagBtn').onclick = () => closeOverlay($('diagModal'));
  $('copyInternalsBtn').onclick = () => copyText('chrome://on-device-internals', 'Copied chrome://on-device-internals');
  $('copyFlagsBtn').onclick = () => copyText('chrome://flags', 'Copied chrome://flags');

  $('persistBtn').onclick = async () => {
    if (!navigator.storage?.persist) return toast('Storage persistence API unavailable', 'warn');
    try {
      const ok = await navigator.storage.persist();
      toast(ok ? 'Persistent storage granted!' : 'Browser denied persistence', ok ? 'ok' : 'warn');
    } catch (error) {
      toast(`Could not request persistent storage: ${error.message}`, 'err');
    }
  };

  // Tabs
  workspaceUI = window.LBAIWorkspaceTools.init({
    begin: beginGeneration, end: endGeneration, infer: runInference,
    toast, download: downloadBlob, copy: copyText, filename: safeFilename,
    retrieve: retrieveRagSnippets,
    review: async (prompt, signal) => {
      const redacted = redactPII(prompt);
      if (settings.privacyReview && redacted !== prompt) {
        return requestPrivacyReview(prompt, signal, settings.piiRedact);
      }
      return settings.piiRedact ? redacted : prompt;
    },
    inspect: match => { lastRagMatches = [match]; openRagInspector(match.id); },
    sections: documentSections,
    saveSections: sections => persistJson(STORAGE_DOCUMENT_SECTIONS, sections),
    isBusy: () => Boolean(activeInference),
    closeSidebar: () => { if (sidebarMediaQuery.matches) setSidebarOpen(false); }
  });
  const tabButtons = [...document.querySelectorAll('.tab-btn')];
  function activateTab(btn) {
    document.querySelectorAll('.tab-btn').forEach(tab => {
      const active = tab === btn;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    document.querySelectorAll('.view-pane').forEach(pane => pane.classList.remove('active'));
    $(`view-${btn.dataset.tab}`).classList.add('active');
    btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  tabButtons.forEach((btn, index) => {
    btn.onclick = () => activateTab(btn);
    btn.onkeydown = event => {
      let targetIndex = index;
      if (event.key === 'ArrowRight') targetIndex = (index + 1) % tabButtons.length;
      else if (event.key === 'ArrowLeft') targetIndex = (index - 1 + tabButtons.length) % tabButtons.length;
      else if (event.key === 'Home') targetIndex = 0;
      else if (event.key === 'End') targetIndex = tabButtons.length - 1;
      else return;
      event.preventDefault();
      activateTab(tabButtons[targetIndex]);
      tabButtons[targetIndex].focus();
    };
  });

  // Engine switcher sync
  $('headerEngineSelect').onchange = (e) => {
    syncEngineUI(e.target.value);
    renderModelCard();
    if (e.target.value !== 'nano') openOverlay($('settingsDrawer'), e.target);
    else initNano();
  };
  $('drawerEngineSelect').onchange = (e) => {
    syncEngineUI(e.target.value);
    renderModelCard();
    if (e.target.value === 'nano') initNano();
  };

  // Engine controls
  $('personaPresetSelect').onchange = (e) => {
    settings.systemPrompt = e.target.value;
    $('systemPromptInput').value = e.target.value;
    saveSettings();
  };
  $('systemPromptInput').onchange = (e) => { settings.systemPrompt = e.target.value; saveSettings(); };
  $('tempSlider').oninput = (e) => { settings.temperature = Number(e.target.value); $('tempVal').textContent = e.target.value; saveSettings(); };
  $('topKSlider').oninput = (e) => { settings.topK = Number(e.target.value); $('topKVal').textContent = e.target.value; saveSettings(); };
  $('requestTimeoutInput').onchange = e => {
    const seconds = Number(e.target.value);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 3600) {
      e.target.value = settings.requestTimeoutMs / 1000;
      return toast('Timeout must be between 0 and 3600 seconds.', 'warn');
    }
    settings.requestTimeoutMs = seconds * 1000;
    saveSettings();
  };
  $('maxOutputTokensInput').onchange = e => {
    const tokens = Number(e.target.value);
    if (!Number.isInteger(tokens) || tokens < 16 || tokens > 8192) {
      e.target.value = settings.maxOutputTokens;
      return toast('Maximum output must be between 16 and 8192 tokens.', 'warn');
    }
    settings.maxOutputTokens = tokens;
    saveSettings();
    if (settings.engine === 'nano' && nanoSession) {
      toast('Output limit saved. Reload Gemini Nano to apply it to the current session.', 'info');
    }
  };
  $('saveEnginePresetBtn').onclick = () => {
    const name = $('enginePresetName').value.trim();
    if (!name) return toast('Enter a name for this engine preset.', 'warn');
    const preset = getCurrentEnginePreset(name);
    const existing = settings.enginePresets.findIndex(item => item.name.toLowerCase() === preset.name.toLowerCase());
    if (existing >= 0 && !window.confirm(`Replace saved preset “${settings.enginePresets[existing].name}”?`)) return;
    if (existing >= 0) settings.enginePresets[existing] = preset;
    else settings.enginePresets.push(preset);
    saveSettings();
    renderEnginePresets();
    renderModelCard();
    $('enginePresetSelect').value = String(existing >= 0 ? existing : settings.enginePresets.length - 1);
    toast(`Saved engine preset “${preset.name}”.`, 'ok');
  };
  $('enginePresetSelect').onchange = () => {
    const preset = settings.enginePresets[Number($('enginePresetSelect').value)];
    if (preset) $('enginePresetName').value = preset.name;
  };
  $('loadEnginePresetBtn').onclick = () => {
    const preset = settings.enginePresets[Number($('enginePresetSelect').value)];
    if (!preset) return toast('Choose an engine preset first.', 'warn');
    applyEnginePreset(preset);
  };
  $('deleteEnginePresetBtn').onclick = () => {
    const index = Number($('enginePresetSelect').value);
    if (!Number.isInteger(index) || !settings.enginePresets[index]) return toast('Choose an engine preset first.', 'warn');
    if (!window.confirm(`Delete preset “${settings.enginePresets[index].name}”?`)) return;
    settings.enginePresets.splice(index, 1);
    saveSettings();
    renderEnginePresets();
    $('enginePresetName').value = '';
  };
  $('initNanoBtn').onclick = initNano;

  $('webllmModelSelect').onchange = (e) => $('webllmCustomInput').style.display = e.target.value === 'custom' ? 'block' : 'none';
  $('loadWebLLMBtn').onclick = loadWebLLM;

  $('wllamaPresetSelect').onchange = (e) => {
    const [r, f] = e.target.value.split('|');
    $('wllamaRepoInput').value = r;
    $('wllamaFilenameInput').value = f;
  };
  $('wllamaFileInput').onchange = (e) => loadWllamaFromDisk(e.target.files);
  $('loadWllamaHfBtn').onclick = loadWllamaFromHF;

  $('loadTransformersBtn').onclick = loadTransformers;
  $('loadLitertBtn').onclick = loadLitert;

  $('lmBaseUrlInput').onchange = (e) => { settings.lmBaseUrl = e.target.value; saveSettings(); };
  $('lmModelInput').onchange = (e) => { settings.lmModel = e.target.value; saveSettings(); };
  $('lmApiKeyInput').onchange = (e) => { settings.lmApiKey = e.target.value; saveSettings(); };
  $('persistApiKeyToggle').onchange = e => {
    settings.persistApiKey = e.target.checked;
    saveSettings();
    toast(settings.persistApiKey ? 'API key will be remembered on this device.' : 'API key will not be saved to browser storage.', 'info');
  };
  $('noNetworkModeToggle').onchange = e => {
    settings.noNetworkMode = e.target.checked;
    $('noNetworkStatus').textContent = settings.noNetworkMode
      ? 'No-network mode on · remote imports and endpoints blocked'
      : 'Remote requests allowed';
    saveSettings();
  };
  $('wllamaCtxSelect').onchange = () => {
    if (settings.engine === 'wllama') updateContextMeter(contextUsage, Number($('wllamaCtxSelect').value), true);
  };
  $('testLmBtn').onclick = async () => {
    try {
      const base = settings.lmBaseUrl.replace(/\/+$/, '');
      if (settings.noNetworkMode && !isLoopbackAddress(base)) {
        throw new Error('Remote LM Studio endpoints are blocked in no-network mode. Use localhost or disable the mode.');
      }
      const res = await fetch(`${base}/models`, { headers: settings.lmApiKey ? { Authorization: `Bearer ${settings.lmApiKey}` } : {} });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toast('Connected to LM Studio / OpenAI endpoint!', 'ok');
      setStatus('LM Studio Ready', 'ok');
    } catch (err) {
      toast(`Connection failed: ${err.message}`, 'err');
    }
  };

  // Sampling Mode pills
  document.querySelectorAll('#samplingPills .pill').forEach(p => {
    p.onclick = () => {
      document.querySelectorAll('#samplingPills .pill').forEach(x => {
        x.classList.remove('active');
        x.setAttribute('aria-pressed', 'false');
      });
      p.classList.add('active');
      p.setAttribute('aria-pressed', 'true');
      settings.samplingMode = p.dataset.mode;
      saveSettings();
    };
  });

  // PII & JSON Schema toggles
  $('piiToggleBtn').onclick = () => {
    settings.piiRedact = !settings.piiRedact;
    $('piiToggleBtn').classList.toggle('active', settings.piiRedact);
    $('piiToggleBtn').setAttribute('aria-pressed', String(settings.piiRedact));
    $('piiToggleBtn').textContent = `PII Redact: ${settings.piiRedact ? 'On' : 'Off'}`;
    $('privacyReviewToggle').classList.toggle('active', settings.privacyReview);
    $('privacyReviewToggle').textContent = `Privacy Review: ${settings.privacyReview ? 'On' : 'Off'}`;
    saveSettings();
  };
  $('privacyReviewToggle').onclick = () => {
    settings.privacyReview = !settings.privacyReview;
    $('privacyReviewToggle').classList.toggle('active', settings.privacyReview);
    $('privacyReviewToggle').setAttribute('aria-pressed', String(settings.privacyReview));
    $('privacyReviewToggle').textContent = `Privacy Review: ${settings.privacyReview ? 'On' : 'Off'}`;
    saveSettings();
  };
  $('schemaToggleBtn').onclick = () => {
    settings.jsonSchemaEnabled = !settings.jsonSchemaEnabled;
    $('schemaToggleBtn').classList.toggle('active', settings.jsonSchemaEnabled);
    $('schemaToggleBtn').setAttribute('aria-pressed', String(settings.jsonSchemaEnabled));
    $('schemaBox').classList.toggle('open', settings.jsonSchemaEnabled);
    saveSettings();
  };

  // Compact & Continue
  $('compactBtn').onclick = async () => {
    const thread = getActiveThread();
    if (!thread || !thread.messages.length) return;
    const generation = beginGeneration('Context compaction');
    if (!generation) return;
    const transcript = thread.messages.map(m => `${m.role}: ${m.content}`).join('\n');
    toast('Compacting conversation…', 'info');
    try {
      const summary = await runInference({
        prompt: `Summarize the key facts and decisions from this conversation so we can continue:\n\n${transcript.slice(-8000)}`,
        signal: generation.controller.signal,
        systemPrompt: 'Provide a concise summary preserving important context.'
      });
      thread.messages = [{ role: 'assistant', content: `**Conversation Summary (Compacted):**\n\n${summary}` }];
      if (nanoSession) await initNano();
      updateContextMeter(estTokens(summary));
      saveThreads();
      renderMessages();
      toast('Context compacted!', 'ok');
    } catch (err) {
      toast(`Compact ${err.name === 'AbortError' ? 'stopped' : 'failed'}: ${err.message}`, 'err');
    } finally {
      endGeneration(generation);
    }
  };

  // Composer input + Slash commands
  $('composerInput').oninput = () => {
    const el = $('composerInput');
    el.style.height = 'auto';
    el.style.height = Math.min(180, el.scrollHeight) + 'px';
    $('slashMenu').classList.toggle('open', el.value === '/');
    updateDraftTokens();
  };
  $('composerInput').onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('slashMenu').classList.remove('open');
      sendMessage();
    }
  };
  document.querySelectorAll('.slash-item').forEach(btn => {
    btn.onclick = () => {
      $('composerInput').value = btn.dataset.slash;
      $('slashMenu').classList.remove('open');
      $('composerInput').focus();
      updateDraftTokens();
    };
  });
  $('sendBtn').onclick = sendMessage;
  function stopActiveGeneration() {
    if (!activeInference) return;
    activeInference.controller.abort();
    $('stopGenerationBtn').disabled = true;
    $('stopGenerationBtn').textContent = 'Stopping…';
    $('stopBtn').disabled = true;
    $('stopBtn').textContent = 'Stopping…';
  }
  $('stopBtn').onclick = stopActiveGeneration;
  $('stopGenerationBtn').onclick = stopActiveGeneration;
  function resolvePrivacyReview(choice) {
    if (!privacyReviewResolver) return;
    const resolve = privacyReviewResolver;
    privacyReviewResolver = null;
    closeOverlay($('privacyReviewModal'));
    $('privacyReviewText').value = '';
    resolve(choice);
  }
  function requestPrivacyReview(text, signal, forceRedaction) {
    const redacted = redactPII(text);
    if (redacted === text) return Promise.resolve(text);
    $('privacyReviewSummary').textContent = forceRedaction
      ? 'Likely sensitive text was detected. PII redaction is enabled, so only the redacted version can be sent.'
      : 'Review this local redaction preview. Only text sent to the selected inference engine leaves this chat view.';
    $('privacyReviewText').value = redacted;
    $('privacySendOriginalBtn').hidden = forceRedaction;
    return new Promise(resolve => {
      const finish = choice => {
        signal?.removeEventListener('abort', onAbort);
        resolvePrivacyReview(choice);
      };
      const onAbort = () => finish(null);
      privacyReviewResolver = choice => resolve(choice);
      $('privacySendRedactedBtn').onclick = () => finish(redacted);
      $('privacySendOriginalBtn').onclick = () => finish(text);
      $('privacyCancelBtn').onclick = () => finish(null);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      openOverlay($('privacyReviewModal'), $('sendBtn'));
    });
  }

  // Attachments, Screen Capture, Voice
  $('attachFileBtn').onclick = () => $('attachFileInput').click();
  const MAX_ATTACHMENT_COUNT = 10;
  const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
  function assertAttachmentCapacity(size) {
    if (attachments.length >= MAX_ATTACHMENT_COUNT) {
      throw new Error(`Chats are limited to ${MAX_ATTACHMENT_COUNT} attachments.`);
    }
    const total = attachments.reduce((sum, attachment) => sum + (attachment.size || 0), 0);
    if (total + size > MAX_ATTACHMENT_BYTES) {
      throw new Error('Attachments in a chat are limited to 20 MB total. Remove a file before adding another.');
    }
  }
  $('attachFileInput').onchange = async (e) => {
    for (const file of e.target.files || []) {
      try {
        assertAttachmentCapacity(file.size);
        if (file.type.startsWith('image/')) {
          if (file.size > 10 * 1024 * 1024) throw new Error('Images are limited to 10 MB per attachment.');
          attachments.push({
            name: file.name,
            type: file.type,
            size: file.size,
            dataUrl: await readFileAsDataUrl(file),
            textContent: ''
          });
        } else {
          const textContent = await extractFileText(file);
          attachments.push({ name: file.name, type: file.type || 'text', size: file.size, textContent });
        }
      } catch (error) {
        toast(`Could not attach ${file.name}: ${error.message}`, 'err');
      }
    }
    renderAttachments();
    updateDraftTokens();
    e.target.value = '';
  };

  $('screenCapBtn').onclick = async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) return toast('Screen capture not supported', 'warn');
    let stream;
    let video;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.style.position = 'fixed';
      video.style.width = '1px';
      video.style.height = '1px';
      video.style.opacity = '0';
      document.body.appendChild(video);
      video.srcObject = stream;
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error('Could not read the selected screen stream.'));
      });
      await video.play();
      if (!video.videoWidth || !video.videoHeight) throw new Error('The selected screen stream has no readable frame.');
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 2048 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not create an image canvas.');
      context.drawImage(video, 0, 0);
      const dataUrl = canvas.toDataURL('image/png');
      const name = `Screenshot ${new Date().toLocaleTimeString()}`;
      const size = Math.round(dataUrl.length * 0.75);
      assertAttachmentCapacity(size);
      if (size > 10 * 1024 * 1024) throw new Error('Captured image exceeds the 10 MB per-image limit.');
      attachments.push({ name, type: 'image/png', size, dataUrl, textContent: '' });
      renderAttachments();
      toast('Screen frame captured. Image analysis requires an LM Studio vision model.', 'ok');
    } catch (error) {
      toast(`Screen capture failed: ${error.message}`, 'err');
    } finally {
      stream?.getTracks().forEach(track => track.stop());
      video?.remove();
    }
  };
  $('voiceBtn').onclick = () => {
    if (activeRecognition) {
      try { activeRecognition.stop(); }
      catch (error) { toast(`Voice input could not stop: ${error.message}`, 'err'); }
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return toast('SpeechRecognition not supported in this browser', 'warn');
    const rec = new SR();
    activeRecognition = rec;
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onstart = () => {
      $('voiceBtn').textContent = '⏹ Stop voice';
      $('voiceBtn').setAttribute('aria-pressed', 'true');
      toast('Listening… speak your prompt', 'info');
    };
    rec.onresult = (ev) => {
      const transcript = Array.from(ev.results).map(result => result[0]?.transcript || '').join(' ').trim();
      if (transcript) $('composerInput').value += `${transcript} `;
      updateDraftTokens();
    };
    rec.onerror = (ev) => {
      if (ev.error !== 'aborted' && ev.error !== 'no-speech') toast(`Voice error: ${ev.error}`, 'err');
    };
    rec.onend = () => {
      clearTimeout(rec.stopTimer);
      if (activeRecognition === rec) activeRecognition = null;
      $('voiceBtn').textContent = '🎤 Voice';
      $('voiceBtn').setAttribute('aria-pressed', 'false');
    };
    try {
      rec.start();
      rec.stopTimer = setTimeout(() => {
        if (activeRecognition !== rec) return;
        try { rec.stop(); }
        catch (error) { toast(`Voice input could not stop cleanly: ${error.message}`, 'err'); }
        toast('Voice input stopped after 60 seconds.', 'info');
      }, 60000);
    } catch (error) {
      activeRecognition = null;
      toast(`Voice input could not start: ${error.message}`, 'err');
    }
  };

  // RAG Dropzone
  $('ragDropzone').onclick = event => {
    event.preventDefault();
    $('ragFileInput').click();
  };
  $('ragFileInput').onchange = async (e) => {
    for (const file of e.target.files || []) {
      try {
        await saveRagDoc(file.name, await extractFileText(file));
      } catch (error) {
        toast(`Could not index ${file.name}: ${error.message}`, 'err');
      }
    }
    e.target.value = '';
  };
  $('ragDropzone').ondragover = (e) => { e.preventDefault(); $('ragDropzone').classList.add('dragover'); };
  $('ragDropzone').ondragleave = () => $('ragDropzone').classList.remove('dragover');
  $('ragDropzone').ondrop = async (e) => {
    e.preventDefault();
    $('ragDropzone').classList.remove('dragover');
    for (const file of e.dataTransfer.files || []) {
      try {
        await saveRagDoc(file.name, await extractFileText(file));
      } catch (error) {
        toast(`Could not index ${file.name}: ${error.message}`, 'err');
      }
    }
  };
  $('semanticRagBtn').onclick = loadSemanticSearch;
  $('compareRetrievalBtn').onclick = () => compareRetrieval($('knowledgeQuery').value.trim() || $('composerInput').value.trim());
  $('buildKnowledgeGraphBtn').onclick = () => {
    try { renderKnowledgeGraph(); }
    catch (error) { toast(`Knowledge graph could not be built: ${error.message}`, 'err'); }
  };
  $('ragVersionSelect').onchange = () => {
    const doc = ragDocs.find(candidate => candidate.id === $('ragRenameInput').dataset.docId);
    const version = doc?.history?.[Number($('ragVersionSelect').value)];
    $('ragVersionText').textContent = version?.content || '';
  };

  // Export / Import
  $('exportMdBtn').onclick = () => {
    const t = getActiveThread();
    if (!t) return;
    const md = `# ${t.title}\n\n` + t.messages.map(m => `## ${m.role.toUpperCase()}\n\n${m.content}\n`).join('\n---\n\n');
    downloadBlob(new Blob([md], { type: 'text/markdown;charset=utf-8' }), `${safeFilename(t.title)}.md`);
  };
  $('exportTxtBtn').onclick = () => {
    const thread = getActiveThread();
    if (!thread) return;
    const text = `${thread.title}\n${'='.repeat(thread.title.length)}\n\n` +
      thread.messages.map(message => `${message.role.toUpperCase()}\n${message.content}`).join('\n\n--------------------\n\n');
    downloadBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${safeFilename(thread.title)}.txt`);
  };
  $('exportHtmlBtn').onclick = () => {
    const thread = getActiveThread();
    if (!thread) return;
    const body = thread.messages.map(message =>
      `<article><h2>${escapeHtml(message.role)}</h2><div>${renderMarkdown(message.content)}</div></article>`
    ).join('\n');
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(thread.title)}</title><style>body{max-width:820px;margin:40px auto;padding:0 20px;font:16px/1.65 system-ui;color:#172033}article{padding:18px 0;border-bottom:1px solid #d5dbe5}h1{font-size:28px}h2{font-size:13px;text-transform:uppercase;color:#64748b}pre{overflow:auto;padding:14px;background:#f1f5f9;border-radius:8px}blockquote{border-left:3px solid #38bdf8;padding-left:14px}</style></head><body><h1>${escapeHtml(thread.title)}</h1>${body}</body></html>`;
    downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `${safeFilename(thread.title)}.html`);
  };
  $('exportJsonBtn').onclick = () => {
    downloadBlob(new Blob([JSON.stringify(threads, null, 2)], { type: 'application/json' }), 'local-ai-studio-chats.json');
  };
  $('importJsonBtn').onclick = () => $('importJsonInput').click();
  let pendingImportedThreads = [];
  $('importJsonInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('Choose a file smaller than 10 MB.');
      pendingImportedThreads = normalizeImportedThreads(JSON.parse(await file.text()));
      const list = $('importPreviewList');
      list.replaceChildren();
      pendingImportedThreads.forEach((thread, index) => {
        const label = document.createElement('label');
        label.className = 'import-preview-item';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = true;
        checkbox.dataset.importIndex = String(index);
        const title = document.createElement('span');
        title.textContent = thread.title;
        const count = document.createElement('small');
        count.textContent = `${thread.messages.length} messages${thread.archived ? ' · archived' : ''}`;
        label.append(checkbox, title, count);
        list.appendChild(label);
      });
      $('importPreviewSummary').textContent = `${pendingImportedThreads.length} conversations passed validation. Choose which ones to add.`;
      openOverlay($('importPreviewModal'), $('importJsonBtn'));
    } catch (error) {
      toast(`Import preview failed: ${error.message}`, 'err');
    } finally {
      e.target.value = '';
    }
  };
  $('applyImportBtn').onclick = () => {
    const selected = [...$('importPreviewList').querySelectorAll('input:checked')]
      .map(checkbox => pendingImportedThreads[Number(checkbox.dataset.importIndex)])
      .filter(Boolean);
    if (!selected.length) return toast('Select at least one conversation to import.', 'warn');
    const mode = document.querySelector('input[name="importMode"]:checked')?.value || 'merge';
    if (mode === 'replace' && !window.confirm(`Replace all ${threads.length} current chats with ${selected.length} selected imported chats? This cannot be undone.`)) return;
    const current = mode === 'replace' ? [] : threads;
    const existingIds = new Set(current.map(thread => thread.id));
    const imported = selected.map(thread => {
      const copy = { ...thread, messages: thread.messages.map(message => ({ ...message })) };
      if (existingIds.has(copy.id)) copy.id = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      existingIds.add(copy.id);
      return copy;
    });
    threads = [...imported, ...current];
    activeThreadId = imported[0]?.id || threads[0]?.id || null;
    followChatScroll = true;
    saveThreads();
    renderThreads();
    renderMessages(true);
    $('threadInstructionInput').value = getActiveThread()?.customInstruction || '';
    closeOverlay($('importPreviewModal'));
    pendingImportedThreads = [];
    toast(`Imported ${imported.length} conversation${imported.length === 1 ? '' : 's'}.`, 'ok');
  };

  // TAB 2: Summarizer / Tasks
  $('runTaskBtn').onclick = async () => {
    const task = $('taskTypeSelect').value;
    const text = $('taskInput').value.trim();
    if (!text) return toast('Paste text first', 'warn');
    const audience = $('taskAudienceSelect').value;
    const language = $('taskLanguageSelect').value;
    const uncertain = $('taskUncertaintyToggle').checked;
    const template = promptLibrary.find(item => item.id === $('taskTemplateSelect').value);
    const selectedVersion = template?.versions.at(-1)?.prompt;
    const hash = await sha256(JSON.stringify({
      task, text, engine: settings.engine, samplingMode: settings.samplingMode,
      audience, language, uncertain, customPrompt: selectedVersion || ''
    }));
    if (taskCache[hash]) {
      $('taskOutput').innerHTML = renderMarkdown(taskCache[hash]);
      $('taskMeta').textContent = '0 ms (SHA-256 cache hit)';
      return;
    }
    const prompts = {
      summarize: `Summarize the following text into crisp key points for a ${audience}:\n\n${text}`,
      rewrite: `Rewrite the following text to be clearer and appropriate for a ${audience}:\n\n${text}`,
      translate: `Translate the following text into natural ${language}:\n\n${text}`,
      multilingual: `Translate into ${language}. Return the original and translation side by side, aligned paragraph by paragraph. Preserve names, numbers, dates, and meaning.\n\n${text}`,
      proofread: `Proofread the following text and fix all grammar and spelling errors:\n\n${text}`,
      detect: `Identify the language of this text and respond in one sentence:\n\n${text}`,
      transcript: `Turn this supplied transcript into structured notes with decisions, action items, owners, and follow-up questions. Mark missing owners as unspecified; do not infer them.\n\n${text}`,
      accessibility: `Review this content for accessibility. Identify heading structure, plain-language issues, readability barriers, and any missing alternative-text needs. Suggest precise improvements without inventing image descriptions.\n\n${text}`
    };
    let taskPrompt = prompts[task];
    if (selectedVersion) {
      taskPrompt = selectedVersion.includes('{{input}}')
        ? selectedVersion.replaceAll('{{input}}', text)
        : `${selectedVersion}\n\nInput:\n${text}`;
    }
    if (uncertain) taskPrompt += '\n\nSeparate assumptions and unknowns from facts explicitly present in the supplied text. Never label an assumption as verified.';
    const generation = beginGeneration('Quick task');
    if (!generation) return;
    $('taskOutput').textContent = 'Running…';
    const t0 = performance.now();
    try {
      const res = await runInference({
        prompt: taskPrompt,
        signal: generation.controller.signal,
        onChunk: (c) => $('taskOutput').innerHTML = renderMarkdown(c)
      });
      taskCache[hash] = res;
      saveTaskCache();
      $('taskMeta').textContent = `${Math.round(performance.now() - t0)} ms`;
    } catch (err) {
      $('taskOutput').textContent = `${err.name === 'AbortError' ? 'Stopped' : 'Error'}: ${err.message}`;
    } finally {
      endGeneration(generation);
    }
  };
  $('clearTaskCacheBtn').onclick = () => {
    taskCache = {};
    saveTaskCache();
    toast('Task cache cleared', 'ok');
  };

  function persistPromptLibrary() {
    persistJson(STORAGE_PROMPTS, promptLibrary);
  }
  function persistWorkflowLibrary() {
    persistJson(STORAGE_WORKFLOWS, workflowLibrary);
  }
  function persistTaskQueue() {
    persistJson(STORAGE_TASK_QUEUE, taskQueue);
  }
  function renderPromptSelectors() {
    const renderOptions = (select, placeholder) => {
      const selected = select.value;
      select.replaceChildren(new Option(placeholder, ''));
      promptLibrary.forEach(item => select.add(new Option(item.name, item.id)));
      if (promptLibrary.some(item => item.id === selected)) select.value = selected;
    };
    renderOptions($('taskTemplateSelect'), 'Prompt templates…');
    renderOptions($('promptLibrarySelect'), 'Choose a prompt…');
  }
  function renderPromptVersions(item, selectedVersion = '') {
    const select = $('promptVersionSelect');
    select.replaceChildren(new Option('Version history…', ''));
    item?.versions.forEach((version, index) => {
      select.add(new Option(`Version ${index + 1} · ${new Date(version.createdAt || 0).toLocaleDateString()}`, String(index)));
    });
    select.value = selectedVersion || (item?.versions.length ? String(item.versions.length - 1) : '');
    const version = item?.versions[Number(select.value)];
    $('promptVersionPreview').textContent = version?.prompt || '';
  }
  $('saveTaskTemplateBtn').onclick = () => {
    const name = window.prompt('Name this reusable prompt template')?.trim();
    if (!name) return;
    const prompt = window.prompt('Prompt instructions. Use {{input}} where task text should be inserted.', 'Process the following input carefully: {{input}}')?.trim();
    if (!prompt) return;
    const item = {
      id: `prompt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: name.slice(0, 80),
      versions: [{ prompt: prompt.slice(0, 10000), createdAt: Date.now() }]
    };
    promptLibrary.push(item);
    persistPromptLibrary();
    renderPromptSelectors();
    $('taskTemplateSelect').value = item.id;
  };
  $('promptLibrarySelect').onchange = () => {
    const item = promptLibrary.find(prompt => prompt.id === $('promptLibrarySelect').value);
    $('promptLibraryName').value = item?.name || '';
    $('promptLibraryText').value = item?.versions.at(-1)?.prompt || '';
    renderPromptVersions(item);
  };
  $('savePromptVersionBtn').onclick = () => {
    const name = $('promptLibraryName').value.trim();
    const prompt = $('promptLibraryText').value.trim();
    if (!name || !prompt) return toast('Enter a prompt name and instruction before saving.', 'warn');
    let item = promptLibrary.find(candidate => candidate.id === $('promptLibrarySelect').value)
      || promptLibrary.find(candidate => candidate.name.toLowerCase() === name.toLowerCase());
    if (!item) {
      item = { id: `prompt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, name: name.slice(0, 80), versions: [] };
      promptLibrary.push(item);
    }
    item.name = name.slice(0, 80);
    item.versions.push({ prompt: prompt.slice(0, 10000), createdAt: Date.now() });
    item.versions = item.versions.slice(-50);
    persistPromptLibrary();
    renderPromptSelectors();
    $('promptLibrarySelect').value = item.id;
    $('taskTemplateSelect').value = item.id;
    renderPromptVersions(item);
    toast('Prompt version saved locally.', 'ok');
  };
  $('promptVersionSelect').onchange = () => {
    const item = promptLibrary.find(prompt => prompt.id === $('promptLibrarySelect').value);
    $('promptVersionPreview').textContent = item?.versions[Number($('promptVersionSelect').value)]?.prompt || '';
  };
  $('deletePromptBtn').onclick = () => {
    const id = $('promptLibrarySelect').value;
    if (!id) return toast('Choose a prompt to delete.', 'warn');
    const item = promptLibrary.find(prompt => prompt.id === id);
    if (!window.confirm(`Delete “${item?.name}” and its local version history?`)) return;
    promptLibrary = promptLibrary.filter(prompt => prompt.id !== id);
    persistPromptLibrary();
    $('promptLibraryName').value = '';
    $('promptLibraryText').value = '';
    renderPromptSelectors();
    renderPromptVersions(null);
  };
  $('testSavedPromptBtn').onclick = async () => {
    const prompt = $('promptLibraryText').value.trim();
    const input = $('promptTestInput').value.trim();
    if (!prompt || !input) return toast('Choose a saved prompt and add example input first.', 'warn');
    const generation = beginGeneration('Prompt test');
    if (!generation) return;
    const testPrompt = prompt.includes('{{input}}') ? prompt.replaceAll('{{input}}', input) : `${prompt}\n\nInput:\n${input}`;
    $('promptTestOutput').textContent = 'Running prompt test…';
    try {
      const result = await runInference({ prompt: testPrompt, signal: generation.controller.signal });
      $('promptTestOutput').textContent = result;
    } catch (error) {
      $('promptTestOutput').textContent = `${error.name === 'AbortError' ? 'Stopped' : 'Test failed'}: ${error.message}`;
    } finally {
      endGeneration(generation);
    }
  };

  function workflowStepsFromUI() {
    return [$('workflowStep1').value, $('workflowStep2').value, $('workflowStep3').value];
  }
  function renderWorkflowMap() {
    const labels = { classify: 'Classify', summarize: 'Summarize', rewrite: 'Rewrite', proofread: 'Proofread', format: 'Format' };
    const steps = workflowStepsFromUI();
    const activeSteps = steps.map((step, index) => ({ step, index })).filter(item => item.step !== 'none');
    const map = $('workflowMap');
    map.replaceChildren();
    activeSteps.forEach(({ step, index }, mapIndex) => {
      if (mapIndex) {
        const arrow = document.createElement('span');
        arrow.className = 'workflow-map-arrow';
        arrow.textContent = '→';
        map.appendChild(arrow);
      }
      const node = document.createElement('div');
      node.className = 'workflow-map-step';
      node.draggable = true;
      node.setAttribute('role', 'group');
      node.setAttribute('aria-label', `Workflow step ${mapIndex + 1}: ${labels[step]}`);
      node.title = `Input: ${mapIndex ? 'previous step output' : 'workflow input'}; drag or use arrow buttons to reorder`;
      const label = document.createElement('strong');
      label.textContent = `${mapIndex + 1}. ${labels[step]}`;
      const moveUp = document.createElement('button');
      moveUp.type = 'button';
      moveUp.textContent = '←';
      moveUp.title = 'Move step earlier';
      moveUp.setAttribute('aria-label', `Move ${labels[step]} earlier`);
      moveUp.disabled = mapIndex === 0;
      moveUp.onclick = () => swapWorkflowSteps(mapIndex, mapIndex - 1);
      const moveDown = document.createElement('button');
      moveDown.type = 'button';
      moveDown.textContent = '→';
      moveDown.title = 'Move step later';
      moveDown.setAttribute('aria-label', `Move ${labels[step]} later`);
      moveDown.disabled = mapIndex === activeSteps.length - 1;
      moveDown.onclick = () => swapWorkflowSteps(mapIndex, mapIndex + 1);
      node.ondragstart = event => event.dataTransfer.setData('text/plain', String(mapIndex));
      node.ondragover = event => event.preventDefault();
      node.ondrop = event => {
        event.preventDefault();
        const from = Number(event.dataTransfer.getData('text/plain'));
        swapWorkflowSteps(from, mapIndex);
      };
      node.append(label, moveUp, moveDown);
      map.appendChild(node);
    });
    if (activeSteps.length === 3 && $('workflowBranchSelect').value !== 'always') {
      const branch = document.createElement('small');
      branch.textContent = `Step 3 branches on step 1: ${$('workflowBranchSelect').value}`;
      map.appendChild(branch);
    }
  }
  function swapWorkflowSteps(from, to) {
    const steps = workflowStepsFromUI();
    const activeIndices = steps.flatMap((step, index) => step === 'none' ? [] : [index]);
    if (from < 0 || to < 0 || from >= activeIndices.length || to >= activeIndices.length) return;
    const [left, right] = [activeIndices[from], activeIndices[to]];
    [steps[left], steps[right]] = [steps[right], steps[left]];
    [$('workflowStep1'), $('workflowStep2'), $('workflowStep3')].forEach((select, index) => select.value = steps[index]);
    renderWorkflowMap();
  }
  function renderWorkflowSelector(selectedId = '') {
    const select = $('savedWorkflowSelect');
    select.replaceChildren(new Option('Saved recipes…', ''));
    workflowLibrary.forEach(item => select.add(new Option(item.name, item.id)));
    select.value = selectedId;
  }
  $('saveWorkflowBtn').onclick = () => {
    const name = $('workflowNameInput').value.trim();
    if (!name) return toast('Name the workflow recipe first.', 'warn');
    const steps = workflowStepsFromUI();
    if (!steps.some(step => step !== 'none')) return toast('Choose at least one workflow step.', 'warn');
    const branch = $('workflowBranchSelect').value;
    let item = workflowLibrary.find(workflow => workflow.id === $('savedWorkflowSelect').value)
      || workflowLibrary.find(workflow => workflow.name.toLowerCase() === name.toLowerCase());
    if (!item) {
      item = { id: `workflow_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, name: name.slice(0, 80), steps, branch };
      workflowLibrary.push(item);
    } else Object.assign(item, { name: name.slice(0, 80), steps, branch });
    persistWorkflowLibrary();
    renderWorkflowSelector(item.id);
    toast('Workflow recipe saved on this device.', 'ok');
    renderWorkflowMap();
  };
  $('savedWorkflowSelect').onchange = () => {
    const item = workflowLibrary.find(workflow => workflow.id === $('savedWorkflowSelect').value);
    if (!item) return;
    $('workflowNameInput').value = item.name;
    [$('workflowStep1'), $('workflowStep2'), $('workflowStep3')].forEach((select, index) => select.value = item.steps[index]);
    $('workflowBranchSelect').value = item.branch;
    renderWorkflowMap();
  };
  [$('workflowStep1'), $('workflowStep2'), $('workflowStep3'), $('workflowBranchSelect')].forEach(select =>
    select.addEventListener('change', renderWorkflowMap)
  );
  $('runWorkflowBtn').onclick = async () => {
    const input = $('workflowInput').value.trim();
    const steps = workflowStepsFromUI();
    if (!input) return toast('Add text to process with this workflow.', 'warn');
    const selectedSteps = steps.filter(step => step !== 'none');
    if (!selectedSteps.length) return toast('Choose at least one workflow step.', 'warn');
    const generation = beginGeneration('Workflow');
    if (!generation) return;
    const labels = { classify: 'Classify', summarize: 'Summarize', rewrite: 'Rewrite', proofread: 'Proofread', format: 'Format as concise bullets' };
    let result = input;
    const trace = [];
    $('workflowOutput').textContent = 'Workflow running…';
    try {
      for (const [index, step] of selectedSteps.entries()) {
        if (index === 2 && $('workflowBranchSelect').value !== 'always') {
          const rule = $('workflowBranchSelect').value;
          const first = trace[0]?.output.toLowerCase() || '';
          const matches = rule === 'positive' ? /\bpositive|yes|approve|good\b/.test(first)
            : rule === 'negative' ? /\bnegative|no|reject|bad\b/.test(first)
              : /\buncertain|unknown|maybe|unclear\b/.test(first);
          if (!matches) {
            trace.push({ step, output: `Skipped: step 1 did not match "${rule}".` });
            continue;
          }
        }
        const stepInput = result;
        result = await runInference({
          prompt: `${labels[step]} the following supplied text. Preserve facts and do not invent details:\n\n${result}`,
          signal: generation.controller.signal
        });
        trace.push({ step, input: stepInput, output: result });
        const output = $('workflowOutput');
        output.replaceChildren();
        trace.forEach((item, traceIndex) => {
          const details = document.createElement('details');
          const summary = document.createElement('summary');
          summary.textContent = `Step ${traceIndex + 1} · ${labels[item.step] || item.step}`;
          const inputPreview = document.createElement('pre');
          inputPreview.textContent = `Input:\n${item.input}`;
          const outputPreview = document.createElement('pre');
          outputPreview.textContent = `Output:\n${item.output}`;
          details.append(summary, inputPreview, outputPreview);
          output.appendChild(details);
        });
      }
    } catch (error) {
      $('workflowOutput').textContent = `${error.name === 'AbortError' ? 'Stopped' : 'Workflow failed'}: ${error.message}\n\n${trace.map(item => item.output).join('\n\n')}`;
    } finally {
      endGeneration(generation);
    }
  };

  function renderTaskQueue() {
    const list = $('taskQueueList');
    list.replaceChildren();
    const counts = taskQueue.reduce((result, item) => {
      result[item.status] = (result[item.status] || 0) + 1;
      return result;
    }, {});
    $('queueStatus').textContent = taskQueue.length
      ? `${taskQueue.length} saved · ${counts.pending || 0} pending · ${counts.done || 0} done · ${counts.failed || 0} failed`
      : 'Queue is empty';
    taskQueue.slice(-8).reverse().forEach(item => {
      const row = document.createElement('div');
      row.textContent = `${item.status.toUpperCase()} · ${item.task} · ${item.input.slice(0, 80)}`;
      list.appendChild(row);
    });
    syncTaskQueueControls();
  }
  function syncTaskQueueControls() {
    const busy = Boolean(activeInference);
    $('queueTaskBtn').disabled = taskQueue.length >= 100;
    $('processQueueBtn').disabled = busy || !taskQueue.some(item => item.status === 'pending');
    $('retryQueueBtn').disabled = busy || !taskQueue.some(item => item.status === 'failed');
    $('cancelQueueBtn').disabled = !activeQueueJob;
  }
  $('queueTaskBtn').onclick = () => {
    const input = $('taskInput').value.trim();
    if (!input) return toast('Add task input before queuing it.', 'warn');
    if (taskQueue.length >= 100) return toast('The local queue is limited to 100 items.', 'warn');
    taskQueue.push({
      id: `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      task: $('taskTypeSelect').value,
      input: input.slice(0, 100000),
      status: 'pending',
      createdAt: Date.now()
    });
    persistTaskQueue();
    renderTaskQueue();
  };
  $('cancelQueueBtn').onclick = () => {
    queuePauseRequested = true;
    activeQueueJob?.controller.abort();
    $('queueStatus').textContent = 'Pausing after the current request…';
  };
  async function processTaskQueue(retryFailed = false) {
    queuePauseRequested = false;
    if (retryFailed) taskQueue.filter(item => item.status === 'failed').forEach(item => item.status = 'pending');
    const queuedIds = taskQueue.map(item => item.id);
    for (const id of queuedIds) {
      if (queuePauseRequested) break;
      const item = taskQueue.find(candidate => candidate.id === id);
      if (!item) continue;
      if (item.status === 'running') item.status = 'pending';
      if (item.status !== 'pending') continue;
      const generation = beginGeneration(`Queued ${item.task}`);
      if (!generation) break;
      activeQueueJob = generation;
      item.status = 'running';
      persistTaskQueue();
      renderTaskQueue();
      try {
        const prompt = `${item.task} the following input. Preserve supplied facts and do not invent details:\n\n${item.input}`;
        item.result = await runInference({ prompt, signal: generation.controller.signal });
        item.status = 'done';
      } catch (error) {
        item.status = error.name === 'AbortError' ? 'pending' : 'failed';
        item.error = error.message;
        if (error.name !== 'AbortError') toast(`Queued task failed: ${error.message}`, 'err');
      } finally {
        activeQueueJob = null;
        persistTaskQueue();
        renderTaskQueue();
        endGeneration(generation);
      }
      if (item.status === 'pending') break;
    }
    queuePauseRequested = false;
    renderTaskQueue();
  }
  $('processQueueBtn').onclick = () => processTaskQueue(false);
  $('retryQueueBtn').onclick = () => processTaskQueue(true);

  // TAB 3: Email Writer
  let emailResultText = '';
  const emailTasks = {
    draft: 'Write a complete new email from the intent and notes.',
    rewrite: 'Rewrite the supplied email while preserving its facts and core meaning.',
    reply: 'Write a thoughtful reply that directly addresses the supplied message.',
    format: 'Format the supplied email for readability and professional presentation without rewriting it.',
    grammar: 'Correct spelling, grammar, punctuation, and obvious typos in the supplied email.',
    polish: 'Correct grammar and improve clarity and flow while preserving the original voice.',
    shorten: 'Make the email more concise without losing important information.',
    followup: 'Write a courteous follow-up using the prior context and desired outcome.',
    apology: 'Write a sincere, accountable apology that avoids excuses and unsupported promises.',
    subjects: 'Suggest five distinct, useful subject lines for the email described.'
  };
  const emailActionLabels = {
    draft: 'Write email',
    rewrite: 'Rewrite email',
    reply: 'Write reply',
    format: 'Format email',
    grammar: 'Fix grammar & spelling',
    polish: 'Polish email',
    shorten: 'Shorten email',
    followup: 'Write follow-up',
    apology: 'Write apology',
    subjects: 'Suggest subject lines'
  };
  function updateEmailActionLabel() {
    const mode = $('emailModeSelect').value;
    const conservativeEdit = mode === 'format' || mode === 'grammar';
    $('emailGenerateLabel').textContent = emailActionLabels[mode] || emailActionLabels.draft;
    $('emailToneField').hidden = conservativeEdit;
    $('emailLengthField').hidden = conservativeEdit;
    $('emailGoalField').hidden = conservativeEdit;
  }
  $('emailModeSelect').onchange = updateEmailActionLabel;
  $('writingProfileInput').value = writingProfile;
  $('saveWritingProfileBtn').onclick = () => {
    const value = $('writingProfileInput').value.trim();
    if (value.length > 10000) return toast('Writing profile is limited to 10,000 characters.', 'warn');
    writingProfile = value;
    persistJson(STORAGE_WRITING_PROFILE, writingProfile);
    $('writingProfileStatus').textContent = value ? 'Saved locally; edit or delete it any time.' : 'Profile cleared.';
  };
  $('clearWritingProfileBtn').onclick = () => {
    if (!window.confirm('Delete your private writing profile from this browser?')) return;
    writingProfile = '';
    $('writingProfileInput').value = '';
    persistJson(STORAGE_WRITING_PROFILE, '');
    $('writingProfileStatus').textContent = 'Profile deleted.';
  };
  $('emailGenerateBtn').onclick = async () => {
    const mode = $('emailModeSelect').value;
    const goal = $('emailGoalInput').value.trim();
    const source = $('emailSourceInput').value.trim();
    const sourceRequired = ['rewrite', 'reply', 'format', 'grammar', 'polish', 'shorten'].includes(mode);
    if (sourceRequired && !source) {
      return toast('Paste an existing email for this edit or reply task.', 'warn');
    }
    if (!goal && !source) return toast('Add a goal, key details, or an email draft first.', 'warn');

    const conservativeEdit = mode === 'format' || mode === 'grammar';
    const fields = [
      ['Recipient / relationship', $('emailRecipientInput').value.trim()],
      ['Preferred subject', $('emailSubjectInput').value.trim()],
      ['Goal and key details', conservativeEdit ? '' : goal],
      ['Existing email or context', source],
      ...(!conservativeEdit ? [
        ['Tone', $('emailToneSelect').value],
        ['Length', $('emailLengthSelect').value]
      ] : []),
      ['Sign-off', $('emailSignoffInput').value.trim()]
    ].filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`).join('\n');
    const prompt = [
      `Task: ${emailTasks[mode]}`,
      fields,
      'Write only the requested email or subject-line options, with no preamble or critique.',
      'Preserve supplied facts, names, dates, and intent. Do not invent details, commitments, or claims.',
      ...(conservativeEdit ? [
        mode === 'format'
          ? 'Keep the original wording and meaning. Improve only layout, spacing, paragraph breaks, and email structure. Do not add a subject, greeting, or sign-off unless supplied.'
          : 'Make corrections only. Preserve the original wording, tone, structure, and line breaks except where a correction requires a change.'
      ] : [
        'If a necessary detail is missing, use a short [PLACEHOLDER] instead of guessing.',
        'Use a natural greeting and a clear, appropriate closing. Keep formatting easy to paste into an email.'
      ]),
      writingProfile && !conservativeEdit ? `User-approved style profile (style only; do not copy facts from these examples):\n${writingProfile}` : ''
    ].filter(Boolean).join('\n\n');

    const output = $('emailOutput');
    const empty = $('emailOutputEmpty');
    const generateBtn = $('emailGenerateBtn');
    const generation = beginGeneration('Email writing');
    if (!generation) return;
    const startedAt = performance.now();
    emailResultText = '';
    empty.hidden = true;
    output.hidden = false;
    output.textContent = 'Writing your email…';
    $('emailCopyBtn').disabled = true;
    $('emailDiffBtn').disabled = true;
    $('emailFactsBtn').disabled = true;
    $('emailVisualDiffBtn').disabled = true;
    $('emailAnalysisOutput').textContent = '';
    $('emailMeta').textContent = '';
    $('emailStatus').textContent = 'Writing with the selected engine…';
    generateBtn.disabled = true;
    try {
      const result = await runInference({
        prompt,
        signal: generation.controller.signal,
        systemPrompt: conservativeEdit
          ? mode === 'format'
            ? 'You are a careful email formatter. Preserve the supplied words and meaning; change only layout and email structure.'
            : 'You are a careful proofreader. Correct only spelling, grammar, punctuation, and obvious typos; preserve wording, tone, facts, and structure.'
          : 'You are a skilled email writer and editor. Write clear, considerate, natural emails tailored to the recipient and purpose. Preserve the user’s meaning and facts; never fabricate specifics.',
        onChunk: (text) => {
          emailResultText = text;
          output.innerHTML = renderMarkdown(text);
        }
      });
      emailResultText = result.trim();
      output.innerHTML = renderMarkdown(emailResultText);
      $('emailCopyBtn').disabled = !emailResultText;
      $('emailDiffBtn').disabled = !emailResultText;
      $('emailFactsBtn').disabled = !emailResultText;
      $('emailVisualDiffBtn').disabled = !emailResultText;
      $('emailMeta').textContent = `${Math.round(performance.now() - startedAt)} ms · ~${estTokens(emailResultText)} tokens`;
      $('emailStatus').textContent = 'Draft ready to review';
    } catch (err) {
      if (err.name === 'AbortError') {
        $('emailStatus').textContent = 'Generation stopped';
        if (emailResultText) output.innerHTML = renderMarkdown(emailResultText);
        else output.textContent = 'Generation stopped before a draft was produced.';
      } else if (err.name === 'TimeoutError') {
        $('emailStatus').textContent = 'Generation timed out';
        output.textContent = err.message;
      } else {
        $('emailStatus').textContent = 'Could not generate email';
        output.textContent = `Email could not be generated: ${err.message}`;
        toast(`Email writing failed: ${err.message}`, 'err');
      }
      $('emailCopyBtn').disabled = !emailResultText;
      $('emailDiffBtn').disabled = !emailResultText;
      $('emailFactsBtn').disabled = !emailResultText;
      $('emailVisualDiffBtn').disabled = !emailResultText;
    } finally {
      endGeneration(generation);
      generateBtn.disabled = false;
    }
  };
  $('emailCopyBtn').onclick = () => {
    if (emailResultText) copyText(emailResultText, 'Email copied!');
  };
  $('emailDiffBtn').onclick = () => {
    const source = $('emailSourceInput').value.trim() || $('emailGoalInput').value.trim();
    if (!source || !emailResultText) return toast('Provide source notes or a draft, then generate an email.', 'warn');
    const result = window.LBAIDocumentTools.compareToneAndLength(source, emailResultText);
    $('emailAnalysisOutput').textContent =
      `Tone/length comparison (heuristic word lists; not a judgment): ${result.length.sourceWords} → ${result.length.rewrittenWords} words (${result.length.difference >= 0 ? '+' : ''}${result.length.difference}).\n` +
      `Formal ${result.tone.differencePerHundredWords.formal >= 0 ? '+' : ''}${result.tone.differencePerHundredWords.formal.toFixed(1)} · ` +
      `Casual ${result.tone.differencePerHundredWords.casual >= 0 ? '+' : ''}${result.tone.differencePerHundredWords.casual.toFixed(1)} · ` +
      `Assertive ${result.tone.differencePerHundredWords.assertive >= 0 ? '+' : ''}${result.tone.differencePerHundredWords.assertive.toFixed(1)} · ` +
      `Hedging ${result.tone.differencePerHundredWords.hedging >= 0 ? '+' : ''}${result.tone.differencePerHundredWords.hedging.toFixed(1)} per 100 words.`;
  };
  $('emailFactsBtn').onclick = () => {
    const source = $('emailSourceInput').value.trim() || $('emailGoalInput').value.trim();
    if (!source || !emailResultText) return toast('Provide source notes or a draft, then generate an email.', 'warn');
    const report = window.LBAIDocumentTools.checkFactPreservation(source, emailResultText);
    const lines = Object.entries(report.facts).map(([label, facts]) =>
      `${label}: ${facts.missing.length ? `missing ${facts.missing.join(', ')}` : 'all detected source values retained'}${facts.added.length ? `; new values ${facts.added.join(', ')}` : ''}`
    );
    $('emailAnalysisOutput').textContent = `Heuristic fact check; review names and details manually.\n${lines.join('\n')}`;
  };
  $('emailVisualDiffBtn').onclick = () => {
    const source = $('emailSourceInput').value.trim() || $('emailGoalInput').value.trim();
    if (!source || !emailResultText) return toast('Provide source notes or a draft, then generate an email.', 'warn');
    try {
      const output = $('emailVisualDiffOutput');
      output.replaceChildren();
      const legend = document.createElement('p');
      legend.textContent = 'Removed wording is marked in red; added wording is marked in green.';
      output.appendChild(legend);
      const line = document.createElement('p');
      for (const segment of documentTools.diffWords(source, emailResultText)) {
        const element = document.createElement(segment.type === 'removed' ? 'del' : segment.type === 'added' ? 'ins' : 'span');
        element.textContent = segment.text;
        line.appendChild(element);
      }
      output.appendChild(line);
    } catch (error) {
      toast(`Could not compare wording: ${error.message}`, 'warn');
    }
  };
  $('emailClearBtn').onclick = () => {
    $('emailRecipientInput').value = '';
    $('emailSubjectInput').value = '';
    $('emailGoalInput').value = '';
    $('emailSourceInput').value = '';
    $('emailSignoffInput').value = '';
    $('emailModeSelect').value = 'draft';
    updateEmailActionLabel();
    $('emailToneSelect').value = 'warm and natural';
    $('emailLengthSelect').value = 'standard';
    emailResultText = '';
    $('emailOutput').textContent = '';
    $('emailOutput').hidden = true;
    $('emailOutputEmpty').hidden = false;
    $('emailCopyBtn').disabled = true;
    $('emailDiffBtn').disabled = true;
    $('emailFactsBtn').disabled = true;
    $('emailVisualDiffBtn').disabled = true;
    $('emailAnalysisOutput').textContent = '';
    $('emailVisualDiffOutput').replaceChildren();
    $('emailMeta').textContent = '';
    $('emailStatus').textContent = 'No email generated yet';
  };

  // TAB 4: Batch CSV
  let csvRows = [];
  let csvHeaders = [];
  function setCsvProgress(done, total, status) {
    $('csvStatusText').textContent = status;
    const pct = total ? Math.round((done / total) * 100) : 0;
    $('csvPctText').textContent = `${pct}%`;
    $('csvProgressFill').style.width = `${pct}%`;
    $('csvProgressTrack').setAttribute('aria-valuenow', String(pct));
  }
  function syncCsvButtons() {
    const pending = Boolean(savedCsvJob?.rows.some(row => !row.ai_result));
    const failed = Boolean(savedCsvJob?.rows.some(row => row.ai_result?.startsWith('Error:')));
    $('csvResumeBtn').hidden = !pending;
    $('csvRetryBtn').hidden = !failed;
    $('csvDownloadBtn').disabled = !csvRows.some(row => row.ai_result);
  }
  function saveCurrentCsvJob() {
    if (!$('csvPersistToggle').checked || !savedCsvJob) return;
    savedCsvJob.rows = csvRows;
    savedCsvJob.headers = csvHeaders;
    savedCsvJob.completed = csvRows.every(row => Boolean(row.ai_result) && !row.ai_result.startsWith('Error:'));
    persistJson(STORAGE_CSV_JOB, savedCsvJob);
  }
  async function processCsvRows(indices) {
    const generation = beginGeneration('CSV batch');
    if (!generation) return;
    const total = csvRows.length;
    try {
      for (const index of indices) {
        if (generation.controller.signal.aborted) break;
        const row = csvRows[index];
        setCsvProgress(csvRows.filter(item => item.ai_result && !item.ai_result.startsWith('Error:')).length, total, `Processing row ${index + 1} / ${total}…`);
        const rowPayload = Object.fromEntries(csvHeaders.filter(header => header !== 'ai_result').map(header => [header, row[header] || '']));
        try {
          const output = await runInference({
            prompt: `${savedCsvJob.instruction}\nRow: ${JSON.stringify(rowPayload)}${savedCsvJob.jsonOutput ? '\nRespond with compact JSON only.' : ''}`,
            signal: generation.controller.signal,
            systemPrompt: 'Return only the requested classification or result.'
          });
          row.ai_result = output.replace(/\n/g, ' ').trim();
        } catch (error) {
          if (error.name === 'AbortError' || error.name === 'TimeoutError') {
            setCsvProgress(csvRows.filter(item => item.ai_result && !item.ai_result.startsWith('Error:')).length, total, error.name === 'AbortError' ? 'Stopped; progress saved' : 'Timed out; progress saved');
            break;
          }
          row.ai_result = `Error: ${error.message}`;
        }
        savedCsvJob.rows = csvRows;
        saveCurrentCsvJob();
        renderCsvTable();
        syncCsvButtons();
      }
      if (!generation.controller.signal.aborted) {
        const completed = csvRows.filter(row => row.ai_result && !row.ai_result.startsWith('Error:')).length;
        const failures = csvRows.filter(row => row.ai_result?.startsWith('Error:')).length;
        setCsvProgress(completed, total, failures ? `Completed with ${failures} failed row${failures === 1 ? '' : 's'}` : 'Completed');
      }
    } finally {
      saveCurrentCsvJob();
      syncCsvButtons();
      endGeneration(generation);
    }
  }
  function renderCsvTable() {
    if (!csvHeaders.length) { $('csvTableWrap').innerHTML = ''; return; }
    $('csvTableWrap').innerHTML = `<table>
      <thead><tr>${csvHeaders.map(h => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>
      <tbody>${csvRows.map(r => `<tr>${csvHeaders.map(h => `<td>${escapeHtml(r[h] || '')}</td>`).join('')}</tr>`).join('')}</tbody>
    </table>`;
  }
  $('csvLoadSampleBtn').onclick = () => {
    $('csvRawInput').value = `text,category\n"I love how fast local AI runs!",feedback\n"The app crashed on startup.",bug\n"Can you add dark mode?",feature`;
    const p = parseCsv($('csvRawInput').value);
    csvHeaders = p.headers; csvRows = p.rows;
    savedCsvJob = { headers: csvHeaders, rows: csvRows, instruction: $('csvInstructionInput').value.trim(), jsonOutput: $('csvJsonCheck').checked, completed: false };
    renderCsvTable();
    syncCsvButtons();
  };
  $('csvUploadBtn').onclick = () => $('csvFileInput').click();
  $('csvFileInput').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      $('csvRawInput').value = await f.text();
      const p = parseCsv($('csvRawInput').value);
      csvHeaders = p.headers; csvRows = p.rows;
      savedCsvJob = { headers: csvHeaders, rows: csvRows, instruction: $('csvInstructionInput').value.trim(), jsonOutput: $('csvJsonCheck').checked, completed: false };
      renderCsvTable();
      syncCsvButtons();
    } catch (error) {
      toast(`CSV could not be loaded: ${error.message}`, 'err');
    } finally {
      e.target.value = '';
    }
  };
  $('csvRunBtn').onclick = async () => {
    let p;
    try {
      p = parseCsv($('csvRawInput').value);
    } catch (error) {
      return toast(`CSV is malformed: ${error.message}`, 'err');
    }
    if (!p.rows.length) return toast('Load or paste CSV rows first', 'warn');
    csvHeaders = [...p.headers.filter(header => header !== 'ai_result'), 'ai_result'];
    csvRows = p.rows.map(row => ({ ...row, ai_result: '' }));
    savedCsvJob = {
      headers: csvHeaders,
      rows: csvRows,
      instruction: $('csvInstructionInput').value.trim(),
      jsonOutput: $('csvJsonCheck').checked,
      completed: false
    };
    saveCurrentCsvJob();
    renderCsvTable();
    await processCsvRows(csvRows.map((_, index) => index));
  };
  $('csvResumeBtn').onclick = async () => {
    if (!savedCsvJob) return;
    csvHeaders = savedCsvJob.headers;
    csvRows = savedCsvJob.rows;
    await processCsvRows(csvRows.flatMap((row, index) => !row.ai_result ? [index] : []));
  };
  $('csvRetryBtn').onclick = async () => {
    if (!savedCsvJob) return;
    csvHeaders = savedCsvJob.headers;
    csvRows = savedCsvJob.rows;
    const failedRows = csvRows.flatMap((row, index) => row.ai_result?.startsWith('Error:') ? [index] : []);
    failedRows.forEach(index => csvRows[index].ai_result = '');
    await processCsvRows(failedRows);
  };
  $('csvDownloadBtn').onclick = () => {
    const csvCell = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const out = [csvHeaders.map(csvCell).join(','), ...csvRows.map(row => csvHeaders.map(header => csvCell(row[header])).join(','))].join('\r\n');
    downloadBlob(new Blob([out], { type: 'text/csv;charset=utf-8' }), 'enriched.csv');
  };

  // TAB 5: Prompt Arena
  $('arenaRunBtn').onclick = async () => {
    const prompt = $('arenaPromptInput').value.trim();
    if (!prompt) return toast('Enter a prompt to compare', 'warn');
    const generation = beginGeneration('Prompt comparison');
    if (!generation) return;
    $('arenaOutA').textContent = 'Running…';
    $('arenaOutB').textContent = 'Running…';
    const runSide = async (sysEl, modeEl, outEl, metaEl) => {
      const t0 = performance.now();
      try {
        const res = await runInference({
          prompt,
          systemPrompt: sysEl.value,
          samplingMode: modeEl.value,
          signal: generation.controller.signal,
          onChunk: (c) => outEl.innerHTML = renderMarkdown(c)
        });
        if (outEl.id === 'arenaOutA') arenaResultA = res;
        if (outEl.id === 'arenaOutB') arenaResultB = res;
        metaEl.textContent = `${Math.round(performance.now() - t0)} ms · ~${estTokens(res)} tokens`;
      } catch (err) {
        outEl.textContent = `${err.name === 'AbortError' ? 'Stopped' : 'Error'}: ${err.message}`;
      }
    };
    try {
      await runSide($('arenaSysA'), $('arenaModeA'), $('arenaOutA'), $('arenaMetaA'));
      if (!generation.controller.signal.aborted) {
        await runSide($('arenaSysB'), $('arenaModeB'), $('arenaOutB'), $('arenaMetaB'));
      }
    } finally {
      endGeneration(generation);
    }
  };

  let arenaResultA = '';
  let arenaResultB = '';
  function activeModelLabel() {
    const model = settings.engine === 'lmstudio' ? settings.lmModel : settings.engine === 'webllm'
      ? $('webllmModelSelect').value : settings.engine === 'transformers'
        ? $('transformersModelSelect').value : settings.engine;
    return `${settings.engine}${model && model !== settings.engine ? ` · ${model}` : ''}`;
  }
  $('arenaRunBtn').addEventListener('click', () => {
    arenaResultA = '';
    arenaResultB = '';
  }, { capture: true });
  $('arenaEvaluateBtn').onclick = async () => {
    if (!arenaResultA || !arenaResultB) return toast('Run both prompt variants before evaluating them.', 'warn');
    const rubric = $('arenaRubricInput').value.trim();
    if (!rubric) return toast('Enter evaluation criteria first.', 'warn');
    const generation = beginGeneration('Response evaluation');
    if (!generation) return;
    $('arenaEvaluationOutput').textContent = 'Evaluating both responses against your rubric…';
    try {
      const result = await runInference({
        prompt: `Compare these two responses against the user rubric. Score each criterion from 1–5, cite specific evidence from the responses, and state uncertainty. Do not treat your judgment as objective ground truth.\n\nRubric: ${rubric}\n\nResponse A:\n${arenaResultA}\n\nResponse B:\n${arenaResultB}`,
        signal: generation.controller.signal,
        systemPrompt: 'You are a careful response evaluator. Apply only the supplied rubric and distinguish evidence from opinion.'
      });
      $('arenaEvaluationOutput').textContent = result;
    } catch (error) {
      $('arenaEvaluationOutput').textContent = `Evaluation failed: ${error.message}`;
    } finally {
      endGeneration(generation);
    }
  };

  function updateEngineRecommendation() {
    const device = `${hwInfo.webgpu ? 'WebGPU available' : 'no WebGPU'}; ${hwInfo.ram} RAM; ${hwInfo.adapter}`;
    const recommended = typeof LanguageModel !== 'undefined' ? 'Chrome Gemini Nano' : hwInfo.webgpu ? 'WebLLM or Transformers.js' : 'LM Studio or a small WASM-capable model';
    $('engineRecommendation').textContent = `Device: ${device}. Suggested starting point: ${recommended}. This is a compatibility hint, not a speed guarantee; model size and available memory still matter.`;
    $('benchmarkEngines').textContent = `Ready to benchmark the active engine: ${activeModelLabel()}.`;
    renderModelCard();
  }
  function renderModelCard() {
    const model = activeModelLabel();
    const card = modelCards.find(item => item.model === model);
    $('modelCardNotesInput').value = card?.notes || '';
    $('modelCardStatus').textContent = card ? `Local notes for ${model} · updated ${new Date(card.updatedAt || 0).toLocaleDateString()}` : `No notes saved for ${model}.`;
  }
  $('saveModelCardBtn').onclick = () => {
    const model = activeModelLabel();
    const notes = $('modelCardNotesInput').value.trim();
    if (notes.length > 5000) return toast('Model notes are limited to 5,000 characters.', 'warn');
    const card = { model, notes, updatedAt: Date.now() };
    modelCards = modelCards.filter(item => item.model !== model);
    modelCards.push(card);
    persistJson(STORAGE_MODEL_CARDS, modelCards);
    renderModelCard();
  };
  async function benchmarkActiveEngine() {
    const generation = beginGeneration('Model benchmark');
    if (!generation) return;
    const prompts = [
      'Reply with exactly: READY',
      'In one sentence, explain what a local model is.',
      'List three short steps for organizing notes.'
    ];
    const samples = [];
    $('benchmarkOutput').textContent = `Benchmarking ${activeModelLabel()}…`;
    try {
      for (const prompt of prompts) {
        const startedAt = performance.now();
        const output = await runInference({ prompt, signal: generation.controller.signal });
        samples.push({ milliseconds: performance.now() - startedAt, tokens: estTokens(output) });
      }
      const meanMs = Math.round(samples.reduce((sum, item) => sum + item.milliseconds, 0) / samples.length);
      const totalTokens = samples.reduce((sum, item) => sum + item.tokens, 0);
      $('benchmarkOutput').textContent = `${activeModelLabel()} · ${samples.length} short prompts · mean ${meanMs} ms · ~${totalTokens} estimated output tokens. Results vary with warm-up, device load, and model settings.`;
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        modelFootprint.push({ at: Date.now(), bytes: estimate.usage || 0 });
        modelFootprint = modelFootprint.slice(-90);
        persistJson(STORAGE_FOOTPRINT, modelFootprint);
      }
    } catch (error) {
      $('benchmarkOutput').textContent = `${error.name === 'AbortError' ? 'Benchmark stopped' : 'Benchmark failed'}: ${error.message}`;
    } finally {
      endGeneration(generation);
    }
  }
  $('runBenchmarkBtn').onclick = benchmarkActiveEngine;

  $('proposeToolActionsBtn').onclick = async () => {
    const request = $('toolRequestInput').value.trim();
    if (!request) return toast('Describe a text preparation task first.', 'warn');
    const generation = beginGeneration('Action proposal');
    if (!generation) return;
    const list = $('toolProposalList');
    list.replaceChildren();
    try {
      const proposal = await runInference({
        prompt: `Prepare text for this user-requested action: ${request}\n\nReturn only the proposed text. Do not claim to have executed any action. Preserve user-supplied facts and mark missing details with [PLACEHOLDER].`,
        signal: generation.controller.signal,
        systemPrompt: 'Prepare a draft only. You do not have permission to access files, the network, or external tools.'
      });
      const preview = document.createElement('pre');
      preview.textContent = proposal;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = 'Approve & copy text';
      copy.onclick = () => copyText(proposal, 'Approved proposal copied.');
      const download = document.createElement('button');
      download.type = 'button';
      download.textContent = 'Approve & download .txt';
      download.onclick = () => downloadBlob(new Blob([proposal], { type: 'text/plain;charset=utf-8' }), 'approved-proposal.txt');
      list.append(preview, copy, download);
    } catch (error) {
      list.textContent = `Proposal failed: ${error.message}`;
    } finally {
      endGeneration(generation);
    }
  };

  $('exportProjectBundleBtn').onclick = () => {
    const safeSettings = { ...settings, lmApiKey: '', persistApiKey: false };
    const bundle = {
      format: 'local-browser-ai-studio-project',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      settings: safeSettings,
      chats: threads,
      prompts: promptLibrary,
      workflows: workflowLibrary,
      modelCards,
      writingProfile
    };
    downloadBlob(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }), 'local-browser-ai-studio-project.json');
    $('bundleStatus').textContent = 'Exported chats, prompts, recipes, and non-secret settings. Credentials were excluded.';
  };
  $('importProjectBundleBtn').onclick = () => $('projectBundleInput').click();
  $('projectBundleInput').onchange = async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('Project bundles are limited to 20 MB.');
      const bundle = JSON.parse(await file.text());
      if (!isRecord(bundle) || bundle.format !== 'local-browser-ai-studio-project' || bundle.schemaVersion !== 1) {
        throw new Error('This is not a supported Local Browser AI Studio project bundle.');
      }
      const importedModelCards = bundle.modelCards || [];
      const importedWritingProfile = bundle.writingProfile || '';
      if (!isValidThreads(bundle.chats) || !isValidPromptLibrary(bundle.prompts) ||
          !isValidWorkflowLibrary(bundle.workflows) || !isValidModelCards(importedModelCards) ||
          typeof importedWritingProfile !== 'string' || importedWritingProfile.length > 10000) {
        throw new Error('The bundle contains invalid chats, prompts, or workflows.');
      }
      const importedThreads = bundle.chats.length ? normalizeImportedThreads(bundle.chats) : [];
      if (!window.confirm(`Import ${importedThreads.length} chats, ${bundle.prompts.length} prompts, and ${bundle.workflows.length} workflows? Existing data will be merged. Credentials are never imported.`)) return;
      const knownIds = new Set(threads.map(thread => thread.id));
      for (const thread of importedThreads) {
        if (knownIds.has(thread.id)) thread.id = `chat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        knownIds.add(thread.id);
      }
      threads = [...importedThreads, ...threads];
      promptLibrary = [...promptLibrary, ...bundle.prompts.filter(prompt => !promptLibrary.some(item => item.name === prompt.name))];
      workflowLibrary = [...workflowLibrary, ...bundle.workflows.filter(workflow => !workflowLibrary.some(item => item.name === workflow.name))];
      modelCards = [...modelCards, ...importedModelCards.filter(card => !modelCards.some(item => item.model === card.model))];
      writingProfile = importedWritingProfile;
      persistJson(STORAGE_MODEL_CARDS, modelCards);
      persistJson(STORAGE_WRITING_PROFILE, writingProfile);
      $('writingProfileInput').value = writingProfile;
      activeThreadId = importedThreads[0]?.id || activeThreadId;
      saveThreads();
      persistPromptLibrary();
      persistWorkflowLibrary();
      renderThreads();
      renderMessages(true);
      renderPromptSelectors();
      renderWorkflowSelector();
      $('bundleStatus').textContent = 'Project bundle imported. Credentials were not read or overwritten.';
      toast('Project bundle imported.', 'ok');
    } catch (error) {
      $('bundleStatus').textContent = `Import failed: ${error.message}`;
      toast(`Project bundle import failed: ${error.message}`, 'err');
    } finally {
      event.target.value = '';
    }
  };

  async function showStorageDashboard() {
    const output = $('storageDashboard');
    output.textContent = 'Measuring local browser data…';
    let localEntries;
    let localBytes;
    try {
      localEntries = Object.keys(localStorage);
      localBytes = localEntries.reduce((sum, key) => sum + new Blob([key, localStorage.getItem(key) || '']).size, 0);
    } catch (error) {
      output.textContent = `Local storage could not be inspected: ${error.message}`;
      toast(`Storage dashboard failed: ${error.message}`, 'err');
      return;
    }
    let quota = 'not available';
    let usage = null;
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (estimate) {
        usage = estimate.usage || 0;
        quota = `${(usage / 1048576).toFixed(1)} MB used of ${((estimate.quota || 0) / 1073741824).toFixed(1)} GB`;
      }
    } catch (error) {
      quota = `unavailable: ${error.message}`;
    }
    if (usage !== null && (!modelFootprint.length || Date.now() - modelFootprint.at(-1).at > 86400000)) {
      modelFootprint.push({ at: Date.now(), bytes: usage });
      modelFootprint = modelFootprint.slice(-90);
      persistJson(STORAGE_FOOTPRINT, modelFootprint);
    }
    const graph = [
      `Chats: ${threads.length} · approximately ${new Blob([JSON.stringify(threads)]).size.toLocaleString()} bytes`,
      `Indexed documents: ${ragDocs.length} · approximately ${ragDocs.reduce((sum, doc) => sum + (doc.content?.length || 0), 0).toLocaleString()} characters`,
      `Prompt versions: ${promptLibrary.reduce((sum, item) => sum + item.versions.length, 0)} · workflows: ${workflowLibrary.length}`,
      `Approved document sections: ${documentSections.length} · ${documentSections.reduce((sum, section) => sum + section.text.length, 0).toLocaleString()} characters`,
      `Model cards: ${modelCards.length} · writing profile: ${writingProfile ? `${writingProfile.length.toLocaleString()} characters saved locally` : 'not saved'}`,
      `Task queue: ${taskQueue.length} · task cache entries: ${Object.keys(taskCache).length}`,
      `Local storage estimate: ${localBytes.toLocaleString()} bytes across ${localEntries.length} keys`,
      `Browser storage quota: ${quota}`,
      `Model footprint timeline: ${modelFootprint.slice(-6).map(item => `${new Date(item.at).toLocaleDateString()} ${(item.bytes / 1048576).toFixed(1)} MB`).join(' → ') || 'No snapshots yet'}`
    ];
    output.replaceChildren();
    graph.forEach(line => {
      const p = document.createElement('p');
      p.textContent = line;
      output.appendChild(p);
    });
    const actions = [
      ['Delete chats', async () => {
        if (!window.confirm('Delete all saved conversations from this browser?')) return;
        threads = [];
        activeThreadId = null;
        saveThreads();
        renderThreads();
        renderMessages(true);
      }],
      ['Delete knowledge base', async () => {
        if (!window.confirm('Delete all indexed document text and prior document versions?')) return;
        const db = await openRagDB();
        try {
          const tx = db.transaction('docs', 'readwrite');
          tx.objectStore('docs').clear();
          await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error || new Error('Could not clear documents.'));
            tx.onabort = () => reject(tx.error || new Error('Document clearing was aborted.'));
          });
        } finally {
          db.close();
        }
        ragDocs = [];
        ragChunkCache.clear();
        semanticVectors.clear();
        renderRagList();
      }],
      ['Delete prompts & workflows', async () => {
        if (!window.confirm('Delete all locally saved prompts, versions, and workflow recipes?')) return;
        promptLibrary = [];
        workflowLibrary = [];
        persistPromptLibrary();
        persistWorkflowLibrary();
        renderPromptSelectors();
        renderWorkflowSelector();
      }],
      ['Delete document sections', async () => {
        if (!window.confirm('Delete all approved Document Studio sections saved on this device?')) return;
        if (!persistJson(STORAGE_DOCUMENT_SECTIONS, [])) throw new Error('The saved sections could not be cleared from browser storage.');
        documentSections.splice(0);
        workspaceUI.renderSections();
      }],
      ['Delete writing profile & model cards', async () => {
        if (!window.confirm('Delete the saved writing profile and all user-maintained model card notes?')) return;
        writingProfile = '';
        modelCards = [];
        persistJson(STORAGE_WRITING_PROFILE, '');
        persistJson(STORAGE_MODEL_CARDS, []);
        $('writingProfileInput').value = '';
        renderModelCard();
      }],
      ['Delete task data', async () => {
        if (!window.confirm('Delete the saved task queue and task result cache?')) return;
        taskQueue = [];
        taskCache = {};
        persistTaskQueue();
        saveTaskCache();
        renderTaskQueue();
      }],
      ['Delete saved settings', async () => {
        if (!window.confirm('Delete locally saved engine and privacy settings, including a remembered API key? Reloading will restore defaults.')) return;
        localStorage.removeItem(STORAGE_SETTINGS);
        settings.lmApiKey = '';
        settings.persistApiKey = false;
        $('lmApiKeyInput').value = '';
        $('persistApiKeyToggle').checked = false;
      }]
    ];
    actions.forEach(([label, action]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.onclick = async () => {
        try {
          await action();
          toast(`${label} completed.`, 'ok');
          await showStorageDashboard();
        } catch (error) {
          toast(`${label} failed: ${error.message}`, 'err');
        }
      };
      output.appendChild(button);
    });
  }
  $('openStorageDashboardBtn').onclick = showStorageDashboard;
  $('clearLocalDataBtn').onclick = showStorageDashboard;
  $('clearModelCachesBtn').onclick = async () => {
    if (!('caches' in window)) return toast('Cache Storage is unavailable in this browser.', 'warn');
    try {
      const keys = await caches.keys();
      const modelCaches = keys.filter(name => /webllm|mlc|transformers|onnx|wllama|litert|huggingface/i.test(name));
      if (!modelCaches.length) return toast('No recognized model caches were found. Some browsers store model files outside Cache Storage.', 'info');
      if (!window.confirm(`Delete these model-related browser caches?\n\n${modelCaches.join('\n')}\n\nModel files may need to be downloaded again.`)) return;
      const results = await Promise.all(modelCaches.map(name => caches.delete(name)));
      const removed = results.filter(Boolean).length;
      toast(`Deleted ${removed} of ${modelCaches.length} model caches. Reload the page before using unloaded models.`, 'ok');
    } catch (error) {
      toast(`Model caches could not be cleared: ${error.message}`, 'err');
    }
  };

  // ============================================================
  // BOOTSTRAP
  // ============================================================
  syncEngineUI(settings.engine, false);
  $('systemPromptInput').value = settings.systemPrompt;
  $('tempSlider').value = settings.temperature;
  $('tempVal').textContent = settings.temperature;
  $('topKSlider').value = settings.topK;
  $('topKVal').textContent = settings.topK;
  $('lmBaseUrlInput').value = settings.lmBaseUrl;
  $('lmModelInput').value = settings.lmModel;
  $('lmApiKeyInput').value = settings.lmApiKey;
  $('persistApiKeyToggle').checked = settings.persistApiKey;
  $('noNetworkModeToggle').checked = settings.noNetworkMode;
  $('noNetworkStatus').textContent = settings.noNetworkMode
    ? 'No-network mode on · remote imports and endpoints blocked'
    : 'Remote requests allowed';
  $('requestTimeoutInput').value = settings.requestTimeoutMs / 1000;
  $('maxOutputTokensInput').value = settings.maxOutputTokens;
  renderEnginePresets();
  $('piiToggleBtn').classList.toggle('active', settings.piiRedact);
  $('piiToggleBtn').setAttribute('aria-pressed', String(settings.piiRedact));
  $('piiToggleBtn').textContent = `PII Redact: ${settings.piiRedact ? 'On' : 'Off'}`;
  $('privacyReviewToggle').classList.toggle('active', settings.privacyReview);
  $('privacyReviewToggle').setAttribute('aria-pressed', String(settings.privacyReview));
  $('privacyReviewToggle').textContent = `Privacy Review: ${settings.privacyReview ? 'On' : 'Off'}`;
  $('samplingPills').querySelectorAll('.pill').forEach(pill => {
    const active = pill.dataset.mode === settings.samplingMode;
    pill.classList.toggle('active', active);
    pill.setAttribute('aria-pressed', String(active));
  });
  $('schemaToggleBtn').classList.toggle('active', settings.jsonSchemaEnabled);
  $('schemaToggleBtn').setAttribute('aria-pressed', String(settings.jsonSchemaEnabled));
  $('schemaBox').classList.toggle('open', settings.jsonSchemaEnabled);

  const interruptedTask = taskQueue.some(item => item.status === 'running');
  if (interruptedTask) {
    taskQueue.forEach(item => {
      if (item.status === 'running') item.status = 'pending';
    });
    persistTaskQueue();
  }
  renderPromptSelectors();
  renderWorkflowSelector();
  renderWorkflowMap();
  renderPromptVersions(null);
  renderTaskQueue();

  if (!threads.length) createThread('Welcome Chat');
  else {
    activeThreadId = threads[0].id;
    $('threadInstructionInput').value = threads[0].customInstruction || '';
    renderThreads();
    renderMessages(true);
  }

  if (savedCsvJob) {
    csvHeaders = savedCsvJob.headers;
    csvRows = savedCsvJob.rows;
    $('csvInstructionInput').value = savedCsvJob.instruction;
    $('csvJsonCheck').checked = savedCsvJob.jsonOutput;
    renderCsvTable();
    syncCsvButtons();
    const completed = csvRows.filter(row => row.ai_result && !row.ai_result.startsWith('Error:')).length;
    setCsvProgress(completed, csvRows.length, savedCsvJob.completed ? 'Saved batch complete' : 'Saved batch ready to resume');
  }
  loadRagDocs();
  probeHardware().then(() => {
    setStatus(settings.engine === 'nano'
      ? 'Chrome Gemini Nano selected (click Initialize)'
      : `${settings.engine} selected (click Load)`, 'warn');
    updateEngineRecommendation();
  }).catch(error => {
    setStatus('Hardware check failed', 'err');
    toast(`Hardware check failed: ${error.message}`, 'err');
  });
  if (storageIssues.length) showStorageRecovery();
})();

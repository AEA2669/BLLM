window.LBAIUtils = (() => {
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function estTokens(text) {
    return Math.ceil((text || '').length / 4);
  }

  async function checkWebLLMAdapter(gpu) {
    const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
    const alternative = 'Try an updated browser or use Transformers.js with wasm and q8, or wllama (GGUF).';
    if (!adapter) throw new Error(`WebLLM could not find a WebGPU adapter. ${alternative}`);
    const limit = adapter.limits.maxStorageBuffersPerShaderStage;
    if (limit < 10) {
      throw new Error(`WebLLM requires 10 storage buffers per shader stage, but this browser/GPU reports ${limit}. ${alternative}`);
    }
  }

  function describeError(error) {
    const detail = typeof error?.message === 'string' && error.message.trim()
      ? error.message
      : String(error ?? '').trim();
    return detail && detail !== '[object Object]' ? detail : 'The runtime did not provide error details.';
  }

  // wllama's in-memory file system uses 32-bit offsets, so each GGUF part must stay below 2 GiB.
  const WLLAMA_MAX_FILE_BYTES = 2 ** 31 - 1;

  async function checkGgufFile(file) {
    if (!file?.size) throw new Error(`${file?.name || 'The selected file'} is empty. Choose a completed .gguf model download.`);
    if (file.size > WLLAMA_MAX_FILE_BYTES) {
      throw new Error(`${file.name} is ${(file.size / 2 ** 30).toFixed(1)} GiB. wllama can only load GGUF files smaller than 2 GiB; pick a smaller quantization or select every part of a split GGUF (…-00001-of-0000N.gguf).`);
    }
    const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (String.fromCharCode(...header) !== 'GGUF') {
      throw new Error(`${file.name} does not have a GGUF header. Choose a completed .gguf model download.`);
    }
  }

  function describeGgufFileError(error) {
    const detail = describeError(error);
    if (error?.name === 'SecurityError' || /\bfiles are unsafe for access\b|\btoo many calls are being made on file resources\b/i.test(detail)) {
      return 'Chrome was denied access to the selected GGUF. Move it to a plain local folder (not iCloud Drive or a cloud-synced Desktop/Documents folder), make sure it is fully downloaded, allow Chrome under System Settings → Privacy & Security → Files and Folders, then select it again. Or use Load GGUF from Hugging Face instead.';
    }
    if (error?.name === 'NotReadableError' || (error?.name === 'TypeError' && /network error/i.test(detail))) {
      return 'The selected GGUF changed, moved, or finished downloading after it was chosen. Select the file again.';
    }
    return detail;
  }

  async function streamLiteRTResponse(engine, { prompt, systemPrompt, maxOutputTokens, onChunk, signal }) {
    signal?.throwIfAborted();
    const conversation = await engine.createConversation({
      systemMessage: systemPrompt,
      sessionConfig: { maxOutputTokens }
    });
    const cancel = () => conversation.cancel();
    try {
      signal?.throwIfAborted();
      signal?.addEventListener('abort', cancel, { once: true });
      let full = '';
      for await (const chunk of conversation.sendMessageStream(prompt)) {
        signal?.throwIfAborted();
        const text = (chunk.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
        if (text) {
          full += text;
          onChunk?.(full);
        }
      }
      signal?.throwIfAborted();
      return full;
    } finally {
      signal?.removeEventListener('abort', cancel);
      await conversation.close();
    }
  }

  const PERSISTED_SCHEMA_VERSION = 1;
  function parseVersionedJson(raw) {
    const parsed = JSON.parse(raw);
    if (
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
      Object.prototype.hasOwnProperty.call(parsed, 'schemaVersion') &&
      Object.prototype.hasOwnProperty.call(parsed, 'data')
    ) {
      if (parsed.schemaVersion !== PERSISTED_SCHEMA_VERSION) {
        throw new Error(`Unsupported saved-data schema version: ${parsed.schemaVersion}.`);
      }
      return { value: parsed.data, needsMigration: false };
    }
    return { value: parsed, needsMigration: true };
  }

  function serializeVersionedJson(value) {
    return JSON.stringify({ schemaVersion: PERSISTED_SCHEMA_VERSION, data: value });
  }

  function redactPII(text) {
    return text
      .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]')
      .replace(/\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '[REDACTED_PHONE]')
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]')
      .replace(/\b(?:sk|pk|api|AIza)[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  }

  async function sha256(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  const codeStore = new Map();
  let codeCounter = 0;

  function renderMarkdown(raw) {
    if (!raw) return '';
    const codeBlocks = [];
    const lines = String(raw).split('\n');
    let textLines = [];
    for (let i = 0; i < lines.length; i++) {
      const opening = lines[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (!opening) {
        textLines.push(lines[i]);
        continue;
      }

      const fence = opening[1];
      const language = (opening[2].trim().split(/\s+/, 1)[0] || 'text').replace(/[^\w+-]/g, '').slice(0, 40) || 'text';
      const codeLines = [];
      let closingIndex = -1;
      const closePattern = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
      for (let j = i + 1; j < lines.length; j++) {
        if (closePattern.test(lines[j])) {
          closingIndex = j;
          break;
        }
        codeLines.push(lines[j]);
      }

      const id = `cb_${++codeCounter}`;
      const code = codeLines.join('\n');
      codeStore.set(id, { lang: language.toLowerCase(), code });
      const canPreview = ['html', 'svg', 'htm'].includes(language.toLowerCase());
      const block = `<div class="code-block">
        <div class="code-header">
          <span>${escapeHtml(language)}</span>
          <div class="code-actions">
            ${canPreview ? `<button data-preview-id="${id}">▶ Preview</button>` : ''}
            <button data-copy-id="${id}">Copy</button>
          </div>
        </div>
        <pre><code>${escapeHtml(code.trimEnd())}</code></pre>
      </div>`;
      const placeholder = `CODEBLOCKPLACEHOLDER${codeBlocks.length}END`;
      codeBlocks.push([placeholder, block]);
      textLines.push(placeholder);
      i = closingIndex === -1 ? lines.length : closingIndex;
    }

    let text = escapeHtml(textLines.join('\n'));

  // Inline code
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');

  // Headings
  text = text.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  text = text.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  text = text.replace(/^# (.+)$/gm, '<h1>$1</h1>');

  // Bold & italic
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  // Tables (simple Markdown tables)
  text = text.replace(/^\s*\|.+\|\s*(?:\n|$)(?:\s*\|.+\|\s*(?:\n|$))+/gm, block => {
    const rows = block.trim().split('\n').map(row => {
      const line = row.trim().replace(/^\|/, '').replace(/\|$/, '');
      const cells = [];
      let cell = '';
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\' && line[i + 1] === '|') { cell += '|'; i++; }
        else if (line[i] === '|') { cells.push(cell.trim()); cell = ''; }
        else cell += line[i];
      }
      cells.push(cell.trim());
      return cells;
    });
    if (rows.length < 2 || !rows[1].every(cell => /^:?-{3,}:?$/.test(cell))) return block;
    const dataRows = [rows[0], ...rows.slice(2)];
    const htmlRows = dataRows.map((cells, rowIndex) => {
      const tag = rowIndex === 0 ? 'th' : 'td';
      return `<tr>${cells.map(cell => `<${tag}>${cell}</${tag}>`).join('')}</tr>`;
    }).join('');
    return `<table>${htmlRows}</table>`;
  });

  // Lists
  text = text.replace(/(?:^- .+(?:\n|$))+/gm, (m) => {
    const items = m.trim().split('\n').map(l => `<li>${l.replace(/^- /, '')}</li>`).join('');
    return `<ul>${items}</ul>`;
  });
  text = text.replace(/(?:^\d+\. .+(?:\n|$))+/gm, (m) => {
    const items = m.trim().split('\n').map(l => `<li>${l.replace(/^\d+\. /, '')}</li>`).join('');
    return `<ol>${items}</ol>`;
  });

  // Line breaks outside block elements
  text = text.replace(/\n{2,}/g, '</p><p>');
  text = text.replace(/\n/g, '<br/>');
    text = `<p>${text}</p>`.replace(/<p>\s*<(div|ul|ol|table|h1|h2|h3)/g, '<$1').replace(/<\/(div|ul|ol|table|h1|h2|h3)>\s*<\/p>/g, '</$1>');
    for (const [placeholder, block] of codeBlocks) {
      text = text.replace(placeholder, block);
    }
    return text;
  }

  function parseCsv(raw) {
    const input = String(raw ?? '');
    if (input.length > 1_000_000) throw new Error('CSV input is limited to 1 MB.');
    if (!input.trim()) return { headers: [], rows: [] };
    const records = [];
    let record = [];
    let field = '';
    let inQuotes = false;
    let closedQuote = false;
    let recordHasContent = false;
    for (let i = 0; i < input.length; i++) {
      const char = input[i];
      if (inQuotes) {
        if (char === '"' && input[i + 1] === '"') {
          field += '"';
          i++;
        } else if (char === '"') {
          inQuotes = false;
          closedQuote = true;
        } else {
          field += char;
        }
        continue;
      }
      if (closedQuote && char !== ',' && char !== '\r' && char !== '\n' && char !== ' ' && char !== '\t') {
        throw new Error('Unexpected text after a closing quote in CSV.');
      }
      if (char === '"' && field.length === 0 && !closedQuote) {
        inQuotes = true;
        recordHasContent = true;
      } else if (char === ',' || char === '\r' || char === '\n') {
        record.push(field);
        field = '';
        closedQuote = false;
        if (char === ',') {
          recordHasContent = true;
        } else {
          if (recordHasContent || record.some(value => value !== '')) records.push(record);
          record = [];
          recordHasContent = false;
          if (char === '\r' && input[i + 1] === '\n') i++;
        }
      } else {
        if (closedQuote && (char === ' ' || char === '\t')) continue;
        if (char === '"' && field.length > 0) throw new Error('Unexpected quote in an unquoted CSV field.');
        field += char;
        if (char.trim()) recordHasContent = true;
      }
    }
    if (inQuotes) throw new Error('CSV contains an unclosed quoted field.');
    if (field || record.length || recordHasContent) {
      record.push(field);
      records.push(record);
    }
    if (!records.length) return { headers: [], rows: [] };
    const headers = records[0].map(value => value.trim());
    if (!headers.length || headers.length > 100) throw new Error('CSV must have between 1 and 100 columns.');
    if (headers.some(header => !header)) throw new Error('CSV column names cannot be empty.');
    const normalizedHeaders = headers.map(header => header.toLowerCase());
    if (new Set(normalizedHeaders).size !== normalizedHeaders.length) throw new Error('CSV column names must be unique.');
    if (records.length - 1 > 1000) throw new Error('CSV is limited to 1,000 data rows.');
    records.slice(1).forEach((record, index) => {
      if (record.length !== headers.length) {
        throw new Error(`CSV row ${index + 2} has ${record.length} columns; expected ${headers.length}.`);
      }
    });
    const rows = records.slice(1).map(cols => {
      const row = {};
      headers.forEach((header, i) => row[header] = (cols[i] || '').trim());
      return row;
    });
    return { headers, rows };
  }

  return {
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
  };
})();

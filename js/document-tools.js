window.LBAIDocumentTools = (() => {
  const MAX_TEXT_LENGTH = 500_000;
  const MAX_DOCUMENTS = 200;
  const MAX_TOTAL_DOCUMENT_LENGTH = 2_000_000;
  const MAX_CHUNKS = 5_000;
  const MAX_GRAPH_CONCEPTS = 2_000;
  const MAX_GRAPH_NODES = 500;
  const MAX_GRAPH_EDGES = 50_000;
  const STOP_WORDS = new Set((
    'a an and are as at be been but by can could did do does for from had has have he her hers him his ' +
    'how i if in into is it its may me might more most my no not of on or our ours she should so than ' +
    'that the their theirs them then there these they this those to too under up us was we were what ' +
    'when where which who will with would you your yours'
  ).split(/\s+/));

  const TONE_LEXICONS = {
    positive: new Set('excellent good great happy helpful improve love success wonderful'.split(' ')),
    negative: new Set('bad broken concern difficult fail harmful hate issue poor problem risk'.split(' ')),
    formal: new Set('accordingly consequently furthermore hereby therefore thus whereas'.split(' ')),
    casual: new Set('awesome cool gonna kinda lol okay pretty stuff yeah'.split(' ')),
    assertive: new Set('always clearly definitely must never proven certainly'.split(' ')),
    hedging: new Set('apparently perhaps possible possibly presumably likely might may seems suggest'.split(' '))
  };

  function requireText(value, label) {
    if (typeof value !== 'string') throw new TypeError(`${label} must be a string.`);
    if (value.length > MAX_TEXT_LENGTH) throw new RangeError(`${label} exceeds the ${MAX_TEXT_LENGTH}-character limit.`);
    return value;
  }

  function boundedInteger(value, fallback, min, max, label) {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`${label} must be an integer from ${min} to ${max}.`);
    }
    return value;
  }

  function words(text) {
    return text.toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || [];
  }

  function contentTerms(text) {
    return new Set(words(text).filter(term => term.length > 1 && !STOP_WORDS.has(term)));
  }

  function tokenCount(text) {
    return words(text).length;
  }

  function splitOversized(text, maxTokens) {
    const sentences = text.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/gu) || [text];
    const pieces = [];
    let current = '';
    for (const sentence of sentences) {
      const candidate = current ? `${current} ${sentence.trim()}` : sentence.trim();
      if (tokenCount(candidate) <= maxTokens) {
        current = candidate;
        continue;
      }
      if (current) pieces.push(current);
      current = '';
      const sentenceWords = sentence.trim().split(/\s+/);
      for (const word of sentenceWords) {
        const next = current ? `${current} ${word}` : word;
        if (tokenCount(next) > maxTokens && current) {
          pieces.push(current);
          current = word;
        } else {
          current = next;
        }
      }
    }
    if (current) pieces.push(current);
    return pieces;
  }

  function chunkDocument(input, options = {}) {
    const text = requireText(input, 'Document');
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Options must be an object.');
    }
    const maxTokens = boundedInteger(options.maxTokens, 400, 1, 10_000, 'maxTokens');
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const units = [];
    let heading = '';
    let paragraphLines = [];
    const flushParagraph = () => {
      const paragraph = paragraphLines.join('\n').trim();
      paragraphLines = [];
      if (paragraph) {
        units.push({ text: paragraph, heading });
        heading = '';
      }
    };

    for (const line of lines) {
      const match = line.match(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
      if (match) {
        flushParagraph();
        heading = line.trim();
        units.push({ text: heading, heading, isHeading: true });
      } else if (!line.trim()) {
        flushParagraph();
      } else {
        paragraphLines.push(line);
      }
    }
    flushParagraph();

    const chunks = [];
    let currentText = '';
    let currentHeading = '';
    const flushChunk = () => {
      if (!currentText) return;
      chunks.push({
        index: chunks.length,
        text: currentText,
        heading: currentHeading || null,
        tokenCount: tokenCount(currentText)
      });
      currentText = '';
      currentHeading = '';
      if (chunks.length > MAX_CHUNKS) throw new RangeError('Document creates too many chunks.');
    };

    for (const unit of units) {
      if (unit.isHeading) {
        flushChunk();
        currentText = unit.text;
        currentHeading = unit.text;
        continue;
      }
      const paragraphs = tokenCount(unit.text) > maxTokens ? splitOversized(unit.text, maxTokens) : [unit.text];
      for (const paragraph of paragraphs) {
        const candidate = currentText ? `${currentText}\n\n${paragraph}` : paragraph;
        if (currentText && tokenCount(candidate) > maxTokens) flushChunk();
        if (tokenCount(paragraph) > maxTokens) {
          for (const part of splitOversized(paragraph, maxTokens)) {
            if (currentText && tokenCount(`${currentText}\n\n${part}`) > maxTokens) flushChunk();
            currentText = currentText ? `${currentText}\n\n${part}` : part;
            currentHeading = currentHeading || unit.heading;
            if (tokenCount(currentText) >= maxTokens) flushChunk();
          }
        } else {
          currentText = currentText ? `${currentText}\n\n${paragraph}` : paragraph;
          currentHeading = currentHeading || unit.heading;
        }
      }
    }
    flushChunk();
    return chunks;
  }

  function normalizeDocuments(input) {
    if (!Array.isArray(input)) throw new TypeError('Documents must be an array.');
    if (input.length > MAX_DOCUMENTS) throw new RangeError(`At most ${MAX_DOCUMENTS} documents are allowed.`);
    let totalLength = 0;
    const ids = new Set();
    return input.map((document, index) => {
      if (!document || typeof document !== 'object' || Array.isArray(document)) {
        throw new TypeError(`Document at index ${index} must be an object.`);
      }
      const text = requireText(document.text, `Document ${index} text`);
      totalLength += text.length;
      if (totalLength > MAX_TOTAL_DOCUMENT_LENGTH) {
        throw new RangeError(`Combined document text exceeds ${MAX_TOTAL_DOCUMENT_LENGTH} characters.`);
      }
      const id = document.id === undefined ? `doc-${index + 1}` : String(document.id);
      if (!id || id.length > 200) throw new RangeError(`Document ${index} has an invalid id.`);
      if (ids.has(id)) throw new RangeError(`Document id "${id}" is duplicated.`);
      ids.add(id);
      return { id, title: typeof document.title === 'string' ? document.title.slice(0, 500) : id, text };
    });
  }

  function buildKnowledgeGraph(input, options = {}) {
    const documents = normalizeDocuments(input);
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Options must be an object.');
    }
    const minDocuments = boundedInteger(options.minDocuments, 2, 1, MAX_DOCUMENTS, 'minDocuments');
    const minMentions = boundedInteger(options.minMentions, 2, 1, 10_000, 'minMentions');
    const concepts = new Map();
    const termPattern = /\b[A-Z][\p{L}\p{N}'’-]*(?:\s+[A-Z][\p{L}\p{N}'’-]*){0,3}\b/gu;

    for (const document of documents) {
      const mentioned = new Map();
      for (const match of document.text.matchAll(termPattern)) {
        const phrase = match[0].replace(/\s+/g, ' ').trim();
        if (phrase.length < 2 || STOP_WORDS.has(phrase.toLowerCase())) continue;
        mentioned.set(phrase.toLowerCase(), phrase);
      }
      for (const term of contentTerms(document.text)) {
        if (term.length >= 5 && !mentioned.has(term)) mentioned.set(term, term);
      }
      for (const [key, label] of mentioned) {
        let concept = concepts.get(key);
        if (!concept) {
          if (concepts.size >= MAX_GRAPH_CONCEPTS) continue;
          concept = { id: key, label, documentIds: [], mentionCount: 0 };
          concepts.set(key, concept);
        }
        concept.documentIds.push(document.id);
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const matches = document.text.match(new RegExp(`\\b${escaped}\\b`, 'giu'));
        concept.mentionCount += matches ? matches.length : 1;
      }
    }

    const nodes = [...concepts.values()]
      .filter(concept => concept.documentIds.length >= minDocuments && concept.mentionCount >= minMentions)
      .sort((a, b) => a.label.localeCompare(b.label))
      .slice(0, MAX_GRAPH_NODES)
      .map(concept => ({ ...concept, documentIds: [...new Set(concept.documentIds)] }));
    const edges = [];
    for (let left = 0; left < nodes.length; left++) {
      for (let right = left + 1; right < nodes.length; right++) {
        const sharedDocuments = nodes[left].documentIds.filter(id => nodes[right].documentIds.includes(id));
        if (sharedDocuments.length) {
          edges.push({
            source: nodes[left].id,
            target: nodes[right].id,
            sharedDocumentIds: sharedDocuments
          });
          if (edges.length >= MAX_GRAPH_EDGES) break;
        }
      }
      if (edges.length >= MAX_GRAPH_EDGES) break;
    }
    return {
      heuristic: true,
      method: 'Capitalized phrase detection plus repeated non-stopword terms; edges indicate co-occurrence in a document.',
      nodes,
      edges
    };
  }

  function measureCitationCoverage(claimInput, sourceInput) {
    const claim = requireText(claimInput, 'Claim');
    const sources = normalizeDocuments(sourceInput);
    const claimTerms = contentTerms(claim);
    const sourceResults = sources.map(source => {
      const sourceTerms = contentTerms(source.text);
      const matchedTerms = [...claimTerms].filter(term => sourceTerms.has(term)).sort();
      const missingTerms = [...claimTerms].filter(term => !sourceTerms.has(term)).sort();
      return {
        sourceId: source.id,
        title: source.title,
        coverage: claimTerms.size ? matchedTerms.length / claimTerms.size : 0,
        matchedTerms,
        missingTerms
      };
    }).sort((a, b) => b.coverage - a.coverage || a.sourceId.localeCompare(b.sourceId));
    const union = new Set(sourceResults.flatMap(source => source.matchedTerms));
    const matchedTerms = [...union].sort();
    const missingTerms = [...claimTerms].filter(term => !union.has(term)).sort();
    return {
      heuristic: true,
      method: 'Coverage is the share of unique non-stopword claim terms present in at least one source; it does not establish entailment.',
      coverage: claimTerms.size ? matchedTerms.length / claimTerms.size : 0,
      claimTermCount: claimTerms.size,
      matchedTerms,
      missingTerms,
      bestSourceIds: sourceResults.length && sourceResults[0].coverage > 0
        ? sourceResults.filter(source => source.coverage === sourceResults[0].coverage).map(source => source.sourceId)
        : [],
      sources: sourceResults
    };
  }

  function extractFacts(text) {
    const dates = text.match(/\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:,\s*\d{4})?)\b/giu) || [];
    const emails = text.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu) || [];
    const numbers = text.match(/(?<![\w@])[-+]?\d[\d,]*(?:\.\d+)?%?(?![\w@])/gu) || [];
    const names = [];
    const namePattern = /\b[A-Z][\p{L}'’-]*(?:\s+[A-Z][\p{L}'’-]*){0,2}\b/gu;
    const commonSentenceStarts = new Set(['The', 'A', 'An', 'This', 'That', 'These', 'Those', 'It', 'We', 'They', 'He', 'She', 'I', 'In', 'On', 'At', 'For', 'But', 'And', 'However']);
    for (const match of text.matchAll(namePattern)) {
      const name = match[0].trim();
      if (!commonSentenceStarts.has(name) && !commonSentenceStarts.has(name.split(/\s+/)[0])) names.push(name);
    }
    return {
      numbers: [...new Set(numbers)],
      dates: [...new Set(dates.map(value => value.toLowerCase()))],
      emails: [...new Set(emails.map(value => value.toLowerCase()))],
      capitalizedNames: [...new Set(names)]
    };
  }

  function compareFactLists(sourceValues, rewrittenValues, normalize = value => value) {
    const sourceSet = new Set(sourceValues.map(normalize));
    const rewrittenSet = new Set(rewrittenValues.map(normalize));
    return {
      source: sourceValues,
      rewritten: rewrittenValues,
      preserved: sourceValues.filter(value => rewrittenSet.has(normalize(value))),
      missing: sourceValues.filter(value => !rewrittenSet.has(normalize(value))),
      added: rewrittenValues.filter(value => !sourceSet.has(normalize(value)))
    };
  }

  function checkFactPreservation(sourceInput, rewrittenInput) {
    const source = requireText(sourceInput, 'Source text');
    const rewritten = requireText(rewrittenInput, 'Rewritten text');
    const sourceFacts = extractFacts(source);
    const rewrittenFacts = extractFacts(rewritten);
    const sourceWords = words(source);
    const rewrittenWords = words(rewritten);
    const remaining = new Map();
    for (const word of rewrittenWords) remaining.set(word, (remaining.get(word) || 0) + 1);
    const removed = [];
    for (const word of sourceWords) {
      const count = remaining.get(word) || 0;
      if (count) remaining.set(word, count - 1);
      else removed.push(word);
    }
    const added = [];
    const sourceCounts = new Map();
    for (const word of sourceWords) sourceCounts.set(word, (sourceCounts.get(word) || 0) + 1);
    for (const word of rewrittenWords) {
      const count = sourceCounts.get(word) || 0;
      if (count) sourceCounts.set(word, count - 1);
      else added.push(word);
    }
    return {
      heuristic: true,
      method: 'Exact extracted-value checks for numbers, dates, email-like strings, and capitalized name-like phrases; word changes use lowercase Unicode word multisets.',
      facts: {
        numbers: compareFactLists(sourceFacts.numbers, rewrittenFacts.numbers),
        dates: compareFactLists(sourceFacts.dates, rewrittenFacts.dates, value => value.toLowerCase()),
        emails: compareFactLists(sourceFacts.emails, rewrittenFacts.emails, value => value.toLowerCase()),
        capitalizedNames: compareFactLists(sourceFacts.capitalizedNames, rewrittenFacts.capitalizedNames, value => value.toLowerCase())
      },
      wordChanges: { added, removed, addedCount: added.length, removedCount: removed.length }
    };
  }

  function toneProfile(text) {
    const tokens = words(text);
    const counts = {};
    for (const [category, vocabulary] of Object.entries(TONE_LEXICONS)) {
      counts[category] = tokens.filter(token => vocabulary.has(token)).length;
    }
    const perHundredWords = {};
    for (const [category, count] of Object.entries(counts)) {
      perHundredWords[category] = tokens.length ? count / tokens.length * 100 : 0;
    }
    return { wordCount: tokens.length, lexicalCounts: counts, perHundredWords };
  }

  function compareToneAndLength(sourceInput, rewrittenInput) {
    const source = requireText(sourceInput, 'Source text');
    const rewritten = requireText(rewrittenInput, 'Rewritten text');
    const sourceProfile = toneProfile(source);
    const rewrittenProfile = toneProfile(rewritten);
    const sourceLength = sourceProfile.wordCount;
    const rewrittenLength = rewrittenProfile.wordCount;
    const categories = Object.keys(TONE_LEXICONS);
    const differences = {};
    for (const category of categories) {
      differences[category] = rewrittenProfile.perHundredWords[category] - sourceProfile.perHundredWords[category];
    }
    return {
      heuristic: true,
      method: 'Tone uses fixed positive, negative, formal, casual, assertive, and hedging word lists; rates are occurrences per 100 words and are not sentiment or style judgments.',
      length: {
        sourceWords: sourceLength,
        rewrittenWords: rewrittenLength,
        difference: rewrittenLength - sourceLength,
        ratio: sourceLength ? rewrittenLength / sourceLength : (rewrittenLength ? null : 1)
      },
      tone: { source: sourceProfile, rewritten: rewrittenProfile, differencePerHundredWords: differences }
    };
  }

  function parseJsonOutput(text) {
    const trimmed = requireText(text, 'JSON output').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    return JSON.parse(trimmed);
  }

  function validateJsonSchema(value, schema, path = '$', depth = 0) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 20) {
      return [`${path}: schema must be a supported object (maximum nesting is 20).`];
    }
    const supported = new Set([
      '$schema', 'title', 'description', 'default', 'examples', 'type', 'enum', 'const',
      'properties', 'required', 'additionalProperties', 'items', 'minLength', 'maxLength',
      'minimum', 'maximum', 'minItems', 'maxItems', 'minProperties', 'maxProperties'
    ]);
    const errors = Object.keys(schema)
      .filter(key => !supported.has(key))
      .map(key => `${path}: unsupported schema keyword "${key}".`);
    const validTypes = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
    const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.some(type => !validTypes.has(type))) errors.push(`${path}: schema contains an unsupported type.`);
    const typeMatches = type =>
      (type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) ||
      (type === 'array' && Array.isArray(value)) ||
      (type === 'string' && typeof value === 'string') ||
      (type === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
      (type === 'integer' && Number.isInteger(value)) ||
      (type === 'boolean' && typeof value === 'boolean') ||
      (type === 'null' && value === null);
    if (types.length && !types.some(typeMatches)) {
      errors.push(`${path}: expected ${types.join(' or ')}.`);
      return errors;
    }
    if (Array.isArray(schema.enum) && !schema.enum.some(option => JSON.stringify(option) === JSON.stringify(value))) {
      errors.push(`${path}: value is not one of the allowed options.`);
    }
    if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) errors.push(`${path}: value does not match the required constant.`);
    if (typeof value === 'string') {
      if (Number.isInteger(schema.minLength) && [...value].length < schema.minLength) errors.push(`${path}: string is shorter than minLength.`);
      if (Number.isInteger(schema.maxLength) && [...value].length > schema.maxLength) errors.push(`${path}: string exceeds maxLength.`);
    }
    if (typeof value === 'number') {
      if (Number.isFinite(schema.minimum) && value < schema.minimum) errors.push(`${path}: number is below minimum.`);
      if (Number.isFinite(schema.maximum) && value > schema.maximum) errors.push(`${path}: number exceeds maximum.`);
    }
    if (Array.isArray(value)) {
      if (Number.isInteger(schema.minItems) && value.length < schema.minItems) errors.push(`${path}: array has fewer than minItems.`);
      if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) errors.push(`${path}: array exceeds maxItems.`);
      if (schema.items) value.slice(0, 1000).forEach((item, index) => errors.push(...validateJsonSchema(item, schema.items, `${path}[${index}]`, depth + 1)));
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (Number.isInteger(schema.minProperties) && Object.keys(value).length < schema.minProperties) errors.push(`${path}: object has fewer than minProperties.`);
      if (Number.isInteger(schema.maxProperties) && Object.keys(value).length > schema.maxProperties) errors.push(`${path}: object exceeds maxProperties.`);
      if (Array.isArray(schema.required)) {
        schema.required.filter(key => typeof key === 'string' && !(key in value))
          .forEach(key => errors.push(`${path}.${key}: required property is missing.`));
      }
      if (schema.properties && (typeof schema.properties !== 'object' || Array.isArray(schema.properties))) {
        errors.push(`${path}: properties must be an object.`);
      } else if (schema.properties) {
        for (const [key, propertySchema] of Object.entries(schema.properties)) {
          if (key in value) errors.push(...validateJsonSchema(value[key], propertySchema, `${path}.${key}`, depth + 1));
        }
      }
      if (schema.additionalProperties === false && schema.properties && typeof schema.properties === 'object') {
        Object.keys(value).filter(key => !(key in schema.properties))
          .forEach(key => errors.push(`${path}.${key}: additional property is not allowed.`));
      }
    }
    return errors;
  }

  function validateStructuredOutput(text, schema) {
    try {
      const value = parseJsonOutput(text);
      const errors = validateJsonSchema(value, schema);
      return { valid: errors.length === 0, errors, method: 'Local validation for the supported JSON Schema subset; unsupported keywords are reported.' };
    } catch (error) {
      return { valid: false, errors: [`Could not parse JSON: ${error.message}`], method: 'Local JSON parsing and supported-schema validation.' };
    }
  }

  function diffWords(sourceInput, rewrittenInput) {
    const left = requireText(sourceInput, 'Source text').match(/\s+|[^\s]+/g) || [];
    const right = requireText(rewrittenInput, 'Rewritten text').match(/\s+|[^\s]+/g) || [];
    if (left.length > 1600 || right.length > 1600) throw new RangeError('Wording comparison is limited to 1,600 text segments per draft.');
    const width = right.length + 1;
    const matrix = Array.from({ length: left.length + 1 }, () => new Uint16Array(width));
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        matrix[i][j] = left[i] === right[j] ? matrix[i + 1][j + 1] + 1 : Math.max(matrix[i + 1][j], matrix[i][j + 1]);
      }
    }
    const diff = [];
    let i = 0, j = 0;
    while (i < left.length && j < right.length) {
      if (left[i] === right[j]) { diff.push({ type: 'same', text: left[i] }); i++; j++; }
      else if (matrix[i + 1][j] >= matrix[i][j + 1]) diff.push({ type: 'removed', text: left[i++] });
      else diff.push({ type: 'added', text: right[j++] });
    }
    while (i < left.length) diff.push({ type: 'removed', text: left[i++] });
    while (j < right.length) diff.push({ type: 'added', text: right[j++] });
    return diff;
  }

  return {
    chunkDocument,
    buildKnowledgeGraph,
    measureCitationCoverage,
    checkFactPreservation,
    compareToneAndLength,
    parseJsonOutput,
    validateJsonSchema,
    validateStructuredOutput,
    diffWords
  };
})();

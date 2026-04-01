const GEMINI_DEFAULT_METADATA = ["", "", "", null, null, null, null, null, null, ""];
const GEMINI_STREAM_GENERATE_PATH = "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
const GEMINI_BATCH_EXECUTE_PATH = "/_/BardChatUi/data/batchexecute";
const GEMINI_MODEL_HEADER_KEY = "x-goog-ext-525001261-jspb";

function normalizeGeminiConversationId(conversationId) {
  if (typeof conversationId !== "string") {
    return null;
  }

  const trimmed = conversationId.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("c_")) {
    return trimmed;
  }

  if (/^[A-Za-z0-9_-]{8,}$/.test(trimmed)) {
    return `c_${trimmed}`;
  }

  return trimmed;
}

function normalizeGeminiUrl(url) {
  if (typeof url !== "string" || !url) {
    return url || null;
  }

  if (url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }

  if (url.startsWith("/")) {
    return `https://gemini.google.com${url}`;
  }

  return url;
}

function extractGeminiConversationIdFromPageUrl(url) {
  if (typeof url !== "string" || !url) {
    return null;
  }

  const match = url.match(/\/app\/([^/?#]+)/);
  return normalizeGeminiConversationId(match?.[1] || null);
}

function createGeminiMetadata(seed = null) {
  const next = Array.isArray(seed) ? [...seed] : [...GEMINI_DEFAULT_METADATA];
  while (next.length < GEMINI_DEFAULT_METADATA.length) {
    next.push(GEMINI_DEFAULT_METADATA[next.length]);
  }
  // Index 9 carries opaque continuation context captured from the browser.
  // Keeping it empty prevents prior multimodal attachment state from leaking
  // into later bridge-issued text turns.
  next[9] = "";
  return next;
}

function mergeGeminiMetadata(base, patch) {
  const merged = createGeminiMetadata(base);
  if (!Array.isArray(patch)) {
    return merged;
  }

  const targetLength = Math.max(merged.length, patch.length, GEMINI_DEFAULT_METADATA.length);
  while (merged.length < targetLength) {
    merged.push(null);
  }

  for (let index = 0; index < patch.length; index += 1) {
    const value = patch[index];
    if (value !== undefined && value !== null && value !== "") {
      merged[index] = value;
    }
  }

  merged[9] = "";

  return merged;
}

function getNestedValue(data, path, defaultValue = null) {
  let current = data;

  for (const key of Array.isArray(path) ? path : []) {
    if (typeof key === "number") {
      if (!Array.isArray(current) || key < -current.length || key >= current.length) {
        return defaultValue;
      }
      current = current[key];
      continue;
    }

    if (!current || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, key)) {
      return defaultValue;
    }
    current = current[key];
  }

  return current ?? defaultValue;
}

function stripGeminiXssiPrefix(content) {
  const source = typeof content === "string" ? content : "";
  const trimmedStart = source.trimStart();
  if (!trimmedStart.startsWith(")]}'")) {
    return source;
  }

  const prefixIndex = source.indexOf(")]}'");
  const afterPrefix = source.slice(prefixIndex + 4);
  return afterPrefix.replace(/^\s+/, "");
}

function parseGeminiResponseFrames(content) {
  const source = stripGeminiXssiPrefix(content);
  const parsedFrames = [];
  let cursor = 0;

  while (cursor < source.length) {
    while (cursor < source.length && /\s/.test(source[cursor])) {
      cursor += 1;
    }

    if (cursor >= source.length) {
      break;
    }

    const match = /^(\d+)\n/.exec(source.slice(cursor));
    if (!match) {
      break;
    }

    const length = Number.parseInt(match[1], 10);
    if (!Number.isFinite(length) || length <= 0) {
      break;
    }

    const start = cursor + match[1].length;
    const end = start + length;
    if (end > source.length) {
      break;
    }

    const chunk = source.slice(start, end).trim();
    cursor = end;

    if (!chunk) {
      continue;
    }

    try {
      const parsed = JSON.parse(chunk);
      if (Array.isArray(parsed)) {
        parsedFrames.push(...parsed);
      } else {
        parsedFrames.push(parsed);
      }
    } catch {
      // Ignore malformed or partial frames and keep the raw remainder.
    }
  }

  return {
    parts: parsedFrames,
    rest: source.slice(cursor),
  };
}

function extractGeminiCandidateText(candidateData) {
  const directText = getNestedValue(candidateData, [1, 0], "");
  if (typeof directText === "string" && directText.trim()) {
    return directText;
  }

  function isLikelyGeminiContentString(value) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) {
      return false;
    }
    if (/^(?:c|r|rc)_[A-Za-z0-9_-]+$/u.test(text)) {
      return false;
    }
    if (/^(?:und|zh|zh-cn|en|en-us|TW)$/iu.test(text)) {
      return false;
    }
    if (/^(?:https?:)?\/\//iu.test(text)) {
      return false;
    }
    if (/^[A-Z0-9_-]{16,}$/u.test(text)) {
      return false;
    }
    if (/^[A-Za-z0-9_.:-]{12,}$/u.test(text) && !/[\u3400-\u9FFF]/u.test(text)) {
      return false;
    }
    if (/^[\d\s.,:;!?()[\]{}\-_/]+$/u.test(text)) {
      return false;
    }
    return /[\n\r\t ]/u.test(text)
      || /[\u3400-\u9FFF]/u.test(text)
      || /[`*#>|]/u.test(text);
  }

  function collectGeminiContentStrings(value, depth = 0, results = []) {
    if (depth > 7 || value == null) {
      return results;
    }

    if (typeof value === "string") {
      if (isLikelyGeminiContentString(value)) {
        results.push(value.trim());
      }
      return results;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        collectGeminiContentStrings(item, depth + 1, results);
      }
      return results;
    }

    if (typeof value === "object") {
      for (const nestedValue of Object.values(value)) {
        collectGeminiContentStrings(nestedValue, depth + 1, results);
      }
    }

    return results;
  }

  const orderedUnique = [];
  const seen = new Set();
  for (const item of collectGeminiContentStrings(candidateData)) {
    if (!item || seen.has(item)) {
      continue;
    }
    seen.add(item);
    orderedUnique.push(item);
  }

  if (orderedUnique.length === 0) {
    return "";
  }

  const compact = orderedUnique.filter((item, index) => !orderedUnique.some((other, otherIndex) => (
    otherIndex !== index
    && other.length >= item.length
    && other.includes(item)
  )));

  if (compact.length === 1) {
    return compact[0];
  }

  return compact.join("\n\n");
}

function createGeminiDisplayName(payload = {}) {
  const selectedModel = typeof payload.selectedModel === "string"
    ? payload.selectedModel.trim()
    : "";
  return selectedModel || payload.displayName || "gemini-web";
}

function summarizeGeminiPart(part, baseMetadata = null) {
  const nextMetadata = createGeminiMetadata(baseMetadata);
  const errorCode = Number(getNestedValue(part, [5, 2, 0, 1, 0], 0)) || null;
  const innerJsonStr = getNestedValue(part, [2], null);

  if (typeof innerJsonStr !== "string" || !innerJsonStr) {
    return {
      errorCode,
      metadata: nextMetadata,
      conversationId: nextMetadata[0] || null,
      replyId: nextMetadata[1] || null,
      candidateId: nextMetadata[2] || null,
      candidates: [],
      raw: null,
    };
  }

  try {
    const raw = JSON.parse(innerJsonStr);
    const metadataPatch = getNestedValue(raw, [1], null);
    const mergedMetadata = mergeGeminiMetadata(nextMetadata, metadataPatch);
    const contextStr = getNestedValue(raw, [25], null);
    const metadataWithContext = typeof contextStr === "string" && contextStr
      ? mergeGeminiMetadata(mergedMetadata, [null, null, null, null, null, null, null, null, null, contextStr])
      : mergedMetadata;
    const candidates = Array.isArray(getNestedValue(raw, [4], []))
      ? getNestedValue(raw, [4], [])
      : [];

    return {
      errorCode,
      metadata: metadataWithContext,
      conversationId: metadataWithContext[0] || null,
      replyId: metadataWithContext[1] || null,
      candidateId: getNestedValue(candidates, [0, 0], metadataWithContext[2] || null),
      candidates,
      raw,
    };
  } catch {
    return {
      errorCode,
      metadata: nextMetadata,
      conversationId: nextMetadata[0] || null,
      replyId: nextMetadata[1] || null,
      candidateId: nextMetadata[2] || null,
      candidates: [],
      raw: null,
    };
  }
}

function extractGeminiStateFromPreview(bodyPreview, baseMetadata = null) {
  const parsed = parseGeminiResponseFrames(typeof bodyPreview === "string" ? bodyPreview : "");
  let metadata = createGeminiMetadata(baseMetadata);
  let conversationId = metadata[0] || null;
  let replyId = metadata[1] || null;
  let candidateId = metadata[2] || null;
  let errorCode = null;

  for (const part of parsed.parts) {
    const summary = summarizeGeminiPart(part, metadata);
    metadata = summary.metadata;
    conversationId = summary.conversationId || conversationId;
    replyId = summary.replyId || replyId;
    candidateId = summary.candidateId || candidateId;
    errorCode = summary.errorCode || errorCode;
  }

  return {
    metadata,
    conversationId,
    replyId,
    candidateId,
    errorCode,
  };
}

module.exports = {
  GEMINI_BATCH_EXECUTE_PATH,
  GEMINI_DEFAULT_METADATA,
  GEMINI_MODEL_HEADER_KEY,
  GEMINI_STREAM_GENERATE_PATH,
  createGeminiDisplayName,
  createGeminiMetadata,
  extractGeminiCandidateText,
  extractGeminiConversationIdFromPageUrl,
  extractGeminiStateFromPreview,
  getNestedValue,
  mergeGeminiMetadata,
  normalizeGeminiConversationId,
  normalizeGeminiUrl,
  parseGeminiResponseFrames,
  stripGeminiXssiPrefix,
  summarizeGeminiPart,
};

const fs = require("fs");
const path = require("path");
const {
  extractGeminiCandidateText,
  getNestedValue,
  parseGeminiResponseFrames,
  summarizeGeminiPart,
} = require("./common/geminiProtocol");

const GEMINI_CURRENT_MODEL_ID = "gemini-current";

function normalizeText(value) {
  return typeof value === "string" ? value : "";
}

function isLikelyContentKey(key) {
  return /content|text|delta|response|answer|output|generated|reasoning/i.test(String(key || ""));
}

function isIgnoredContentKey(key) {
  return /prompt|session|message_id|parent|chat_session|search_enabled|thinking_enabled|ref_file|role|model|type|id|created|finish/i.test(
    String(key || "")
  );
}

function collectContentCandidates(value, depth = 0) {
  if (depth > 6 || value == null) {
    return [];
  }

  if (typeof value === "string") {
    return value ? [value] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectContentCandidates(item, depth + 1));
  }

  if (typeof value !== "object") {
    return [];
  }

  const preferredOrder = [
    "content",
    "text",
    "delta",
    "message",
    "response",
    "answer",
    "output_text",
    "output",
    "generated_text",
  ];
  const reasoningOrder = [
    "reasoning_content",
    "reasoning",
  ];

  const primary = [];
  for (const key of preferredOrder) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      primary.push(...collectContentCandidates(value[key], depth + 1));
    }
  }
  if (primary.length > 0) {
    return primary;
  }

  const reasoning = [];
  for (const key of reasoningOrder) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      reasoning.push(...collectContentCandidates(value[key], depth + 1));
    }
  }
  if (reasoning.length > 0) {
    return reasoning;
  }

  const fallback = [];
  for (const [key, nestedValue] of Object.entries(value)) {
    if (!isLikelyContentKey(key) || isIgnoredContentKey(key)) {
      continue;
    }
    fallback.push(...collectContentCandidates(nestedValue, depth + 1));
  }
  return fallback;
}

function mergeContentDelta(fullContent, nextContent) {
  const candidate = normalizeText(nextContent);
  if (!candidate) {
    return "";
  }

  if (!fullContent) {
    return candidate;
  }

  if (candidate === fullContent) {
    return "";
  }

  if (candidate.startsWith(fullContent)) {
    return candidate.slice(fullContent.length);
  }

  if (fullContent.endsWith(candidate)) {
    return "";
  }

  const overlap = Math.min(fullContent.length, candidate.length);
  for (let size = overlap; size > 0; size -= 1) {
    if (fullContent.endsWith(candidate.slice(0, size))) {
      return candidate.slice(size);
    }
  }

  const embeddedIndex = candidate.indexOf(fullContent);
  if (embeddedIndex !== -1) {
    return candidate.slice(embeddedIndex + fullContent.length);
  }

  if (fullContent.includes(candidate)) {
    return "";
  }

  return candidate;
}

function extractStructuredUpstreamError(data, model) {
  if (model !== "deepseek-current" || !data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }

  const code = Number(data.code);
  const message = normalizeText(data.msg || data.message);
  if (!code || !message) {
    return null;
  }

  if (/INVALID_POW_RESPONSE/i.test(message)) {
    return {
      message: "DeepSeek rejected the replayed request because the current PoW challenge response is missing or stale. Send one manual message in that same DeepSeek chat window, then retry so the bridge can capture the full live request chain.",
      status: 409,
      type: "deepseek_pow_required",
    };
  }

  return {
    message,
    status: 500,
    type: "deepseek_upstream_error",
  };
}

class ResponseProcessor {
  constructor({ res, requestId, model, stream, onGeminiStateUpdate = null }) {
    this.res = res;
    this.requestId = requestId;
    this.model = model;
    this.stream = stream === true;
    this.buffer = "";
    this.fullContent = "";
    this.done = false;
    this.debugSamples = [];
    this.deepSeekFragmentType = null;
    this.onGeminiStateUpdate = typeof onGeminiStateUpdate === "function" ? onGeminiStateUpdate : null;
    this.geminiPrimaryCandidateId = null;
    this.geminiCandidateTexts = new Map();
    this.geminiShouldFinish = false;
    this.geminiSawResponseFrame = false;

    if (this.stream && this.res && !this.res.headersSent) {
      this.res.setHeader("Content-Type", "text/event-stream");
      this.res.setHeader("Cache-Control", "no-cache");
      this.res.setHeader("Connection", "keep-alive");
      if (typeof this.res.flushHeaders === "function") {
        this.res.flushHeaders();
      }
    }
  }

  processChunk(chunk) {
    if (this.done) {
      return;
    }

    if (typeof chunk === "object" && chunk?.error) {
      this.handleError(chunk.error);
      return;
    }

    if (chunk === "[DONE]") {
      this.flushBuffer();
      this.finish();
      return;
    }

    if (typeof chunk !== "string") {
      return;
    }

    if (this.model === GEMINI_CURRENT_MODEL_ID) {
      this.processGeminiChunk(chunk);
      return;
    }

    this.buffer += String(chunk).replace(/\r\n/g, "\n");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";

    for (const line of lines) {
      this.parseLine(line);
    }
  }

  parseLine(line) {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    this.recordDebugSample(trimmed);

    if (trimmed.startsWith("data: ")) {
      const dataStr = trimmed.slice(6);
      if (dataStr === "[DONE]") {
        this.finish();
        return;
      }

      try {
        const data = JSON.parse(dataStr);
        const structuredError = extractStructuredUpstreamError(data, this.model);
        if (structuredError) {
          this.handleError(structuredError);
          return;
        }
        this.sendDelta(data);
      } catch {
        this.sendDelta(dataStr);
      }
      return;
    }

    if (trimmed.startsWith("a0:")) {
      try {
        const content = JSON.parse(trimmed.slice(3));
        this.sendDelta(content);
      } catch {
        // Ignore malformed chunks.
      }
      return;
    }

    if (trimmed.startsWith("a2:") || trimmed.startsWith("b2:")) {
      try {
        const data = JSON.parse(trimmed.slice(3));
        if (Array.isArray(data)) {
          for (const item of data) {
            if (item?.type === "image" && item.image) {
              this.sendDelta(`\n![Generated Image](${item.image})\n`);
            }
          }
        }
      } catch {
        // Ignore malformed image chunks.
      }
      return;
    }

    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const data = JSON.parse(trimmed);
        const structuredError = extractStructuredUpstreamError(data, this.model);
        if (structuredError) {
          this.handleError(structuredError);
          return;
        }
        this.sendDelta(data);
      } catch {
        // Ignore malformed raw JSON chunks.
      }
    }
  }

  processGeminiChunk(chunk) {
    this.buffer += String(chunk);
    const parsed = parseGeminiResponseFrames(this.buffer);
    this.buffer = parsed.rest;
    this.geminiShouldFinish = false;
    if (parsed.parts.length > 0) {
      this.geminiSawResponseFrame = true;
    }

    for (const part of parsed.parts) {
      this.parseGeminiPart(part);
      if (this.done) {
        return;
      }
    }

    if (this.geminiShouldFinish) {
      this.finish();
    }
  }

  parseGeminiPart(part) {
    if (!part || typeof part !== "object") {
      return;
    }

    this.recordDebugSample(JSON.stringify(part).slice(0, 1000));

    const summary = summarizeGeminiPart(part);
    if (summary.errorCode) {
      this.handleError(this.#mapGeminiError(summary.errorCode));
      return;
    }

    if (summary.metadata && this.onGeminiStateUpdate) {
      this.onGeminiStateUpdate({
        conversationId: summary.conversationId,
        replyId: summary.replyId,
        candidateId: summary.candidateId,
        metadata: summary.metadata,
      });
    }

    const candidatePool = Array.isArray(summary.candidates) ? summary.candidates : [];
    const candidateInfos = candidatePool.map((candidate, index) => {
      const rcid = getNestedValue(candidate, [0], null) || `candidate-${index}`;
      const text = extractGeminiCandidateText(candidate);
      const indicator = Number(getNestedValue(candidate, [8, 0], NaN));
      return {
        candidate,
        rcid,
        text,
        indicator: Number.isFinite(indicator) ? indicator : null,
      };
    });
    const preferredCandidate = (
      candidateInfos.find((entry) => entry.rcid === this.geminiPrimaryCandidateId && entry.text)
      || candidateInfos.find((entry) => entry.text)
      || candidateInfos.find((entry) => entry.rcid === this.geminiPrimaryCandidateId)
      || candidateInfos[0]
      || null
    );

    if (!preferredCandidate) {
      return;
    }

    const currentPrimaryCandidate = this.geminiPrimaryCandidateId
      ? candidateInfos.find((entry) => entry.rcid === this.geminiPrimaryCandidateId) || null
      : null;
    const currentPrimaryLength = Array.from(currentPrimaryCandidate?.text || "").length;
    const preferredCandidateLength = Array.from(preferredCandidate.text || "").length;
    const shouldPromotePrimaryCandidate = (
      !this.geminiPrimaryCandidateId
      || !currentPrimaryCandidate
      || (!currentPrimaryCandidate.text && preferredCandidate.text)
      || (
        preferredCandidate.rcid !== this.geminiPrimaryCandidateId
        && preferredCandidate.text
        && preferredCandidateLength > currentPrimaryLength
        && preferredCandidate.indicator === 2
      )
    );

    if (shouldPromotePrimaryCandidate) {
      this.geminiPrimaryCandidateId = preferredCandidate.rcid;
    }

    const activeCandidate = candidateInfos.find((entry) => entry.rcid === this.geminiPrimaryCandidateId)
      || preferredCandidate;
    const nextText = activeCandidate.text;
    const isFinalCandidate = activeCandidate.indicator === 2;
    if (!nextText) {
      if (isFinalCandidate && this.fullContent) {
        this.geminiShouldFinish = true;
      }
      return;
    }

    const previousText = this.geminiCandidateTexts.get(activeCandidate.rcid) || "";
    const delta = this.#computeGeminiDelta(previousText, nextText, isFinalCandidate);

    this.geminiCandidateTexts.set(activeCandidate.rcid, nextText);
    if (delta) {
      this.pushDelta(delta, nextText);
    } else {
      this.fullContent = nextText;
    }

    if (isFinalCandidate && this.fullContent) {
      this.geminiShouldFinish = true;
    }
  }

  sendDelta(data) {
    let content = "";
    if (typeof data === "string") {
      content = data;
    } else if (this.model === "deepseek-current") {
      content = this.extractDeepSeekContent(data);
    } else {
      const candidates = collectContentCandidates(data)
        .map((item) => normalizeText(item))
        .filter(Boolean);
      content = candidates.join("");
      if (!content) {
        this.recordDebugSample(JSON.stringify(data).slice(0, 1000));
      }
    }

    const delta = mergeContentDelta(this.fullContent, content);
    if (!delta) {
      return;
    }

    this.pushDelta(delta);
  }

  pushDelta(delta, fullContentOverride = null) {
    if (!delta) {
      return;
    }

    if (typeof fullContentOverride === "string") {
      this.fullContent = fullContentOverride;
    } else {
      this.fullContent += delta;
    }

    if (this.stream) {
      this.writeSSE({
        id: this.requestId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: this.model,
        choices: [
          {
            index: 0,
            delta: { content: delta },
            finish_reason: null,
          },
        ],
      });
    }
  }

  handleError(error) {
    if (this.done) {
      return;
    }

    const normalizedError = typeof error === "object" && error
      ? error
      : { message: String(error) };
    const statusCode = Number(normalizedError.status) || 500;
    const payload = {
      error: {
        message: String(normalizedError.message || error),
        type: normalizedError.type || "server_error",
        code: statusCode,
      },
    };

    if (this.res && !this.res.writableEnded) {
      if (this.stream) {
        this.res.write(`data: ${JSON.stringify(payload)}\n\n`);
        this.res.end();
      } else {
        this.res.status(statusCode).json(payload);
      }
    }

    this.done = true;
  }

  finish() {
    if (this.done) {
      return;
    }

    this.flushBuffer();
    this.flushProviderDebug();

    if (this.model === GEMINI_CURRENT_MODEL_ID && !String(this.fullContent || "").trim()) {
      this.handleError({
        message: "Gemini returned an empty reply for this request. The bridge has no usable text to continue with, so please retry.",
        status: 502,
        type: "gemini_empty_response",
      });
      return;
    }

    if (this.res && !this.res.writableEnded) {
      if (this.stream) {
        this.writeSSE({
          id: this.requestId,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: this.model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: "stop",
            },
          ],
        });
        this.res.write("data: [DONE]\n\n");
        this.res.end();
      } else {
        this.res.json({
          id: this.requestId,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: this.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: this.fullContent,
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 0,
            completion_tokens: this.fullContent.length,
            total_tokens: this.fullContent.length,
          },
        });
      }
    }

    this.done = true;
  }

  canIdleFinishWithoutContent() {
    return this.model === GEMINI_CURRENT_MODEL_ID && this.geminiSawResponseFrame === true;
  }

  writeSSE(data) {
    if (this.res && !this.res.writableEnded) {
      this.res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
  }

  flushBuffer() {
    if (this.model === GEMINI_CURRENT_MODEL_ID) {
      const parsed = parseGeminiResponseFrames(this.buffer);
      this.buffer = "";
      for (const part of parsed.parts) {
        this.parseGeminiPart(part);
      }
      return;
    }

    const pending = this.buffer.trim();
    this.buffer = "";
    if (pending) {
      this.parseLine(pending);
    }
  }

  recordDebugSample(value) {
    const sample = normalizeText(value);
    if (!sample) {
      return;
    }
    if (this.debugSamples.length >= 40) {
      return;
    }
    this.debugSamples.push(sample.slice(0, 1000));
  }

  flushProviderDebug() {
    if (this.model !== "deepseek-current" && this.model !== GEMINI_CURRENT_MODEL_ID) {
      return;
    }

    try {
      const outputPath = path.join(
        process.cwd(),
        "data",
        this.model === GEMINI_CURRENT_MODEL_ID ? "gemini_stream_debug.log" : "deepseek_stream_debug.log"
      );
      const payload = [
        `captured_at=${new Date().toISOString()}`,
        `request_id=${this.requestId}`,
        `model=${this.model}`,
        `content_length=${this.fullContent.length}`,
        `content_preview=${JSON.stringify(this.fullContent.slice(0, 500))}`,
        ...this.debugSamples.map((sample, index) => `sample_${index + 1}=${sample}`),
        "",
      ].join("\n");
      fs.appendFileSync(outputPath, payload);
    } catch {
      // Best effort debug only.
    }
  }

  #computeGeminiDelta(previousText, nextText, isFinal) {
    if (!nextText) {
      return "";
    }

    if (!previousText) {
      return nextText;
    }

    if (nextText === previousText) {
      return "";
    }

    if (nextText.startsWith(previousText)) {
      return nextText.slice(previousText.length);
    }

    if (!isFinal && previousText.length > 0) {
      const overlap = Math.min(previousText.length, nextText.length);
      for (let size = overlap; size > 0; size -= 1) {
        if (previousText.endsWith(nextText.slice(0, size))) {
          return nextText.slice(size);
        }
      }
    }

    return nextText;
  }

  #mapGeminiError(errorCode) {
    switch (Number(errorCode)) {
      case 1037:
        return {
          message: "Gemini reported that the current model or account has hit a usage limit. Wait a bit or switch to a lighter Gemini mode in the webpage, then retry.",
          status: 429,
          type: "gemini_usage_limit_exceeded",
        };
      case 1050:
      case 1052:
        return {
          message: "Gemini rejected the replayed request because the captured model or conversation state no longer matches the current chat. Send one manual message in that same Gemini chat, then retry.",
          status: 409,
          type: "gemini_request_template_invalid",
        };
      case 1060:
        return {
          message: "Gemini temporarily blocked this request from the current browser session or network. Refresh the page, wait a bit, or try again from a different network.",
          status: 409,
          type: "gemini_access_blocked",
        };
      default:
        return {
          message: `Gemini returned an upstream error (${errorCode}).`,
          status: 500,
          type: "gemini_upstream_error",
        };
    }
  }

  extractDeepSeekContent(data) {
    if (!data || typeof data !== "object") {
      if (typeof data === "string" && this.deepSeekFragmentType === "RESPONSE") {
        return data;
      }
      return "";
    }

    if (typeof data.p === "string") {
      if (/response\/fragments(?:\/-1|\/\d+)?\/type$/i.test(data.p)) {
        const nextType = normalizeText(data.v).toUpperCase();
        if (nextType) {
          this.deepSeekFragmentType = nextType;
        }
        return "";
      }

      if (data.p === "response/fragments" && Array.isArray(data.v)) {
        return data.v
          .map((fragment) => {
            const type = normalizeText(fragment?.type).toUpperCase();
            if (type) {
              this.deepSeekFragmentType = type;
            }
            if (type === "RESPONSE" && typeof fragment?.content === "string") {
              return fragment.content;
            }
            return "";
          })
          .filter(Boolean)
          .join("");
      }

      if (/response\/fragments(?:\/-1)?\/content$/i.test(data.p)) {
        return this.deepSeekFragmentType === "RESPONSE" && typeof data.v === "string"
          ? data.v
          : "";
      }

      return "";
    }

    if (data.v?.response && Array.isArray(data.v.response.fragments)) {
      return data.v.response.fragments
        .map((fragment) => {
          const type = normalizeText(fragment?.type).toUpperCase();
          if (type) {
            this.deepSeekFragmentType = type;
          }
          if (type === "RESPONSE" && typeof fragment?.content === "string") {
            return fragment.content;
          }
          return "";
        })
        .filter(Boolean)
        .join("");
    }

    if (typeof data.v === "string") {
      return this.deepSeekFragmentType === "RESPONSE" ? data.v : "";
    }

    return "";
  }
}

module.exports = {
  ResponseProcessor,
};

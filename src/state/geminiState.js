const fs = require("fs");
const path = require("path");

const {
  GEMINI_DEFAULT_METADATA,
  createGeminiDisplayName,
  createGeminiMetadata,
  extractGeminiConversationIdFromPageUrl,
  mergeGeminiMetadata,
  normalizeGeminiConversationId,
  normalizeGeminiUrl,
} = require("../common/geminiProtocol");

function sanitizeHeaders(headers = {}) {
  const next = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (!key || value == null || value === "") {
      continue;
    }

    if (/^cookie$/i.test(key)) {
      continue;
    }

    next[key] = value;
  }
  return next;
}

function cloneRequestPayload(requestPayload) {
  return Array.isArray(requestPayload)
    ? JSON.parse(JSON.stringify(requestPayload))
    : null;
}

function sanitizeRequestPayload(requestPayload) {
  const next = cloneRequestPayload(requestPayload);
  if (!Array.isArray(next)) {
    return null;
  }

  const messageContent = Array.isArray(next[0]) ? [...next[0]] : [];
  messageContent[3] = null;
  next[0] = messageContent;
  if (Array.isArray(next[2])) {
    next[2] = createGeminiMetadata(next[2]);
  }
  return next;
}

function hasOwn(payload, key) {
  return Boolean(payload) && Object.prototype.hasOwnProperty.call(payload, key);
}

function normalizeTemplate(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const normalizedUrl = normalizeGeminiUrl(payload.url);
  const requestPayload = sanitizeRequestPayload(payload.requestPayload);
  const metadata = createGeminiMetadata(
    payload.metadata
    || (Array.isArray(requestPayload?.[2]) ? requestPayload[2] : null)
    || GEMINI_DEFAULT_METADATA
  );
  const conversationId =
    normalizeGeminiConversationId(payload.conversationId)
    || metadata[0]
    || extractGeminiConversationIdFromPageUrl(payload.pageUrl || null)
    || extractGeminiConversationIdFromPageUrl(normalizedUrl)
    || null;

  if (!conversationId) {
    metadata[0] = "";
    metadata[1] = "";
    metadata[2] = "";
  } else {
    metadata[0] = conversationId;
  }

  return {
    type: payload.type || "followup",
    url: normalizedUrl,
    headers: sanitizeHeaders(payload.headers || {}),
    formData: { ...(payload.formData || {}) },
    requestPayload,
    source: payload.source || "observed_browser",
    pageUrl: payload.pageUrl || null,
    conversationId,
    replyId: payload.replyId || metadata[1] || null,
    candidateId: payload.candidateId || metadata[2] || null,
    metadata,
    displayName: payload.displayName || createGeminiDisplayName(payload),
    selectedModel: payload.selectedModel || null,
    capturedAt: payload.capturedAt || new Date().toISOString(),
  };
}

function isTrackableTemplate(template) {
  if (!template?.url || !template?.requestPayload || !template?.formData) {
    return false;
  }

  if (!template.url.includes("/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate")) {
    return false;
  }

  if (!Array.isArray(template.requestPayload)) {
    return false;
  }

  return typeof template.formData.at === "string" && template.formData.at.length > 0;
}

class GeminiState {
  constructor(config) {
    this.config = config;
    this.statePath = path.join(this.config.projectRoot, "data", "gemini_state.json");
    this.state = {
      current: null,
      requestTemplate: null,
      requestTemplatesByConversationId: {},
      updatedAt: null,
      lastTemplateClearReason: null,
    };
  }

  load() {
    if (fs.existsSync(this.statePath)) {
      const loadedState = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      this.state = {
        current: loadedState?.current
          ? {
            ...loadedState.current,
            metadata: createGeminiMetadata(loadedState.current.metadata || GEMINI_DEFAULT_METADATA),
          }
          : null,
        requestTemplate: isTrackableTemplate(normalizeTemplate(loadedState?.requestTemplate))
          ? normalizeTemplate(loadedState.requestTemplate)
          : null,
        requestTemplatesByConversationId: this.#normalizeTemplateMap(
          loadedState?.requestTemplatesByConversationId
        ),
        updatedAt: loadedState?.updatedAt || null,
        lastTemplateClearReason: loadedState?.lastTemplateClearReason || null,
      };
      this.persist();
      return;
    }

    this.persist();
  }

  setCurrent(payload = {}) {
    const metadata = createGeminiMetadata(payload.metadata || this.state.current?.metadata || GEMINI_DEFAULT_METADATA);
    const explicitConversationSignal =
      hasOwn(payload, "conversationId")
      || hasOwn(payload, "url");
    const resolvedConversationId =
      normalizeGeminiConversationId(payload.conversationId)
      || (hasOwn(payload, "conversationId") ? null : metadata[0])
      || extractGeminiConversationIdFromPageUrl(payload.url || null)
      || null;
    const conversationId = explicitConversationSignal
      ? resolvedConversationId
      : resolvedConversationId || this.state.current?.conversationId || null;
    const sameConversation = Boolean(
      conversationId
      && this.state.current?.conversationId
      && conversationId === this.state.current.conversationId
    );
    const replyId =
      payload.replyId
      || ((explicitConversationSignal && !sameConversation) ? null : metadata[1])
      || ((explicitConversationSignal && !sameConversation) ? null : this.state.current?.replyId)
      || null;
    const candidateId =
      payload.candidateId
      || ((explicitConversationSignal && !sameConversation) ? null : metadata[2])
      || ((explicitConversationSignal && !sameConversation) ? null : this.state.current?.candidateId)
      || null;
    metadata[0] = conversationId || "";
    metadata[1] = replyId || "";
    metadata[2] = candidateId || "";
    const shouldClearCurrentTemplate =
      explicitConversationSignal
      && !conversationId
      && this.state.requestTemplate?.conversationId;

    this.state = {
      ...this.state,
      current: {
        displayName: payload.displayName || createGeminiDisplayName(payload),
        selectedModel: payload.selectedModel || this.state.current?.selectedModel || null,
        conversationId,
        replyId,
        candidateId,
        metadata,
        source: payload.source || "observed_browser",
        url: payload.url || this.state.current?.url || null,
      },
      requestTemplate: shouldClearCurrentTemplate ? null : this.state.requestTemplate,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return this.state.current;
  }

  setRequestTemplate(payload = {}) {
    const normalizedTemplate = normalizeTemplate(payload);
    const nextTemplateMap = {
      ...(this.state.requestTemplatesByConversationId || {}),
    };
    const hasTemplateUpdate = Boolean(normalizedTemplate);

    if (isTrackableTemplate(normalizedTemplate) && normalizedTemplate?.conversationId) {
      nextTemplateMap[normalizedTemplate.conversationId] = normalizedTemplate;
    }

    const currentMetadata = createGeminiMetadata(
      normalizedTemplate?.metadata
      || this.state.current?.metadata
      || GEMINI_DEFAULT_METADATA
    );
    const currentConversationId = hasTemplateUpdate
      ? (normalizedTemplate?.conversationId || null)
      : (this.state.current?.conversationId || null);
    const currentReplyId = hasTemplateUpdate
      ? (normalizedTemplate?.replyId || null)
      : (this.state.current?.replyId || null);
    const currentCandidateId = hasTemplateUpdate
      ? (normalizedTemplate?.candidateId || null)
      : (this.state.current?.candidateId || null);
    currentMetadata[0] = currentConversationId || "";
    currentMetadata[1] = currentReplyId || "";
    currentMetadata[2] = currentCandidateId || "";

    this.state = {
      ...this.state,
      current: {
        displayName: normalizedTemplate?.displayName || this.state.current?.displayName || "gemini-web",
        selectedModel: normalizedTemplate?.selectedModel || this.state.current?.selectedModel || null,
        conversationId: currentConversationId,
        replyId: currentReplyId,
        candidateId: currentCandidateId,
        metadata: currentMetadata,
        source: normalizedTemplate?.source || this.state.current?.source || "observed_browser",
        url: normalizedTemplate?.pageUrl || this.state.current?.url || null,
      },
      requestTemplate: isTrackableTemplate(normalizedTemplate) ? normalizedTemplate : this.state.requestTemplate,
      requestTemplatesByConversationId: nextTemplateMap,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return this.state.requestTemplate;
  }

  updateConversationState(payload = {}) {
    const currentTemplate = this.state.requestTemplate;
    const previousConversationId =
      currentTemplate?.conversationId
      || this.state.current?.conversationId
      || null;
    const currentMetadata = createGeminiMetadata(
      payload.baseMetadata
      || currentTemplate?.metadata
      || this.state.current?.metadata
      || GEMINI_DEFAULT_METADATA
    );
    const mergedMetadata = mergeGeminiMetadata(currentMetadata, payload.metadata);
    const conversationId =
      normalizeGeminiConversationId(payload.conversationId)
      || mergedMetadata[0]
      || previousConversationId
      || null;
    const replyId = payload.replyId || mergedMetadata[1] || this.state.current?.replyId || null;
    const candidateId = payload.candidateId || mergedMetadata[2] || this.state.current?.candidateId || null;

    const nextTemplateMap = {
      ...(this.state.requestTemplatesByConversationId || {}),
    };
    let nextCurrentTemplate = currentTemplate;

    if (nextCurrentTemplate && isTrackableTemplate(nextCurrentTemplate)) {
      const nextRequestPayload = cloneRequestPayload(nextCurrentTemplate.requestPayload) || [];
      if (Array.isArray(nextRequestPayload)) {
        nextRequestPayload[2] = mergedMetadata;
      }

      nextCurrentTemplate = {
        ...nextCurrentTemplate,
        conversationId,
        replyId,
        candidateId,
        metadata: mergedMetadata,
        requestPayload: nextRequestPayload,
        pageUrl: payload.url || nextCurrentTemplate.pageUrl || null,
        displayName: payload.displayName || nextCurrentTemplate.displayName,
        selectedModel: payload.selectedModel || nextCurrentTemplate.selectedModel || null,
        capturedAt: new Date().toISOString(),
      };

      if (previousConversationId && previousConversationId !== conversationId) {
        delete nextTemplateMap[previousConversationId];
      }
      if (conversationId) {
        nextTemplateMap[conversationId] = nextCurrentTemplate;
      }
    }

    this.state = {
      ...this.state,
      current: {
        displayName: payload.displayName || this.state.current?.displayName || currentTemplate?.displayName || "gemini-web",
        selectedModel: payload.selectedModel || this.state.current?.selectedModel || currentTemplate?.selectedModel || null,
        conversationId,
        replyId,
        candidateId,
        metadata: mergedMetadata,
        source: payload.source || this.state.current?.source || currentTemplate?.source || "observed_browser",
        url: payload.url || this.state.current?.url || currentTemplate?.pageUrl || null,
      },
      requestTemplate: nextCurrentTemplate,
      requestTemplatesByConversationId: nextTemplateMap,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return this.state.current;
  }

  getCurrent() {
    return this.state.current;
  }

  getRequestTemplate(conversationId = null) {
    const normalizedConversationId = normalizeGeminiConversationId(conversationId);
    if (normalizedConversationId && this.state.requestTemplatesByConversationId?.[normalizedConversationId]) {
      return this.state.requestTemplatesByConversationId[normalizedConversationId];
    }

    if (
      normalizedConversationId
      && this.state.requestTemplate?.conversationId
      && this.state.requestTemplate.conversationId !== normalizedConversationId
    ) {
      return null;
    }

    return this.state.requestTemplate;
  }

  clearRequestTemplate(reason = "manual_clear", conversationId = null) {
    const nextTemplateMap = {
      ...(this.state.requestTemplatesByConversationId || {}),
    };

    if (conversationId) {
      delete nextTemplateMap[conversationId];
    }

    const shouldClearCurrentTemplate = !conversationId
      || this.state.requestTemplate?.conversationId === conversationId
      || !this.state.requestTemplate?.conversationId;

    this.state = {
      ...this.state,
      requestTemplate: shouldClearCurrentTemplate ? null : this.state.requestTemplate,
      requestTemplatesByConversationId: nextTemplateMap,
      updatedAt: new Date().toISOString(),
      lastTemplateClearReason: reason,
    };
    this.persist();
  }

  getState() {
    return {
      ...this.state,
    };
  }

  persist() {
    fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2));
  }

  #normalizeTemplateMap(templateMap) {
    if (!templateMap || typeof templateMap !== "object") {
      return {};
    }

    const normalized = {};
    for (const [conversationId, template] of Object.entries(templateMap)) {
      const normalizedTemplate = normalizeTemplate({
        ...template,
        conversationId: normalizeGeminiConversationId(conversationId),
      });
      if (isTrackableTemplate(normalizedTemplate) && normalizedTemplate?.conversationId) {
        normalized[normalizedTemplate.conversationId] = normalizedTemplate;
      }
    }
    return normalized;
  }
}

module.exports = {
  GeminiState,
  createGeminiMetadata,
  extractGeminiConversationIdFromPageUrl,
  mergeGeminiMetadata,
};

const fs = require("fs");
const path = require("path");

function normalizeUrl(url) {
  if (typeof url !== "string" || !url) {
    return url || null;
  }

  if (url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }

  if (url.startsWith("/")) {
    return `https://chat.deepseek.com${url}`;
  }

  return url;
}

function extractChatSessionIdFromPageUrl(url) {
  if (typeof url !== "string" || !url) {
    return null;
  }

  const match = url.match(/\/a\/chat\/s\/([^/?#]+)/);
  return match ? match[1] : null;
}

function deriveDisplayName(payload = {}) {
  const thinkingEnabled = payload.thinkingEnabled === true;
  const searchEnabled = payload.searchEnabled === true;
  const labels = [];

  if (thinkingEnabled) {
    labels.push("thinking");
  }
  if (searchEnabled) {
    labels.push("search");
  }

  return labels.length > 0
    ? `deepseek-web-${labels.join("-")}`
    : "deepseek-web";
}

function normalizeTemplate(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const normalizedUrl = normalizeUrl(payload.url);
  const body = {
    ...(payload.body || {}),
    // Never persist file references captured from a manual multimodal turn.
    ref_file_ids: [],
  };
  const chatSessionId =
    payload.chatSessionId
    || body.chat_session_id
    || extractChatSessionIdFromPageUrl(payload.pageUrl || null)
    || extractChatSessionIdFromPageUrl(normalizedUrl)
    || null;

  return {
    type: payload.type || "followup",
    url: normalizedUrl,
    body,
    source: payload.source || "observed_browser",
    pageUrl: payload.pageUrl || null,
    chatSessionId,
    displayName: payload.displayName || deriveDisplayName(payload),
    thinkingEnabled: payload.thinkingEnabled === true || body.thinking_enabled === true,
    searchEnabled: payload.searchEnabled === true || body.search_enabled === true,
    capturedAt: payload.capturedAt || new Date().toISOString(),
  };
}

function isTrackableTemplate(template) {
  if (!template?.url || !template?.body) {
    return false;
  }

  if (!template.url.includes("/api/v0/chat/completion")) {
    return false;
  }

  if (!template.chatSessionId || !template.body.chat_session_id) {
    return false;
  }

  return typeof template.body.prompt === "string";
}

function isContinuationReadyTemplate(template) {
  if (!isTrackableTemplate(template)) {
    return false;
  }

  return typeof template.body.parent_message_id === "number";
}

function sanitizeTransientHeaders(headers = {}) {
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
  return Object.keys(next).length > 0 ? next : null;
}

class DeepSeekState {
  constructor(config) {
    this.config = config;
    this.statePath = path.join(this.config.projectRoot, "data", "deepseek_state.json");
    this.state = {
      current: null,
      requestTemplate: null,
      requestTemplatesByChatSessionId: {},
      updatedAt: null,
      lastTemplateClearReason: null,
    };
    this.transientAuthHeaders = null;
  }

  load() {
    if (fs.existsSync(this.statePath)) {
      const loadedState = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      this.state = {
        current: loadedState?.current || null,
        requestTemplate: isTrackableTemplate(normalizeTemplate(loadedState?.requestTemplate))
          ? normalizeTemplate(loadedState.requestTemplate)
          : null,
        requestTemplatesByChatSessionId: this.#normalizeTemplateMap(
          loadedState?.requestTemplatesByChatSessionId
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
    const chatSessionId = payload.chatSessionId || extractChatSessionIdFromPageUrl(payload.url || null);
    const explicitPageSignal =
      Object.prototype.hasOwnProperty.call(payload, "chatSessionId")
      || Object.prototype.hasOwnProperty.call(payload, "url");
    const shouldClearCurrentTemplate =
      explicitPageSignal
      && !chatSessionId
      && this.state.requestTemplate?.chatSessionId;
    this.state = {
      ...this.state,
      current: {
        displayName: payload.displayName || deriveDisplayName(payload),
        chatSessionId: chatSessionId || null,
        thinkingEnabled: payload.thinkingEnabled === true,
        searchEnabled: payload.searchEnabled === true,
        source: payload.source || "observed_browser",
        url: payload.url || null,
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
      ...(this.state.requestTemplatesByChatSessionId || {}),
    };
    const hasTemplateUpdate = Boolean(normalizedTemplate);

    if (isTrackableTemplate(normalizedTemplate) && normalizedTemplate?.chatSessionId) {
      nextTemplateMap[normalizedTemplate.chatSessionId] = normalizedTemplate;
    }

    this.state = {
      ...this.state,
      current: {
        displayName: normalizedTemplate?.displayName || this.state.current?.displayName || "deepseek-web",
        chatSessionId: hasTemplateUpdate
          ? (normalizedTemplate?.chatSessionId || null)
          : (this.state.current?.chatSessionId || null),
        thinkingEnabled: hasTemplateUpdate
          ? normalizedTemplate?.thinkingEnabled === true
          : this.state.current?.thinkingEnabled === true,
        searchEnabled: hasTemplateUpdate
          ? normalizedTemplate?.searchEnabled === true
          : this.state.current?.searchEnabled === true,
        source: normalizedTemplate?.source || this.state.current?.source || "observed_browser",
        url: normalizedTemplate?.pageUrl || this.state.current?.url || null,
      },
      requestTemplate: isTrackableTemplate(normalizedTemplate) ? normalizedTemplate : this.state.requestTemplate,
      requestTemplatesByChatSessionId: nextTemplateMap,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return this.state.requestTemplate;
  }

  setAuthHeaders(headers = {}) {
    this.transientAuthHeaders = sanitizeTransientHeaders(headers);
    return this.transientAuthHeaders;
  }

  getAuthHeaders() {
    return this.transientAuthHeaders ? { ...this.transientAuthHeaders } : null;
  }

  getCurrent() {
    return this.state.current;
  }

  getRequestTemplate(chatSessionId = null) {
    if (chatSessionId && this.state.requestTemplatesByChatSessionId?.[chatSessionId]) {
      return this.state.requestTemplatesByChatSessionId[chatSessionId];
    }

    if (
      chatSessionId
      && this.state.requestTemplate?.chatSessionId
      && this.state.requestTemplate.chatSessionId !== chatSessionId
    ) {
      return null;
    }

    return this.state.requestTemplate;
  }

  bumpParentMessageId(chatSessionId, nextParentMessageId) {
    if (!chatSessionId || !Number.isFinite(Number(nextParentMessageId))) {
      return null;
    }

    const normalizedNextParentMessageId = Number(nextParentMessageId);
    const nextTemplateMap = {
      ...(this.state.requestTemplatesByChatSessionId || {}),
    };

    if (nextTemplateMap[chatSessionId]?.body) {
      nextTemplateMap[chatSessionId] = {
        ...nextTemplateMap[chatSessionId],
        body: {
          ...nextTemplateMap[chatSessionId].body,
          parent_message_id: normalizedNextParentMessageId,
        },
        capturedAt: new Date().toISOString(),
      };
    }

    let nextCurrentTemplate = this.state.requestTemplate;
    if (this.state.requestTemplate?.chatSessionId === chatSessionId && this.state.requestTemplate?.body) {
      nextCurrentTemplate = {
        ...this.state.requestTemplate,
        body: {
          ...this.state.requestTemplate.body,
          parent_message_id: normalizedNextParentMessageId,
        },
        capturedAt: new Date().toISOString(),
      };
    }

    this.state = {
      ...this.state,
      requestTemplate: nextCurrentTemplate,
      requestTemplatesByChatSessionId: nextTemplateMap,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return nextCurrentTemplate;
  }

  clearRequestTemplate(reason = "manual_clear", chatSessionId = null) {
    const nextTemplateMap = {
      ...(this.state.requestTemplatesByChatSessionId || {}),
    };

    if (chatSessionId) {
      delete nextTemplateMap[chatSessionId];
    }

    const shouldClearCurrentTemplate = !chatSessionId
      || this.state.requestTemplate?.chatSessionId === chatSessionId
      || !this.state.requestTemplate?.chatSessionId;

    this.state = {
      ...this.state,
      requestTemplate: shouldClearCurrentTemplate ? null : this.state.requestTemplate,
      requestTemplatesByChatSessionId: nextTemplateMap,
      updatedAt: new Date().toISOString(),
      lastTemplateClearReason: reason,
    };
    this.persist();
  }

  getState() {
    return {
      ...this.state,
      hasTransientAuthHeaders: Boolean(this.transientAuthHeaders),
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
    for (const [chatSessionId, template] of Object.entries(templateMap)) {
      const normalizedTemplate = normalizeTemplate({
        ...template,
        chatSessionId,
      });
      if (isTrackableTemplate(normalizedTemplate) && normalizedTemplate?.chatSessionId) {
        normalized[normalizedTemplate.chatSessionId] = normalizedTemplate;
      }
    }
    return normalized;
  }
}

module.exports = {
  DeepSeekState,
  deriveDisplayName,
  extractChatSessionIdFromPageUrl,
};

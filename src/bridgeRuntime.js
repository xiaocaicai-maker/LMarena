const fs = require("fs");
const path = require("path");
const { requestId } = require("./utils");
const { ResponseProcessor } = require("./responseProcessor");
const { buildDeepSeekChatRequest } = require("./deepseekRequestBuilder");
const { DeepSeekState, extractChatSessionIdFromPageUrl } = require("./state/deepseekState");
const { buildGeminiChatRequest } = require("./geminiRequestBuilder");
const { GeminiState } = require("./state/geminiState");
const {
  createGeminiDisplayName,
  createGeminiMetadata,
  extractGeminiConversationIdFromPageUrl,
  extractGeminiStateFromPreview,
  normalizeGeminiConversationId,
} = require("./common/geminiProtocol");

const DEEPSEEK_CURRENT_MODEL_ID = "deepseek-current";
const GEMINI_CURRENT_MODEL_ID = "gemini-current";
const STREAM_IDLE_FINISH_MS = Number(process.env.ARENA_BRIDGE_STREAM_IDLE_FINISH_MS || 15000);

function extractDeepSeekResponseMessageId(bodyPreview) {
  if (typeof bodyPreview !== "string" || !bodyPreview) {
    return null;
  }

  const lines = bodyPreview.replace(/\r\n/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data: ")) {
      continue;
    }

    const dataStr = line.slice(6);
    try {
      const data = JSON.parse(dataStr);
      if (Number.isFinite(Number(data?.response_message_id))) {
        return Number(data.response_message_id);
      }

      if (Number.isFinite(Number(data?.v?.response?.message_id))) {
        return Number(data.v.response.message_id);
      }
    } catch {
      // Ignore non-JSON SSE data rows.
    }
  }

  return null;
}

function resolveDeepSeekChatSessionIdForRequest(existingSession, pageContext, deepSeekCurrent, requestTemplate) {
  if (existingSession?.conversationId) {
    return existingSession.conversationId;
  }

  if (pageContext) {
    return pageContext.conversationId || null;
  }

  if (deepSeekCurrent?.chatSessionId) {
    return deepSeekCurrent.chatSessionId;
  }

  return requestTemplate?.chatSessionId || extractChatSessionIdFromPageUrl(deepSeekCurrent?.url || null);
}

function resolveGeminiConversationIdForRequest(existingSession, pageContext, geminiCurrent, requestTemplate) {
  if (existingSession?.conversationId) {
    return normalizeGeminiConversationId(existingSession.conversationId);
  }

  if (pageContext) {
    return normalizeGeminiConversationId(pageContext.conversationId) || null;
  }

  if (geminiCurrent?.conversationId) {
    return normalizeGeminiConversationId(geminiCurrent.conversationId);
  }

  return normalizeGeminiConversationId(requestTemplate?.conversationId)
    || extractGeminiConversationIdFromPageUrl(geminiCurrent?.url || null);
}

class BridgeRuntime {
  constructor({ config, clientRegistry }) {
    this.config = config;
    this.clientRegistry = clientRegistry;
    this.deepSeekState = new DeepSeekState(config);
    this.deepSeekState.load();
    this.geminiState = new GeminiState(config);
    this.geminiState.load();
    this.pendingRequests = new Map();
    this.lastDispatchAt = 0;
    this.cooldownUntil = 0;
    this.cooldownReason = null;
    this.sessionState = new Map();
    this.clientPageContext = new Map();
    this.deepSeekTracePath = path.join(this.config.projectRoot, "data", "deepseek_network_trace.jsonl");
    this.deepSeekPowRuntimePath = path.join(this.config.projectRoot, "data", "deepseek_pow_runtime.jsonl");
    this.geminiTracePath = path.join(this.config.projectRoot, "data", "gemini_network_trace.jsonl");
  }

  isSupportedModel(model) {
    return model === DEEPSEEK_CURRENT_MODEL_ID || model === GEMINI_CURRENT_MODEL_ID;
  }

  listDynamicModels() {
    const current = this.deepSeekState.getCurrent();
    const hasConnectedDeepSeekClient = Boolean(
      this.clientRegistry.findConnected((client) => this.#resolveClientProvider(client) === "deepseek")
    );
    const currentGemini = this.geminiState.getCurrent();
    const hasConnectedGeminiClient = Boolean(
      this.clientRegistry.findConnected((client) => this.#resolveClientProvider(client) === "gemini")
    );

    const models = [];

    if (current || hasConnectedDeepSeekClient) {
      models.push({
        id: DEEPSEEK_CURRENT_MODEL_ID,
        object: "model",
        created: 0,
        owned_by: "deepseek",
        metadata: {
          dynamic: true,
          displayName: current?.displayName || "deepseek-web",
          chatSessionId: current?.chatSessionId || null,
          thinkingEnabled: current?.thinkingEnabled === true,
          searchEnabled: current?.searchEnabled === true,
        },
      });
    }

    if (currentGemini || hasConnectedGeminiClient) {
      models.push({
        id: GEMINI_CURRENT_MODEL_ID,
        object: "model",
        created: 0,
        owned_by: "google",
        metadata: {
          dynamic: true,
          displayName: currentGemini?.displayName || "gemini-web",
          conversationId: currentGemini?.conversationId || null,
          selectedModel: currentGemini?.selectedModel || null,
        },
      });
    }

    return models;
  }

  async dispatchChat({ model, messages, stream, res, sessionId }) {
    if (model === DEEPSEEK_CURRENT_MODEL_ID) {
      return this.#dispatchDeepSeekChat({ model, messages, stream, res, sessionId });
    }

    if (model === GEMINI_CURRENT_MODEL_ID) {
      return this.#dispatchGeminiChat({ model, messages, stream, res, sessionId });
    }

    return {
      ok: false,
      status: 404,
      error: {
        message: `Model is not enabled in this build: ${model}`,
        type: "model_not_found",
        code: 404,
      },
    };
  }

  handleClientMessage(clientId, parsedMessage) {
    if (parsedMessage?.request_id && this.pendingRequests.has(parsedMessage.request_id)) {
      const pending = this.pendingRequests.get(parsedMessage.request_id);
      const normalizedError = this.#normalizeUpstreamError(parsedMessage.data, pending);
      if (normalizedError) {
        pending.processor.handleError(normalizedError);
      } else {
        pending.processor.processChunk(parsedMessage.data);
      }

      if (pending.processor.done) {
        this.#clearPendingTimers(pending);
        if (
          pending.provider === "deepseek"
          && !normalizedError
          && Number.isFinite(pending.nextParentMessageId)
        ) {
          this.deepSeekState.bumpParentMessageId(pending.conversationId, pending.nextParentMessageId);
        }
        this.pendingRequests.delete(parsedMessage.request_id);
      } else if (!normalizedError) {
        this.#refreshPendingIdleTimer(parsedMessage.request_id, pending);
      }

      return {
        handled: true,
        type: "request-response",
      };
    }

    if (parsedMessage?.type === "deepseek_request_template") {
      this.deepSeekState.setAuthHeaders(parsedMessage.headers || {});
      const result = this.deepSeekState.setRequestTemplate({
        type: "followup",
        url: parsedMessage.url,
        body: parsedMessage.body,
        pageUrl: parsedMessage.pageUrl || null,
        chatSessionId: parsedMessage.chatSessionId || null,
        displayName: parsedMessage.displayName || "deepseek-web",
        thinkingEnabled: parsedMessage.thinkingEnabled === true,
        searchEnabled: parsedMessage.searchEnabled === true,
        source: "observed_browser",
      });
      return { handled: true, type: "deepseek-request-template", result };
    }

    if (parsedMessage?.type === "gemini_request_template") {
      const result = this.geminiState.setRequestTemplate({
        type: "followup",
        url: parsedMessage.url,
        headers: parsedMessage.headers || {},
        formData: parsedMessage.formData || {},
        requestPayload: parsedMessage.requestPayload || null,
        metadata: parsedMessage.metadata || null,
        pageUrl: parsedMessage.pageUrl || null,
        conversationId: parsedMessage.conversationId || null,
        replyId: parsedMessage.replyId || null,
        candidateId: parsedMessage.candidateId || null,
        displayName: parsedMessage.displayName || createGeminiDisplayName(parsedMessage),
        selectedModel: parsedMessage.selectedModel || null,
        source: "observed_browser",
      });
      return { handled: true, type: "gemini-request-template", result };
    }

    if (parsedMessage?.type === "page_context") {
      const provider = parsedMessage.provider === "gemini" ? "gemini" : "deepseek";
      const pageContext = {
        clientId,
        provider,
        pageUrl: parsedMessage.pageUrl || null,
        conversationId: parsedMessage.conversationId || null,
        isConversationPage: parsedMessage.isConversationPage === true,
        isCleanDirect: parsedMessage.isCleanDirect === true,
        contaminationReason: parsedMessage.contaminationReason || null,
        selectedModel: parsedMessage.selectedModel || null,
        labels: Array.isArray(parsedMessage.labels) ? parsedMessage.labels : [],
        observedAt: new Date().toISOString(),
      };

      this.clientPageContext.set(clientId, pageContext);
      this.clientRegistry.updateMeta(clientId, {
        provider,
        pageContext,
      });
      if (provider === "gemini") {
        this.geminiState.setCurrent({
          displayName: parsedMessage.displayName || createGeminiDisplayName(parsedMessage),
          selectedModel: parsedMessage.selectedModel || null,
          conversationId: pageContext.conversationId,
          metadata: this.geminiState.getCurrent()?.metadata || createGeminiMetadata(),
          source: "observed_browser",
          url: pageContext.pageUrl,
        });
      } else {
        this.deepSeekState.setCurrent({
          displayName: parsedMessage.displayName || "deepseek-web",
          chatSessionId: pageContext.conversationId,
          thinkingEnabled: parsedMessage.thinkingEnabled === true,
          searchEnabled: parsedMessage.searchEnabled === true,
          source: "observed_browser",
          url: pageContext.pageUrl,
        });
      }
      return { handled: true, type: "page-context", pageContext };
    }

    if (parsedMessage?.type === "template_capture_blocked") {
      const chatSessionId = parsedMessage.chatSessionId
        || extractChatSessionIdFromPageUrl(parsedMessage.pageUrl || null);
      this.deepSeekState.clearRequestTemplate(parsedMessage.reason || "template_capture_blocked", chatSessionId);
      return {
        handled: true,
        type: "template-capture-blocked",
        reason: parsedMessage.reason || "template_capture_blocked",
        conversationId: chatSessionId,
      };
    }

    if (parsedMessage?.type === "deepseek_observed_http") {
      const entry = {
        capturedAt: new Date().toISOString(),
        clientId,
        phase: parsedMessage.phase || "unknown",
        pageUrl: parsedMessage.pageUrl || null,
        url: parsedMessage.url || null,
        method: parsedMessage.method || "GET",
        tag: parsedMessage.tag || "deepseek_http",
        status: Number(parsedMessage.status) || null,
        headers: parsedMessage.headers || {},
        body: parsedMessage.body ?? null,
        bodyPreview: parsedMessage.bodyPreview || null,
        contentType: parsedMessage.contentType || null,
        isProxyRequest: parsedMessage.isProxyRequest === true,
      };
      this.#appendDeepSeekTrace(entry);

      if (entry.isProxyRequest !== true && entry.tag === "completion") {
        if (entry.phase === "request" && entry.body && typeof entry.body === "object") {
          this.deepSeekState.setAuthHeaders(entry.headers || {});
          this.deepSeekState.setRequestTemplate({
            type: "followup",
            url: entry.url,
            body: entry.body,
            pageUrl: entry.pageUrl || null,
            chatSessionId: entry.body.chat_session_id || extractChatSessionIdFromPageUrl(entry.pageUrl || null),
            displayName: this.deepSeekState.getCurrent()?.displayName || "deepseek-web",
            thinkingEnabled: entry.body.thinking_enabled === true,
            searchEnabled: entry.body.search_enabled === true,
            source: "observed_browser",
          });
        }

        if (entry.phase === "response") {
          const chatSessionId = extractChatSessionIdFromPageUrl(entry.pageUrl || null);
          const responseMessageId = extractDeepSeekResponseMessageId(entry.bodyPreview || "");
          if (chatSessionId && Number.isFinite(responseMessageId)) {
            this.deepSeekState.bumpParentMessageId(chatSessionId, responseMessageId);
          }
        }
      }

      return { handled: true, type: "deepseek-observed-http", entry };
    }

    if (parsedMessage?.type === "gemini_observed_http") {
      const entry = {
        capturedAt: new Date().toISOString(),
        clientId,
        phase: parsedMessage.phase || "unknown",
        pageUrl: parsedMessage.pageUrl || null,
        url: parsedMessage.url || null,
        method: parsedMessage.method || "GET",
        tag: parsedMessage.tag || "gemini_http",
        status: Number(parsedMessage.status) || null,
        headers: parsedMessage.headers || {},
        body: parsedMessage.body ?? null,
        bodyPreview: parsedMessage.bodyPreview || null,
        contentType: parsedMessage.contentType || null,
        isProxyRequest: parsedMessage.isProxyRequest === true,
      };
      this.#appendGeminiTrace(entry);

      if (entry.isProxyRequest !== true && entry.tag === "stream_generate") {
        if (entry.phase === "request" && entry.body && typeof entry.body === "object") {
          this.geminiState.setRequestTemplate({
            type: "followup",
            url: entry.url,
            headers: entry.headers || {},
            formData: entry.body.formData || {},
            requestPayload: entry.body.requestPayload || null,
            metadata: entry.body.metadata || null,
            pageUrl: entry.pageUrl || null,
            conversationId: entry.body.conversationId || extractGeminiConversationIdFromPageUrl(entry.pageUrl || null),
            replyId: entry.body.replyId || null,
            candidateId: entry.body.candidateId || null,
            displayName: this.geminiState.getCurrent()?.displayName || "gemini-web",
            selectedModel: this.geminiState.getCurrent()?.selectedModel || null,
            source: "observed_browser",
          });
        }

        if (entry.phase === "response") {
          const baseMetadata = this.geminiState.getCurrent()?.metadata || createGeminiMetadata();
          const previewState = extractGeminiStateFromPreview(entry.bodyPreview || "", baseMetadata);
          if (previewState.conversationId || previewState.replyId || previewState.candidateId) {
            this.geminiState.updateConversationState({
              conversationId: previewState.conversationId || null,
              replyId: previewState.replyId || null,
              candidateId: previewState.candidateId || null,
              metadata: previewState.metadata || null,
              displayName: this.geminiState.getCurrent()?.displayName || "gemini-web",
              selectedModel: this.geminiState.getCurrent()?.selectedModel || null,
              url: entry.pageUrl || null,
              source: "observed_browser",
            });
          }
        }
      }

      return { handled: true, type: "gemini-observed-http", entry };
    }

    if (parsedMessage?.type === "deepseek_pow_runtime") {
      const entry = {
        capturedAt: new Date().toISOString(),
        clientId,
        pageUrl: parsedMessage.pageUrl || null,
        stage: parsedMessage.stage || "unknown",
        reason: parsedMessage.reason || null,
        source: parsedMessage.source || null,
        attemptName: parsedMessage.attemptName || null,
        path: parsedMessage.path || null,
        requestUrl: parsedMessage.requestUrl || null,
        found: parsedMessage.found === true,
        stateKeys: Array.isArray(parsedMessage.stateKeys) ? parsedMessage.stateKeys : [],
        functions: Array.isArray(parsedMessage.functions) ? parsedMessage.functions : [],
        notes: parsedMessage.notes || null,
        error: parsedMessage.error || null,
      };
      this.#appendDeepSeekPowRuntime(entry);
      return { handled: true, type: "deepseek-pow-runtime", entry };
    }

    return { handled: false };
  }

  status() {
    return {
      pendingRequests: [...this.pendingRequests.entries()].map(([id, value]) => ({
        id,
        clientId: value.clientId,
        provider: value.provider,
        conversationId: value.conversationId,
        sessionId: value.sessionId,
        model: value.model,
        resolvedModel: value.resolvedModel,
        createdAt: value.createdAt,
      })),
      rateLimit: {
        maxConcurrentRequests: this.config.maxConcurrentRequests,
        minRequestIntervalMs: this.config.minRequestIntervalMs,
        cooldownUntil: this.cooldownUntil ? new Date(this.cooldownUntil).toISOString() : null,
        cooldownReason: this.cooldownReason,
        activeRequests: this.pendingRequests.size,
        lastDispatchAt: this.lastDispatchAt ? new Date(this.lastDispatchAt).toISOString() : null,
      },
      sessions: [...this.sessionState.entries()].map(([id, value]) => ({
        id,
        provider: value.provider || "deepseek",
        conversationId: value.conversationId,
        clientId: value.clientId || null,
        updatedAt: value.updatedAt,
      })),
      clientPageContexts: [...this.clientPageContext.values()],
      deepseek: this.deepSeekState.getState(),
      gemini: this.geminiState.getState(),
    };
  }

  async #dispatchDeepSeekChat({ model, messages, stream, res, sessionId }) {
    const rateLimitResult = this.#checkDispatchAllowance();
    if (!rateLimitResult.ok) {
      return this.#buildRateLimitError(rateLimitResult);
    }

    let existingSession = this.#getExistingSession(sessionId, "deepseek");
    const client = this.#pickClient(existingSession, "deepseek");
    if (!client) {
      return this.#buildNoClientError("DeepSeek");
    }

    const pageContext = this.clientPageContext.get(client.id) || null;
    const pageConversationId = pageContext?.conversationId || null;
    const pageConversationTemplate = pageConversationId
      ? this.deepSeekState.getRequestTemplate(pageConversationId)
      : null;

    if (
      pageConversationId
      && pageConversationTemplate
      && existingSession?.conversationId
      && existingSession.conversationId !== pageConversationId
    ) {
      existingSession = {
        ...existingSession,
        conversationId: pageConversationId,
        clientId: client.id,
        updatedAt: new Date().toISOString(),
      };
      if (sessionId) {
        this.sessionState.set(sessionId, existingSession);
      }
    }

    const existingTemplate = this.deepSeekState.getRequestTemplate(
      existingSession?.conversationId || pageConversationId || null
    );
    const resolvedConversationId = resolveDeepSeekChatSessionIdForRequest(
      existingSession,
      pageContext,
      this.deepSeekState.getCurrent(),
      existingTemplate
    );
    const continuationGuard = this.#validateDeepSeekContinuationWindow(existingSession, client, {
      pageContext,
      resolvedConversationId,
    });
    if (!continuationGuard.ok) {
      return {
        ok: false,
        status: continuationGuard.status,
        error: continuationGuard.error,
      };
    }

    const requestTemplate = this.deepSeekState.getRequestTemplate(resolvedConversationId);
    if (!requestTemplate) {
      const deepSeekStateSnapshot = this.deepSeekState.getState();
      const knownChatSessionIds = Object.keys(deepSeekStateSnapshot?.requestTemplatesByChatSessionId || {});
      const knownChatHint = knownChatSessionIds.length > 0
        ? ` Captured template chat ids: ${knownChatSessionIds.join(", ")}.`
        : "";
      return {
        ok: false,
        status: 409,
        error: {
          message: resolvedConversationId
            ? `The current DeepSeek chat window (${resolvedConversationId}) does not have a captured follow-up template yet. Send one manual message in that same DeepSeek chat window, then retry so the bridge can continue inside this exact window.${knownChatHint}`
            : "The current DeepSeek chat window does not have a captured follow-up template yet. Send one manual message in that same DeepSeek chat window, then retry so the bridge can continue inside this exact window.",
          type: "continuation_template_missing",
          code: 409,
          conversationId: resolvedConversationId,
          knownConversationIds: knownChatSessionIds,
        },
      };
    }

    const authHeaders = this.deepSeekState.getAuthHeaders();
    if (!authHeaders?.Authorization && !authHeaders?.authorization) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "DeepSeek has not exposed a reusable auth header yet. Send one manual message in the DeepSeek page first, then retry so the bridge can capture the live request headers.",
          type: "auth_template_missing",
          code: 409,
          conversationId: resolvedConversationId,
        },
      };
    }

    let built;
    try {
      built = await buildDeepSeekChatRequest({
        messages,
        chatSessionId: resolvedConversationId,
        requestTemplate,
        authHeaders,
      });
    } catch (error) {
      return {
        ok: false,
        status: 409,
        error: {
          message: error.message || "Failed to build DeepSeek request.",
          type: error.type || "request_template_invalid",
          code: 409,
          conversationId: resolvedConversationId,
        },
      };
    }

    const resolvedModel = {
      requestedName: model,
      resolvedName: this.deepSeekState.getCurrent()?.displayName || "deepseek-web",
      upstreamId: this.deepSeekState.getCurrent()?.displayName || "deepseek-web",
      source: "deepseek_web",
    };

    return this.#dispatchBuiltRequest({
      provider: "deepseek",
      reqId: requestId(),
      built,
      client,
      sessionId,
      model,
      stream,
      res,
      resolvedModel,
      nextParentMessageId: built.nextParentMessageId,
    });
  }

  async #dispatchGeminiChat({ model, messages, stream, res, sessionId }) {
    const rateLimitResult = this.#checkDispatchAllowance();
    if (!rateLimitResult.ok) {
      return this.#buildRateLimitError(rateLimitResult);
    }

    let existingSession = this.#getExistingSession(sessionId, "gemini");
    const client = this.#pickClient(existingSession, "gemini");
    if (!client) {
      return this.#buildNoClientError("Gemini");
    }

    const pageContext = this.clientPageContext.get(client.id) || null;
    const pageConversationId = normalizeGeminiConversationId(pageContext?.conversationId) || null;
    const pageConversationTemplate = pageConversationId
      ? this.geminiState.getRequestTemplate(pageConversationId)
      : null;

    if (
      pageConversationId
      && pageConversationTemplate
      && existingSession?.conversationId
      && existingSession.conversationId !== pageConversationId
    ) {
      existingSession = {
        ...existingSession,
        conversationId: pageConversationId,
        clientId: client.id,
        updatedAt: new Date().toISOString(),
      };
      if (sessionId) {
        this.sessionState.set(sessionId, existingSession);
      }
    }

    const existingTemplate = this.geminiState.getRequestTemplate(
      existingSession?.conversationId || pageConversationId || null
    );
    const resolvedConversationId = resolveGeminiConversationIdForRequest(
      existingSession,
      pageContext,
      this.geminiState.getCurrent(),
      existingTemplate
    );
    const continuationGuard = this.#validateGeminiContinuationWindow(existingSession, client, {
      pageContext,
      resolvedConversationId,
    });
    if (!continuationGuard.ok) {
      return {
        ok: false,
        status: continuationGuard.status,
        error: continuationGuard.error,
      };
    }

    const requestTemplate = this.geminiState.getRequestTemplate(resolvedConversationId);
    if (!requestTemplate) {
      const geminiStateSnapshot = this.geminiState.getState();
      const knownConversationIds = Object.keys(geminiStateSnapshot?.requestTemplatesByConversationId || {});
      const knownConversationHint = knownConversationIds.length > 0
        ? ` Captured Gemini conversation ids: ${knownConversationIds.join(", ")}.`
        : "";
      return {
        ok: false,
        status: 409,
        error: {
          message: resolvedConversationId
            ? `The current Gemini chat window (${resolvedConversationId}) does not have a captured follow-up template yet. Send one manual message in that same Gemini chat window, then retry so the bridge can continue inside this exact window.${knownConversationHint}`
            : "The current Gemini chat window does not have a captured follow-up template yet. Send one manual message in that same Gemini chat window, then retry so the bridge can continue inside this exact window.",
          type: "continuation_template_missing",
          code: 409,
          conversationId: resolvedConversationId,
          knownConversationIds,
        },
      };
    }

    let built;
    try {
      built = buildGeminiChatRequest({
        messages,
        conversationId: resolvedConversationId,
        requestTemplate,
        currentState: this.geminiState.getCurrent(),
      });
    } catch (error) {
      return {
        ok: false,
        status: 409,
        error: {
          message: error.message || "Failed to build Gemini request.",
          type: error.type || "request_template_invalid",
          code: 409,
          conversationId: resolvedConversationId,
        },
      };
    }

    const resolvedModel = {
      requestedName: model,
      resolvedName: this.geminiState.getCurrent()?.displayName || "gemini-web",
      upstreamId: this.geminiState.getCurrent()?.selectedModel || this.geminiState.getCurrent()?.displayName || "gemini-web",
      source: "gemini_web",
    };

    return this.#dispatchBuiltRequest({
      provider: "gemini",
      reqId: requestId(),
      built,
      client,
      sessionId,
      model,
      stream,
      res,
      resolvedModel,
    });
  }

  #dispatchBuiltRequest({
    provider,
    reqId,
    built,
    client,
    sessionId,
    model,
    stream,
    res,
    resolvedModel,
    nextParentMessageId = null,
  }) {
    const processor = new ResponseProcessor({
      res,
      requestId: reqId,
      model,
      stream,
      onGeminiStateUpdate: provider === "gemini"
        ? (update) => {
          this.geminiState.updateConversationState({
            conversationId: update?.conversationId || null,
            replyId: update?.replyId || null,
            candidateId: update?.candidateId || null,
            metadata: update?.metadata || null,
            displayName: this.geminiState.getCurrent()?.displayName || "gemini-web",
            selectedModel: this.geminiState.getCurrent()?.selectedModel || null,
            url: this.clientPageContext.get(client.id)?.pageUrl || this.geminiState.getCurrent()?.url || null,
            source: "stream_response",
          });
        }
        : null,
    });

    const timeout = setTimeout(() => {
      if (!this.pendingRequests.has(reqId)) {
        return;
      }
      this.#clearPendingTimers(this.pendingRequests.get(reqId));
      this.pendingRequests.delete(reqId);
      processor.handleError("Request timeout while waiting for browser client.");
      try {
        this.clientRegistry.send(client.id, {
          command: "cancel_request",
          request_id: reqId,
        });
      } catch {
        // Ignore secondary errors.
      }
    }, 180000);

    this.pendingRequests.set(reqId, {
      provider,
      processor,
      timeout,
      idleTimeout: null,
      clientId: client.id,
      conversationId: built.conversationId,
      sessionId: sessionId || null,
      model,
      resolvedModel,
      nextParentMessageId,
      createdAt: new Date().toISOString(),
      lastActivityAt: null,
    });
    this.lastDispatchAt = Date.now();
    if (sessionId) {
      this.sessionState.set(sessionId, {
        provider,
        conversationId: built.conversationId,
        clientId: client.id,
        updatedAt: new Date().toISOString(),
      });
    }

    const dispatched = this.clientRegistry.send(client.id, {
      request_id: reqId,
      data: built.requestData,
    });
    if (!dispatched) {
      const pending = this.pendingRequests.get(reqId);
      this.#clearPendingTimers(pending);
      this.pendingRequests.delete(reqId);
      processor.handleError("Browser client disconnected before dispatch.");
      return {
        ok: false,
        status: 503,
        error: {
          message: "Browser client disconnected before dispatch.",
          type: "client_unavailable",
          code: 503,
        },
      };
    }

    return {
      ok: true,
      requestId: reqId,
      clientId: client.id,
      conversationId: built.conversationId,
    };
  }

  #clearPendingTimers(pending) {
    if (!pending) {
      return;
    }

    if (pending.timeout) {
      clearTimeout(pending.timeout);
      pending.timeout = null;
    }

    if (pending.idleTimeout) {
      clearTimeout(pending.idleTimeout);
      pending.idleTimeout = null;
    }
  }

  #refreshPendingIdleTimer(reqId, pending) {
    if (!pending || pending.processor?.done) {
      return;
    }

    if (pending.idleTimeout) {
      clearTimeout(pending.idleTimeout);
    }

    pending.lastActivityAt = new Date().toISOString();
    pending.idleTimeout = setTimeout(() => {
      const activePending = this.pendingRequests.get(reqId);
      if (!activePending || activePending.processor?.done) {
        return;
      }

      const capturedContent = String(activePending.processor?.fullContent || "").trim();
      const canFinishWithoutContent = (
        typeof activePending.processor?.canIdleFinishWithoutContent === "function"
        && activePending.processor.canIdleFinishWithoutContent()
      );
      if (!capturedContent && !canFinishWithoutContent) {
        return;
      }

      console.warn(
        `[bridge] finishing stalled ${activePending.provider} stream ${reqId} after ${STREAM_IDLE_FINISH_MS}ms idle with ${capturedContent.length} chars captured`
      );
      activePending.processor.finish();
      if (!activePending.processor.done) {
        return;
      }

      this.#clearPendingTimers(activePending);
      if (
        activePending.provider === "deepseek"
        && Number.isFinite(activePending.nextParentMessageId)
      ) {
        this.deepSeekState.bumpParentMessageId(activePending.conversationId, activePending.nextParentMessageId);
      }
      this.pendingRequests.delete(reqId);
    }, STREAM_IDLE_FINISH_MS);
  }

  #buildRateLimitError(rateLimitResult) {
    return {
      ok: false,
      status: 429,
      error: {
        message: rateLimitResult.message,
        type: "rate_limit_exceeded",
        code: 429,
        retry_after_ms: rateLimitResult.retryAfterMs,
      },
    };
  }

  #buildNoClientError(providerLabel = "DeepSeek") {
    return {
      ok: false,
      status: 503,
      error: {
        message: `No ${providerLabel} browser client is connected yet.`,
        type: "client_unavailable",
        code: 503,
      },
    };
  }

  #getExistingSession(sessionId, providerId = "deepseek") {
    if (!sessionId) {
      return null;
    }

    const existingSession = this.sessionState.get(sessionId) || null;
    if (!existingSession) {
      return null;
    }

    return (existingSession.provider || "deepseek") === providerId ? existingSession : null;
  }

  #pickClient(existingSession, providerId = "deepseek") {
    if (existingSession?.conversationId) {
      const matchingClient = this.#pickMostRecentConnectedClient(
        providerId,
        (client) => this.clientPageContext.get(client.id)?.conversationId === existingSession.conversationId
      );
      if (matchingClient) {
        return matchingClient;
      }
    }

    if (existingSession?.clientId) {
      const lockedClient = this.clientRegistry.get(existingSession.clientId);
      if (this.clientRegistry.isConnected(lockedClient) && this.#resolveClientProvider(lockedClient) === providerId) {
        return lockedClient;
      }
    }

    return this.#pickMostRecentConnectedClient(providerId);
  }

  #pickMostRecentConnectedClient(providerId, predicate = null) {
    const candidates = this.clientRegistry.list()
      .map((client) => this.clientRegistry.get(client.id))
      .filter((client) => client && this.clientRegistry.isConnected(client))
      .filter((client) => this.#resolveClientProvider(client) === providerId)
      .filter((client) => (typeof predicate === "function" ? predicate(client) : true))
      .sort((left, right) => this.#getClientFreshnessScore(right) - this.#getClientFreshnessScore(left));

    return candidates[0] || null;
  }

  #getClientFreshnessScore(client) {
    const pageContext = this.clientPageContext.get(client?.id || "");
    const observedAt = Date.parse(pageContext?.observedAt || 0);
    const lastSeenAt = Date.parse(client?.lastSeenAt || 0);
    return Math.max(
      Number.isFinite(observedAt) ? observedAt : 0,
      Number.isFinite(lastSeenAt) ? lastSeenAt : 0
    );
  }

  #resolveClientProvider(client) {
    return client?.meta?.provider
      || client?.meta?.pageContext?.provider
      || this.clientPageContext.get(client?.id || "")?.provider
      || "deepseek";
  }

  #validateDeepSeekContinuationWindow(existingSession, client, { pageContext = null, resolvedConversationId = null } = {}) {
    const effectivePageContext = pageContext || this.clientPageContext.get(client.id);
    const targetConversationId = resolvedConversationId || effectivePageContext?.conversationId || existingSession?.conversationId || null;

    if (!effectivePageContext) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The DeepSeek page has not reported its current chat window yet. Keep the target DeepSeek chat open for a moment, then retry.",
          type: "window_lock_unavailable",
          code: 409,
        },
      };
    }

    if (effectivePageContext.contaminationReason) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The DeepSeek page is currently blocked by a verification or unavailable state. Restore the normal chat page first, then retry from the same tab.",
          type: "page_contaminated",
          code: 409,
          contaminationReason: effectivePageContext.contaminationReason,
        },
      };
    }

    if (!effectivePageContext.isConversationPage || !effectivePageContext.conversationId) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The connected DeepSeek tab is not currently inside a chat session. Re-focus the target DeepSeek chat window, then retry.",
          type: "window_lock_missing_chat",
          code: 409,
        },
      };
    }

    if (existingSession?.conversationId && effectivePageContext.conversationId !== existingSession.conversationId) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The connected DeepSeek tab drifted to a different chat session. Return to the original DeepSeek chat window before continuing.",
          type: "window_lock_mismatch",
          code: 409,
          expectedConversationId: existingSession.conversationId,
          actualConversationId: effectivePageContext.conversationId,
        },
      };
    }

    if (resolvedConversationId && effectivePageContext.conversationId !== resolvedConversationId) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The connected DeepSeek tab is not focused on the captured chat session. Re-open that same DeepSeek chat window, then retry.",
          type: "window_lock_mismatch",
          code: 409,
          expectedConversationId: resolvedConversationId,
          actualConversationId: effectivePageContext.conversationId,
        },
      };
    }

    if (effectivePageContext.isCleanDirect === false) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The current DeepSeek page no longer looks ready for terminal continuation. Restore that same chat window before continuing.",
          type: "window_lock_contaminated",
          code: 409,
        },
      };
    }

    return { ok: true };
  }

  #validateGeminiContinuationWindow(existingSession, client, { pageContext = null, resolvedConversationId = null } = {}) {
    const effectivePageContext = pageContext || this.clientPageContext.get(client.id);
    const targetConversationId = resolvedConversationId || effectivePageContext?.conversationId || existingSession?.conversationId || null;

    if (!effectivePageContext) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The Gemini page has not reported its current chat state yet. Keep the target Gemini chat open for a moment, then retry.",
          type: "window_lock_unavailable",
          code: 409,
        },
      };
    }

    if (effectivePageContext.contaminationReason) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The Gemini page is currently blocked by a verification or unavailable state. Restore the normal chat page first, then retry from the same tab.",
          type: "page_contaminated",
          code: 409,
          contaminationReason: effectivePageContext.contaminationReason,
        },
      };
    }

    if (!effectivePageContext.isConversationPage) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The connected Gemini tab is not currently focused on a usable chat page. Re-focus the target Gemini chat window, then retry.",
          type: "window_lock_missing_chat",
          code: 409,
        },
      };
    }

    if (
      existingSession?.conversationId
      && effectivePageContext.conversationId
      && effectivePageContext.conversationId !== existingSession.conversationId
    ) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The connected Gemini tab drifted to a different chat session. Return to the original Gemini chat window before continuing.",
          type: "window_lock_mismatch",
          code: 409,
          expectedConversationId: existingSession.conversationId,
          actualConversationId: effectivePageContext.conversationId,
        },
      };
    }

    if (
      resolvedConversationId
      && effectivePageContext.conversationId
      && effectivePageContext.conversationId !== resolvedConversationId
    ) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The connected Gemini tab is not focused on the captured chat session. Re-open that same Gemini chat window, then retry.",
          type: "window_lock_mismatch",
          code: 409,
          expectedConversationId: resolvedConversationId,
          actualConversationId: effectivePageContext.conversationId,
        },
      };
    }

    if (effectivePageContext.isCleanDirect === false) {
      return {
        ok: false,
        status: 409,
        error: {
          message: "The current Gemini page no longer looks ready for terminal continuation. Restore that same chat window before continuing.",
          type: "window_lock_contaminated",
          code: 409,
        },
      };
    }

    return { ok: true };
  }

  #checkDispatchAllowance() {
    const maxConcurrentRequests = Number(this.config.maxConcurrentRequests) || 1;
    const minRequestIntervalMs = Number(this.config.minRequestIntervalMs) || 0;
    const now = Date.now();

    if (this.cooldownUntil > now) {
      const retryAfterMs = this.cooldownUntil - now;
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      return {
        ok: false,
        retryAfterMs,
        message: `Bridge is cooling down after ${this.cooldownReason || "an upstream verification event"}. Wait about ${retryAfterSeconds}s before trying again.`,
      };
    }

    if (this.pendingRequests.size >= maxConcurrentRequests) {
      return {
        ok: false,
        retryAfterMs: minRequestIntervalMs,
        message: `Bridge is busy with ${this.pendingRequests.size} active request(s). Wait for the current request to finish before sending another.`,
      };
    }

    if (minRequestIntervalMs > 0 && this.lastDispatchAt > 0) {
      const elapsedMs = now - this.lastDispatchAt;
      if (elapsedMs < minRequestIntervalMs) {
        const retryAfterMs = minRequestIntervalMs - elapsedMs;
        const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
        return {
          ok: false,
          retryAfterMs,
          message: `Request rate-limited by local bridge. Wait about ${retryAfterSeconds}s before sending the next request.`,
        };
      }
    }

    return { ok: true };
  }

  #startCooldown(ms, reason) {
    const durationMs = Number(ms) || 0;
    if (durationMs <= 0) {
      return;
    }

    const nextUntil = Date.now() + durationMs;
    if (nextUntil > this.cooldownUntil) {
      this.cooldownUntil = nextUntil;
      this.cooldownReason = reason || "upstream_protection";
    }
  }

  #appendDeepSeekTrace(entry) {
    fs.appendFileSync(this.deepSeekTracePath, `${JSON.stringify(entry)}\n`);
  }

  #appendDeepSeekPowRuntime(entry) {
    fs.appendFileSync(this.deepSeekPowRuntimePath, `${JSON.stringify(entry)}\n`);
  }

  #appendGeminiTrace(entry) {
    fs.appendFileSync(this.geminiTracePath, `${JSON.stringify(entry)}\n`);
  }

  #normalizeUpstreamError(data, pending) {
    const rawError = data?.error;
    if (!rawError) {
      return null;
    }

    const message = typeof rawError === "string"
      ? rawError
      : String(rawError.message || rawError);
    const upstreamStatus = Number(rawError?.status) || 0;

    if (pending?.provider === "gemini") {
      if (upstreamStatus === 401 || /401\b|unauthorized|authorization/i.test(message)) {
        return {
          message: "Gemini rejected the current webpage auth state. Refresh the Gemini page, send one manual message in that chat again, then retry.",
          status: 401,
          type: "gemini_auth_expired",
        };
      }

      if (upstreamStatus === 403 || /403\b|forbidden|captcha|challenge|temporarily unavailable/i.test(message)) {
        this.#startCooldown(this.config.verificationCooldownMs, "gemini_verification");
        return {
          message: "Gemini is asking for a browser-side verification step. Complete it in the webpage, wait for the normal chat page to return, then retry from the same tab.",
          status: 409,
          type: "gemini_verification_required",
        };
      }

      if (/model.*inconsistent|model header invalid|conversation history|request structure is outdated/i.test(message)) {
        if (pending?.sessionId) {
          this.sessionState.delete(pending.sessionId);
        }
        this.geminiState.clearRequestTemplate("stale_chat_binding", pending?.conversationId || null);
        return {
          message: "The current Gemini chat binding looks stale or the selected model changed. Open that same Gemini chat, send one manual message there, then retry the terminal request.",
          status: 409,
          type: "stale_chat_binding",
        };
      }

      return {
        message,
        status: upstreamStatus || 500,
        type: "gemini_upstream_error",
      };
    }

    if (upstreamStatus === 401 || /401\b|unauthorized|authorization/i.test(message)) {
      return {
        message: "DeepSeek rejected the current webpage auth state. Refresh the DeepSeek page, send one manual message in that chat again, then retry.",
        status: 401,
        type: "deepseek_auth_expired",
      };
    }

    if (upstreamStatus === 403 || /403\b|forbidden|captcha|challenge|waf/i.test(message)) {
      this.#startCooldown(this.config.verificationCooldownMs, "deepseek_verification");
      return {
        message: "DeepSeek is asking for a browser-side verification step. Complete it in the webpage, wait for the normal chat page to return, then retry from the same tab.",
        status: 409,
        type: "deepseek_verification_required",
      };
    }

    if (/parent_message_id|chat_session_id|session.*not found|invalid.*parent/i.test(message)) {
      if (pending?.sessionId) {
        this.sessionState.delete(pending.sessionId);
      }
      this.deepSeekState.clearRequestTemplate("stale_chat_binding", pending?.conversationId || null);
      return {
        message: "The current DeepSeek chat binding looks stale. Open that same DeepSeek chat, send one manual message there, then retry the terminal request.",
        status: 409,
        type: "stale_chat_binding",
      };
    }

    return {
      message,
      status: upstreamStatus || 500,
      type: "deepseek_upstream_error",
    };
  }
}

module.exports = {
  BridgeRuntime,
  DEEPSEEK_CURRENT_MODEL_ID,
  GEMINI_CURRENT_MODEL_ID,
};

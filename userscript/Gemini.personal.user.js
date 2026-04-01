// ==UserScript==
// @name         gemini-bridge-personal
// @namespace    http://tampermonkey.net/
// @version      0.8
// @description  Gemini web bridge - text chat only
// @author       abc
// @match        https://gemini.google.com/*
// @connect      localhost
// @connect      127.0.0.1
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @noframes
// @run-at       document-end
// ==/UserScript==

(function () {
    "use strict";

    const pageWindow = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    const pageLocation = () => pageWindow.location.href;

    if (window.top !== window.self) {
        return;
    }

    if (!/(^|\/)(app|gem)(\/|$)/.test(pageWindow.location.pathname)) {
        console.info("[Gemini Bridge] skip unsupported page:", pageLocation());
        return;
    }

    console.info("[Gemini Bridge] sandbox active on:", pageLocation());

    const BRIDGE_BASE_URL = "http://127.0.0.1:61011";
    const PROXY_REQUEST_HEADER = "x-gemini-bridge-proxy";
    const ENABLE_DIAGNOSTIC_TRACE = true;
    const STREAM_GENERATE_PATH = "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
    const activeRequests = new Map();
    const DEFAULT_METADATA = ["", "", "", null, null, null, null, null, null, ""];
    let clientId = `gemini-poll-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let pollTimer = null;
    let reconnectTimer = null;
    let pollInFlight = false;
    let pageContextReportTimer = null;
    let lastPageContextSignature = null;
    let lastObservedTemplate = null;

    function bridgeRequest(path, payload) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: "POST",
                url: `${BRIDGE_BASE_URL}${path}`,
                headers: {
                    "Content-Type": "application/json",
                },
                data: JSON.stringify(payload || {}),
                timeout: 30000,
                onload: (response) => {
                    if ((response.status || 0) < 200 || (response.status || 0) >= 300) {
                        reject(new Error(response.responseText || `HTTP ${response.status}`));
                        return;
                    }

                    try {
                        resolve(JSON.parse(response.responseText || "{}"));
                    } catch (error) {
                        reject(error);
                    }
                },
                onerror: (error) => {
                    reject(new Error(error?.error || error?.statusText || "bridge_request_failed"));
                },
                ontimeout: () => {
                    reject(new Error("bridge_request_timeout"));
                },
            });
        });
    }

    function scheduleReconnect(delayMs = 3000) {
        if (reconnectTimer) {
            return;
        }

        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void connect();
        }, delayMs);
    }

    function schedulePoll(delayMs = 1000) {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(() => {
            void poll();
        }, delayMs);
    }

    async function handleBridgeMessage(message) {
        if (message.command) {
            if (message.command === "refresh" || message.command === "reconnect") {
                location.reload();
            } else if (message.command === "cancel_request") {
                const requestId = message.request_id;
                if (requestId && activeRequests.has(requestId)) {
                    activeRequests.get(requestId).abort();
                    activeRequests.delete(requestId);
                }
            }
            return;
        }

        const { request_id: requestId, data } = message;
        if (!requestId || !data?.url || data?.body == null) {
            return;
        }

        const blocker = getRequestBlocker();
        if (blocker) {
            sendPageContext("request_blocked_preflight");
            sendToServer(requestId, { error: { message: blocker, status: 409 } });
            return;
        }

        const sanitizedBody = sanitizeBridgeRequestBody(data.body);
        const sanitizedParsedBody = parseGeminiRequestBody(sanitizedBody);
        sendObservedHttp({
            phase: "request",
            pageUrl: pageLocation(),
            url: data.url,
            method: data.method || "POST",
            tag: "stream_generate",
            isProxyRequest: true,
            headers: normalizeHeaders(data.headers || {}),
            body: sanitizedParsedBody,
        });

        const controller = new AbortController();
        activeRequests.set(requestId, controller);

        try {
            const response = await pageWindow.fetch(data.url, {
                method: data.method || "POST",
                headers: {
                    ...(data.headers || {}),
                    [PROXY_REQUEST_HEADER]: "1",
                },
                body: sanitizedBody,
                credentials: "include",
                signal: controller.signal,
            });

            if (!response.ok || !response.body) {
                const errorText = await response.text().catch(() => "");
                sendToServer(requestId, {
                    error: {
                        message: errorText || `Gemini response error: ${response.status}`,
                        status: response.status,
                    }
                });
                return;
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            while (true) {
                const { value, done } = await reader.read();
                if (done) {
                    sendToServer(requestId, "[DONE]");
                    break;
                }
                sendToServer(requestId, decoder.decode(value, { stream: true }));
            }
        } catch (error) {
            if (error?.name !== "AbortError") {
                sendToServer(requestId, {
                    error: {
                        message: error?.message || String(error),
                        status: error?.status || 500,
                    }
                });
            }
        } finally {
            activeRequests.delete(requestId);
        }
    }

    async function poll() {
        if (!clientId || pollInFlight) {
            return;
        }

        pollInFlight = true;
        try {
            const result = await bridgeRequest("/internal/browser/poll", { clientId });
            const messages = Array.isArray(result?.messages) ? result.messages : [];
            for (const message of messages) {
                await handleBridgeMessage(message);
            }
            schedulePoll(10);
        } catch (error) {
            console.warn("[Gemini Bridge] poll error", error);
            scheduleReconnect(2000);
        } finally {
            pollInFlight = false;
        }
    }

    async function connect() {
        try {
            const result = await bridgeRequest("/internal/browser/register", {
                clientId,
                provider: "gemini",
                pageUrl: pageLocation(),
                userAgent: navigator.userAgent,
            });
            clientId = result?.clientId || clientId;
            console.info("[Gemini Bridge] bridge polling connected");
            resendLastObservedTemplate("poll_register");
            setTimeout(() => sendPageContext("poll_register"), 300);
            schedulePoll(10);
        } catch (error) {
            console.warn("[Gemini Bridge] bridge connect error", error);
            scheduleReconnect(3000);
        }
    }

    function sendToSocket(payload) {
        if (!clientId) {
            return Promise.resolve();
        }

        return bridgeRequest("/internal/browser/message", {
            clientId,
            message: payload,
        }).catch((error) => {
            console.warn("[Gemini Bridge] bridge message failed", error);
            scheduleReconnect(2000);
        });
    }

    function sendToServer(requestId, data) {
        void sendToSocket({
            request_id: requestId,
            data,
        });
    }

    function sendObservedHttp(payload) {
        if (!ENABLE_DIAGNOSTIC_TRACE) {
            return;
        }

        void sendToSocket({
            type: "gemini_observed_http",
            ...payload,
        });
    }

    function normalizeHeaders(headersLike) {
        const headers = {};
        if (!headersLike) {
            return headers;
        }

        if (typeof headersLike.forEach === "function") {
            headersLike.forEach((value, key) => {
                headers[key] = value;
            });
            return headers;
        }

        for (const [key, value] of Object.entries(headersLike)) {
            headers[key] = value;
        }
        return headers;
    }

    function isProxyRequest(headers) {
        if (!headers) {
            return false;
        }

        if (typeof headers.get === "function") {
            return headers.get(PROXY_REQUEST_HEADER) === "1";
        }

        return headers[PROXY_REQUEST_HEADER] === "1" || headers[PROXY_REQUEST_HEADER.toLowerCase()] === "1";
    }

    function extractConversationIdFromUrl(url) {
        if (typeof url !== "string" || !url) {
            return null;
        }

        const appMatch = url.match(/\/app\/([^/?#]+)/);
        const gemMatch = url.match(/\/gem\/[^/?#]+\/([^/?#]+)/);
        const raw = appMatch?.[1] || gemMatch?.[1] || null;
        if (!raw) {
            return null;
        }
        return raw.startsWith("c_") ? raw : `c_${raw}`;
    }

    function createMetadata(seed = null) {
        const next = Array.isArray(seed) ? [...seed] : [...DEFAULT_METADATA];
        while (next.length < DEFAULT_METADATA.length) {
            next.push(DEFAULT_METADATA[next.length]);
        }
        next[9] = "";
        return next;
    }

    function mergeMetadata(base, patch) {
        const merged = createMetadata(base);
        if (!Array.isArray(patch)) {
            return merged;
        }

        const targetLength = Math.max(merged.length, patch.length, DEFAULT_METADATA.length);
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

    function sanitizeRequestPayload(requestPayload, metadata = null) {
        if (!Array.isArray(requestPayload)) {
            return null;
        }

        const next = JSON.parse(JSON.stringify(requestPayload));
        const messageContent = Array.isArray(next[0]) ? [...next[0]] : [];
        messageContent[3] = null;
        next[0] = messageContent;
        next[2] = createMetadata(metadata || next[2] || null);
        return next;
    }

    function sanitizeBridgeRequestBody(body) {
        let rawBody = "";
        if (typeof body === "string") {
            rawBody = body;
        } else if (body instanceof URLSearchParams) {
            rawBody = body.toString();
        } else if (body && typeof body.toString === "function" && body.constructor?.name === "URLSearchParams") {
            rawBody = body.toString();
        } else {
            return typeof body === "string" ? body : "";
        }

        const parsedBody = parseGeminiRequestBody(rawBody);
        if (!parsedBody?.formData || !Array.isArray(parsedBody.requestPayload)) {
            return rawBody;
        }

        const freshestMetadata = createMetadata(
            lastObservedTemplate?.metadata
            || parsedBody.metadata
            || null
        );
        if (lastObservedTemplate?.conversationId) {
            freshestMetadata[0] = lastObservedTemplate.conversationId;
        }
        if (lastObservedTemplate?.replyId) {
            freshestMetadata[1] = lastObservedTemplate.replyId;
        }
        if (lastObservedTemplate?.candidateId) {
            freshestMetadata[2] = lastObservedTemplate.candidateId;
        }
        const nextRequestPayload =
            sanitizeRequestPayload(parsedBody.requestPayload, freshestMetadata)
            || parsedBody.requestPayload;

        const nextFormData = {
            ...parsedBody.formData,
            ...(lastObservedTemplate?.formData?.at
                ? { at: lastObservedTemplate.formData.at }
                : {}),
            "f.req": JSON.stringify([
                null,
                JSON.stringify(nextRequestPayload),
            ]),
        };

        return new URLSearchParams(nextFormData).toString();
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

    function stripResponseXssiPrefix(content) {
        const source = typeof content === "string" ? content : "";
        const trimmedStart = source.trimStart();
        if (!trimmedStart.startsWith(")]}'")) {
            return source;
        }

        const prefixIndex = source.indexOf(")]}'");
        const afterPrefix = source.slice(prefixIndex + 4);
        return afterPrefix.replace(/^\s+/, "");
    }

    function parseResponseFrames(content) {
        const source = stripResponseXssiPrefix(content);
        const parts = [];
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
                    parts.push(...parsed);
                } else {
                    parts.push(parsed);
                }
            } catch {
                // Ignore malformed preview chunks.
            }
        }

        return parts;
    }

    function updateTemplateFromResponsePreview(bodyPreview) {
        if (!lastObservedTemplate || typeof bodyPreview !== "string" || !bodyPreview) {
            return;
        }

        let metadata = createMetadata(lastObservedTemplate.metadata);
        let conversationId = lastObservedTemplate.conversationId || null;
        let replyId = lastObservedTemplate.replyId || null;
        let candidateId = lastObservedTemplate.candidateId || null;

        for (const part of parseResponseFrames(bodyPreview)) {
            const innerJsonStr = getNestedValue(part, [2], null);
            if (typeof innerJsonStr !== "string" || !innerJsonStr) {
                continue;
            }

            try {
                const parsed = JSON.parse(innerJsonStr);
                metadata = mergeMetadata(metadata, getNestedValue(parsed, [1], null));

                const contextStr = getNestedValue(parsed, [25], null);
                if (typeof contextStr === "string" && contextStr) {
                    metadata = mergeMetadata(metadata, [null, null, null, null, null, null, null, null, null, contextStr]);
                }

                const nextConversationId = metadata[0] || extractConversationIdFromUrl(pageLocation());
                if (nextConversationId) {
                    conversationId = nextConversationId;
                }
                replyId = metadata[1] || replyId;

                const nextCandidateId = getNestedValue(parsed, [4, 0, 0], null);
                if (nextCandidateId) {
                    candidateId = nextCandidateId;
                }
            } catch {
                // Ignore malformed preview JSON.
            }
        }

        const nextRequestPayload = Array.isArray(lastObservedTemplate.requestPayload)
            ? JSON.parse(JSON.stringify(lastObservedTemplate.requestPayload))
            : null;
        if (Array.isArray(nextRequestPayload)) {
            nextRequestPayload[2] = createMetadata(metadata);
        }

        lastObservedTemplate = {
            ...lastObservedTemplate,
            conversationId,
            replyId,
            candidateId,
            metadata,
            requestPayload: nextRequestPayload,
        };
    }

    function hasVisibleComposer() {
        return [...document.querySelectorAll("textarea,div[contenteditable='true']")]
            .some((el) => {
                const rect = el.getBoundingClientRect();
                return rect.width > 20 && rect.height > 20;
            });
    }

    function detectContaminationReason() {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ").toLowerCase();
        if (/verify|captcha|challenge|human|temporarily unavailable/.test(text) && !hasVisibleComposer()) {
            return "human_verification_open";
        }
        return null;
    }

    function deriveDisplayName() {
        return "gemini-web";
    }

    function getCurrentPageContext() {
        const pageUrl = pageLocation();
        const conversationId = extractConversationIdFromUrl(pageUrl) || null;
        const contaminationReason = detectContaminationReason();

        return {
            provider: "gemini",
            pageUrl,
            conversationId,
            isConversationPage: hasVisibleComposer(),
            isCleanDirect: !contaminationReason,
            contaminationReason,
            selectedModel: lastObservedTemplate?.selectedModel || null,
            labels: [],
            displayName: deriveDisplayName(),
        };
    }

    function sendPageContext(reason = "heartbeat") {
        const context = getCurrentPageContext();
        const signature = JSON.stringify(context);
        if (reason === "heartbeat" && signature === lastPageContextSignature) {
            return;
        }

        lastPageContextSignature = signature;
        void sendToSocket({
            type: "page_context",
            reason,
            ...context,
        });
    }

    function schedulePageContextReport(reason = "change", delayMs = 200) {
        clearTimeout(pageContextReportTimer);
        pageContextReportTimer = setTimeout(() => sendPageContext(reason), delayMs);
    }

    function parseGeminiRequestBody(body) {
        let rawBody = "";
        if (typeof body === "string") {
            rawBody = body;
        } else if (body instanceof URLSearchParams) {
            rawBody = body.toString();
        } else if (body && typeof body.toString === "function" && body.constructor?.name === "URLSearchParams") {
            rawBody = body.toString();
        } else {
            return null;
        }

        const params = new URLSearchParams(rawBody);
        const formData = {};
        params.forEach((value, key) => {
            formData[key] = value;
        });

        const fReqRaw = params.get("f.req");
        if (!fReqRaw) {
            return {
                formData,
                requestPayload: null,
                metadata: createMetadata(),
                conversationId: extractConversationIdFromUrl(pageLocation()),
                replyId: null,
                candidateId: null,
                prompt: "",
            };
        }

        try {
            const outerPayload = JSON.parse(fReqRaw);
            const rawRequestPayload = JSON.parse(outerPayload?.[1] || "[]");
            const metadata = createMetadata(Array.isArray(rawRequestPayload?.[2]) ? rawRequestPayload[2] : null);
            const requestPayload = sanitizeRequestPayload(rawRequestPayload, metadata);

            return {
                formData,
                requestPayload,
                metadata,
                conversationId: metadata[0] || extractConversationIdFromUrl(pageLocation()) || null,
                replyId: metadata[1] || null,
                candidateId: metadata[2] || null,
                prompt: Array.isArray(requestPayload?.[0]) ? String(requestPayload[0][0] || "") : "",
            };
        } catch {
            return {
                formData,
                requestPayload: null,
                metadata: createMetadata(),
                conversationId: extractConversationIdFromUrl(pageLocation()),
                replyId: null,
                candidateId: null,
                prompt: "",
            };
        }
    }

    function shouldCaptureGeminiRequest(urlString) {
        return String(urlString || "").includes(STREAM_GENERATE_PATH);
    }

    function captureDiagnosticRequest({ urlString, method, headersLike, body, isProxyRequest: proxyRequest }) {
        if (!shouldCaptureGeminiRequest(urlString)) {
            return;
        }

        const parsedBody = parseGeminiRequestBody(body);
        sendObservedHttp({
            phase: "request",
            pageUrl: pageLocation(),
            url: urlString,
            method: method || "GET",
            tag: "stream_generate",
            isProxyRequest: proxyRequest === true,
            headers: normalizeHeaders(headersLike),
            body: parsedBody,
        });
    }

    async function readResponsePreview(response, maxChars = 4000) {
        if (!response?.body) {
            return "";
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let preview = "";

        try {
            while (preview.length < maxChars) {
                const { value, done } = await reader.read();
                if (done) {
                    break;
                }
                preview += decoder.decode(value, { stream: true });
                if (preview.length >= maxChars) {
                    break;
                }
            }
            preview += decoder.decode();
        } catch {
            // Ignore preview read failures.
        } finally {
            try {
                await reader.cancel();
            } catch {
                // Ignore best-effort cleanup.
            }
        }

        return preview.slice(0, maxChars);
    }

    async function captureDiagnosticResponse({ urlString, method, response, isProxyRequest: proxyRequest }) {
        if (!shouldCaptureGeminiRequest(urlString) || !response) {
            return;
        }

        const preview = await readResponsePreview(response.clone()).catch(() => "");
        if (!proxyRequest) {
            updateTemplateFromResponsePreview(preview);
        }

        sendObservedHttp({
            phase: "response",
            pageUrl: pageLocation(),
            url: urlString,
            method: method || "GET",
            tag: "stream_generate",
            status: Number(response.status) || 0,
            isProxyRequest: proxyRequest === true,
            contentType: response.headers?.get("content-type") || "",
            bodyPreview: preview,
        });

        if (!proxyRequest) {
            schedulePageContextReport("gemini_manual_response");
            resendLastObservedTemplate("manual_response_preview");
        }
    }

    function captureTemplate(url, headersLike, rawBody) {
        try {
            const parsedBody = parseGeminiRequestBody(rawBody);
            if (!parsedBody?.formData?.at || !Array.isArray(parsedBody?.requestPayload)) {
                return;
            }

            lastObservedTemplate = {
                url,
                headers: normalizeHeaders(headersLike),
                formData: parsedBody.formData,
                requestPayload: parsedBody.requestPayload,
                metadata: parsedBody.metadata,
                conversationId: parsedBody.conversationId,
                replyId: parsedBody.replyId,
                candidateId: parsedBody.candidateId,
                displayName: deriveDisplayName(),
                selectedModel: null,
            };

            void sendToSocket({
                type: "gemini_request_template",
                url,
                headers: lastObservedTemplate.headers,
                formData: parsedBody.formData,
                requestPayload: parsedBody.requestPayload,
                metadata: parsedBody.metadata,
                pageUrl: pageLocation(),
                conversationId: parsedBody.conversationId,
                replyId: parsedBody.replyId,
                candidateId: parsedBody.candidateId,
                displayName: lastObservedTemplate.displayName,
                selectedModel: null,
            });
            schedulePageContextReport("gemini_request");
        } catch (error) {
            console.warn("[Gemini Bridge] template capture skipped", error);
        }
    }

    function resendLastObservedTemplate(reason = "manual_resend") {
        if (!lastObservedTemplate?.url || !lastObservedTemplate?.formData?.at || !Array.isArray(lastObservedTemplate?.requestPayload)) {
            return;
        }

        void sendToSocket({
            type: "gemini_request_template",
            url: lastObservedTemplate.url,
            headers: lastObservedTemplate.headers || {},
            formData: lastObservedTemplate.formData || {},
            requestPayload: lastObservedTemplate.requestPayload,
            metadata: lastObservedTemplate.metadata || createMetadata(),
            pageUrl: pageLocation(),
            conversationId: lastObservedTemplate.conversationId || null,
            replyId: lastObservedTemplate.replyId || null,
            candidateId: lastObservedTemplate.candidateId || null,
            displayName: lastObservedTemplate.displayName || deriveDisplayName(),
            selectedModel: lastObservedTemplate.selectedModel || null,
            resendReason: reason,
        });
    }

    function getRequestBlocker() {
        const context = getCurrentPageContext();
        if (!context.isConversationPage) {
            return "Gemini is not focused on a usable chat page yet. Open the target Gemini chat page first.";
        }
        if (context.contaminationReason) {
            return "Gemini is currently showing a verification or unavailable state. Restore the normal chat page first.";
        }
        if (!lastObservedTemplate?.formData?.at || !Array.isArray(lastObservedTemplate?.requestPayload)) {
            return "Gemini request template has not been captured yet. Send one manual message in this Gemini page first.";
        }
        if (!lastObservedTemplate?.conversationId) {
            return "Gemini is still binding this chat session. Wait until the manual Gemini reply fully finishes, then retry.";
        }
        return null;
    }

    const originalFetch = typeof pageWindow.fetch === "function"
        ? pageWindow.fetch.bind(pageWindow)
        : fetch.bind(window);
    pageWindow.fetch = function (...args) {
        const input = args[0];
        const init = args[1];
        const url = typeof input?.url === "string" ? input.url : String(input || "");
        const method = (init?.method || input?.method || "GET").toUpperCase();
        const headers = init?.headers || input?.headers;
        const proxyRequest = isProxyRequest(headers);

        if (!proxyRequest && method === "POST" && shouldCaptureGeminiRequest(url)) {
            captureTemplate(url, headers, init?.body);
        }

        if (!proxyRequest) {
            captureDiagnosticRequest({
                urlString: url,
                method,
                headersLike: headers,
                body: init?.body,
                isProxyRequest: false,
            });
        }

        const responsePromise = originalFetch(...args);
        if (shouldCaptureGeminiRequest(url)) {
            responsePromise
                .then((response) => captureDiagnosticResponse({
                    urlString: url,
                    method,
                    response,
                    isProxyRequest: proxyRequest,
                }))
                .catch(() => {
                    // Ignore diagnostic response capture failures.
                });
        }

        return responsePromise;
    };

    const PageXMLHttpRequest = pageWindow.XMLHttpRequest;
    const xhrOpen = PageXMLHttpRequest.prototype.open;
    const xhrSetRequestHeader = PageXMLHttpRequest.prototype.setRequestHeader;
    const xhrSend = PageXMLHttpRequest.prototype.send;

    PageXMLHttpRequest.prototype.open = function (method, url) {
        this.__geminiBridge = {
            method: (method || "GET").toUpperCase(),
            url: String(url || ""),
            headers: {},
        };
        return xhrOpen.apply(this, arguments);
    };

    PageXMLHttpRequest.prototype.setRequestHeader = function (key, value) {
        if (this.__geminiBridge) {
            this.__geminiBridge.headers[key] = value;
        }
        return xhrSetRequestHeader.apply(this, arguments);
    };

    PageXMLHttpRequest.prototype.send = function (body) {
        if (
            this.__geminiBridge
            && this.__geminiBridge.method === "POST"
            && shouldCaptureGeminiRequest(this.__geminiBridge.url)
            && !isProxyRequest(this.__geminiBridge.headers)
        ) {
            captureTemplate(this.__geminiBridge.url, this.__geminiBridge.headers, body);
        }

        if (this.__geminiBridge && !isProxyRequest(this.__geminiBridge.headers)) {
            captureDiagnosticRequest({
                urlString: this.__geminiBridge.url,
                method: this.__geminiBridge.method,
                headersLike: this.__geminiBridge.headers,
                body,
                isProxyRequest: false,
            });
        }

        if (this.__geminiBridge && shouldCaptureGeminiRequest(this.__geminiBridge.url)) {
            this.addEventListener("loadend", () => {
                const proxyRequest = isProxyRequest(this.__geminiBridge?.headers);
                const responsePreview = String(this.responseText || "").slice(0, 4000);

                if (!proxyRequest) {
                    updateTemplateFromResponsePreview(responsePreview);
                    schedulePageContextReport("gemini_manual_response");
                    resendLastObservedTemplate("manual_response_preview");
                }

                sendObservedHttp({
                    phase: "response",
                    pageUrl: pageLocation(),
                    url: this.__geminiBridge.url,
                    method: this.__geminiBridge.method,
                    tag: "stream_generate",
                    status: Number(this.status) || 0,
                    isProxyRequest: proxyRequest,
                    contentType: this.getResponseHeader("content-type") || "",
                    bodyPreview: responsePreview,
                });
            }, { once: true });
        }

        return xhrSend.apply(this, arguments);
    };

    pageWindow.addEventListener("popstate", () => schedulePageContextReport("popstate"));
    pageWindow.addEventListener("focus", () => schedulePageContextReport("focus"));
    document.addEventListener("visibilitychange", () => schedulePageContextReport("visibilitychange"));

    setInterval(() => sendPageContext("heartbeat"), 3000);
    connect();
})();

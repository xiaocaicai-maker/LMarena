// ==UserScript==
// @name         deepseek-bridge-personal
// @namespace    http://tampermonkey.net/
// @version      0.3
// @description  DeepSeek web bridge - text chat only
// @author       abc
// @match        https://chat.deepseek.com/*
// @connect      localhost
// @connect      127.0.0.1
// @grant        none
// @run-at       document-end
// ==/UserScript==

(function () {
    'use strict';

    const SERVER_URL = "ws://127.0.0.1:61011/ws";
    const PROXY_REQUEST_HEADER = "x-deepseek-bridge-proxy";
    const ENABLE_DIAGNOSTIC_TRACE = true;
    const activeRequests = new Map();
    let socket;
    let pageContextReportTimer = null;
    let lastPageContextSignature = null;
    let lastObservedTemplate = null;
    let cachedWebpackRequire = null;
    let cachedPowStore = null;
    let powRuntimeReported = false;

    function connect() {
        socket = new WebSocket(SERVER_URL);

        socket.onopen = () => {
            sendToSocket({
                type: "hello",
                provider: "deepseek",
                pageUrl: window.location.href,
                userAgent: navigator.userAgent,
            });
            resendLastObservedTemplate("socket_open");
            setTimeout(() => sendPageContext("socket_open"), 400);
            setTimeout(() => probePowRuntime("socket_open_probe"), 1200);
            setTimeout(() => probePowRuntime("socket_open_probe_late"), 4000);
        };

        socket.onmessage = async (event) => {
            try {
                const message = JSON.parse(event.data);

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
                if (!requestId || !data?.url || !data?.body) {
                    return;
                }

                const blocker = getRequestBlocker();
                if (blocker) {
                    sendPageContext("request_blocked_preflight");
                    sendToServer(requestId, { error: blocker });
                    return;
                }

                const sanitizedBody = sanitizeTemplateBody(data.body || {});
                sendObservedHttp({
                    phase: "request",
                    pageUrl: window.location.href,
                    url: data.url,
                    method: data.method || "POST",
                    tag: inferDiagnosticTag(data.url),
                    isProxyRequest: true,
                    headers: normalizeHeaders(data.headers || {}),
                    body: sanitizedBody,
                });

                const controller = new AbortController();
                activeRequests.set(requestId, controller);

                try {
                    const resolvedHeaders = await prepareFreshPowHeaders(data.headers || {}, data.url);
                    const response = await fetch(data.url, {
                        method: "POST",
                        headers: {
                            ...resolvedHeaders,
                            [PROXY_REQUEST_HEADER]: "1",
                        },
                        body: JSON.stringify(sanitizedBody),
                        credentials: "include",
                        signal: controller.signal,
                    });

                    if (!response.ok || !response.body) {
                        const errorText = await response.text().catch(() => "");
                        sendToServer(requestId, {
                            error: {
                                message: errorText || `DeepSeek response error: ${response.status}`,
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
            } catch (error) {
                console.error("[DeepSeek Bridge] message error", error);
            }
        };

        socket.onclose = () => {
            activeRequests.forEach((controller) => controller.abort());
            activeRequests.clear();
            setTimeout(connect, 5000);
        };

        socket.onerror = () => {
            socket.close();
        };
    }

    function sendToSocket(payload) {
        if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify(payload));
        }
    }

    function sendToServer(requestId, data) {
        sendToSocket({
            request_id: requestId,
            data,
        });
    }

    function sendObservedHttp(payload) {
        if (!ENABLE_DIAGNOSTIC_TRACE) {
            return;
        }

        sendToSocket({
            type: "deepseek_observed_http",
            ...payload,
        });
    }

    function resendLastObservedTemplate(reason = "manual_resend") {
        if (!lastObservedTemplate?.url || !lastObservedTemplate?.body || !lastObservedTemplate?.chatSessionId) {
            return;
        }

        sendToSocket({
            type: "deepseek_request_template",
            url: lastObservedTemplate.url,
            headers: lastObservedTemplate.headers || {},
            body: lastObservedTemplate.body,
            pageUrl: window.location.href,
            chatSessionId: lastObservedTemplate.chatSessionId,
            displayName: deriveDisplayName({
                thinkingEnabled: lastObservedTemplate.body.thinking_enabled === true,
                searchEnabled: lastObservedTemplate.body.search_enabled === true,
            }),
            thinkingEnabled: lastObservedTemplate.body.thinking_enabled === true,
            searchEnabled: lastObservedTemplate.body.search_enabled === true,
            resendReason: reason,
        });
    }

    function sendPowRuntime(payload) {
        sendToSocket({
            type: "deepseek_pow_runtime",
            ...payload,
        });
    }

    function extractChatSessionIdFromUrl(url) {
        if (typeof url !== "string" || !url) {
            return null;
        }

        const match = url.match(/\/a\/chat\/s\/([^/?#]+)/);
        return match ? match[1] : null;
    }

    function deriveDisplayName({ thinkingEnabled = false, searchEnabled = false } = {}) {
        const labels = [];
        if (thinkingEnabled) labels.push("thinking");
        if (searchEnabled) labels.push("search");
        return labels.length > 0 ? `deepseek-web-${labels.join("-")}` : "deepseek-web";
    }

    function hasVisibleComposer() {
        return [...document.querySelectorAll("textarea")]
            .some((el) => {
                const rect = el.getBoundingClientRect();
                return rect.width > 20 && rect.height > 20;
            });
    }

    function detectContaminationReason() {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ").toLowerCase();
        if (/verify|captcha|challenge|waf/.test(text) && !hasVisibleComposer()) {
            return "human_verification_open";
        }
        return null;
    }

    function getModeFlags() {
        if (lastObservedTemplate?.body) {
            return {
                thinkingEnabled: lastObservedTemplate.body.thinking_enabled === true,
                searchEnabled: lastObservedTemplate.body.search_enabled === true,
            };
        }

        return {
            thinkingEnabled: false,
            searchEnabled: false,
        };
    }

    function getCurrentPageContext() {
        const pageUrl = window.location.href;
        const conversationId = extractChatSessionIdFromUrl(pageUrl);
        const contaminationReason = detectContaminationReason();
        const flags = getModeFlags();

        return {
            provider: "deepseek",
            pageUrl,
            conversationId,
            isConversationPage: Boolean(conversationId),
            isCleanDirect: !contaminationReason,
            contaminationReason,
            selectedModel: deriveDisplayName(flags),
            labels: [
                ...(flags.thinkingEnabled ? ["thinking"] : []),
                ...(flags.searchEnabled ? ["search"] : []),
            ],
            displayName: deriveDisplayName(flags),
            thinkingEnabled: flags.thinkingEnabled,
            searchEnabled: flags.searchEnabled,
        };
    }

    function sendPageContext(reason = "heartbeat") {
        const context = getCurrentPageContext();
        const signature = JSON.stringify(context);
        if (reason === "heartbeat" && signature === lastPageContextSignature) {
            return;
        }

        lastPageContextSignature = signature;
        sendToSocket({
            type: "page_context",
            reason,
            ...context,
        });
    }

    function schedulePageContextReport(reason = "change", delayMs = 200) {
        clearTimeout(pageContextReportTimer);
        pageContextReportTimer = setTimeout(() => sendPageContext(reason), delayMs);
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

    function tryParseBody(body) {
        if (typeof body !== "string") {
            return body ?? null;
        }

        try {
            return JSON.parse(body);
        } catch {
            return body;
        }
    }

    function sanitizeTemplateBody(body) {
        if (!body || typeof body !== "object") {
            return body ?? null;
        }

        return {
            ...body,
            ref_file_ids: [],
        };
    }

    function inferDiagnosticTag(urlString) {
        const lowerUrl = String(urlString || "").toLowerCase();
        if (lowerUrl.includes("/api/v0/chat/completion")) {
            return "completion";
        }
        if (lowerUrl.includes("create_po")) {
            return "create_pow";
        }
        if (lowerUrl.includes("pow")) {
            return "pow";
        }
        return "deepseek_http";
    }

    function shouldCaptureDiagnosticRequest(urlString) {
        const lowerUrl = String(urlString || "").toLowerCase();
        return (
            lowerUrl.includes("/api/v0/chat/completion")
            || lowerUrl.includes("create_po")
            || lowerUrl.includes("pow")
        );
    }

    function captureDiagnosticRequest({ urlString, method, headersLike, body, isProxyRequest }) {
        if (!shouldCaptureDiagnosticRequest(urlString)) {
            return;
        }

        sendObservedHttp({
            phase: "request",
            pageUrl: window.location.href,
            url: urlString,
            method: method || "GET",
            tag: inferDiagnosticTag(urlString),
            isProxyRequest: isProxyRequest === true,
            headers: normalizeHeaders(headersLike),
            body: tryParseBody(body),
        });
    }

    function getWebpackRequire() {
        if (cachedWebpackRequire) {
            return cachedWebpackRequire;
        }

        for (const key of Object.keys(window)) {
            if (!key.startsWith("webpackChunk")) {
                continue;
            }

            const chunk = window[key];
            if (!Array.isArray(chunk) || typeof chunk.push !== "function") {
                continue;
            }

            let webpackRequire = null;
            try {
                chunk.push([[`deepseek-bridge-${Date.now()}`], {}, (req) => {
                    webpackRequire = req;
                }]);
            } catch {
                webpackRequire = null;
            }

            if (webpackRequire) {
                cachedWebpackRequire = webpackRequire;
                return cachedWebpackRequire;
            }
        }

        return null;
    }

    function getPowStore() {
        if (cachedPowStore) {
            return cachedPowStore;
        }

        const webpackRequire = getWebpackRequire();
        if (!webpackRequire?.c) {
            return null;
        }

        for (const mod of Object.values(webpackRequire.c)) {
            const candidates = [];
            if (mod?.exports) {
                candidates.push(mod.exports);
                if (mod.exports.default) {
                    candidates.push(mod.exports.default);
                }
                if (typeof mod.exports === "object") {
                    candidates.push(...Object.values(mod.exports));
                }
            }

            for (const candidate of candidates) {
                if (
                    candidate
                    && typeof candidate.useProofOfWorkStore === "function"
                    && typeof candidate.useProofOfWorkStore.getState === "function"
                ) {
                    cachedPowStore = candidate.useProofOfWorkStore;
                    return cachedPowStore;
                }

                if (typeof candidate === "function" && typeof candidate.getState === "function") {
                    try {
                        const state = candidate.getState();
                        if (
                            state
                            && (
                                typeof state.preparePowByScene === "function"
                                || typeof state.prepareChallengeAndSolve === "function"
                                || typeof state.prepareAndStore === "function"
                            )
                        ) {
                            cachedPowStore = candidate;
                            return cachedPowStore;
                        }
                    } catch {
                        // Ignore broken store probes.
                    }
                }
            }
        }

        return null;
    }

    function tryDecodePowPayload(value) {
        if (typeof value !== "string" || value.length < 20) {
            return null;
        }

        const candidates = [value];
        const base64Normalized = value.replace(/-/g, "+").replace(/_/g, "/");
        if (base64Normalized !== value) {
            candidates.push(base64Normalized);
        }

        for (const candidate of candidates) {
            let padded = candidate;
            const mod = padded.length % 4;
            if (mod > 0) {
                padded += "=".repeat(4 - mod);
            }

            try {
                const decoded = atob(padded);
                const parsed = JSON.parse(decoded);
                if (
                    parsed
                    && typeof parsed === "object"
                    && parsed.algorithm
                    && parsed.challenge
                    && parsed.salt
                    && parsed.answer != null
                ) {
                    return {
                        raw: value,
                        parsed,
                    };
                }
            } catch {
                // Ignore non-base64/non-json strings.
            }
        }

        return null;
    }

    function findPowPayload(value, seen = new WeakSet(), depth = 0, path = "root") {
        if (depth > 6 || value == null) {
            return null;
        }

        if (typeof value === "string") {
            const decoded = tryDecodePowPayload(value);
            return decoded ? { ...decoded, path } : null;
        }

        if (typeof value !== "object") {
            return null;
        }

        if (seen.has(value)) {
            return null;
        }
        seen.add(value);

        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) {
                const found = findPowPayload(value[index], seen, depth + 1, `${path}[${index}]`);
                if (found) {
                    return found;
                }
            }
            return null;
        }

        for (const [key, nested] of Object.entries(value)) {
            if (/pow|challenge|answer|proof/i.test(key) && typeof nested === "string") {
                const decoded = tryDecodePowPayload(nested);
                if (decoded) {
                    return { ...decoded, path: `${path}.${key}` };
                }
            }

            const found = findPowPayload(nested, seen, depth + 1, `${path}.${key}`);
            if (found) {
                return found;
            }
        }

        return null;
    }

    function extractTargetPath(urlString) {
        try {
            return new URL(urlString, window.location.origin).pathname || "/api/v0/chat/completion";
        } catch {
            return "/api/v0/chat/completion";
        }
    }

    function listFunctionNames(value) {
        if (!value || typeof value !== "object") {
            return [];
        }

        return Object.keys(value)
            .filter((key) => typeof value[key] === "function")
            .sort();
    }

    function normalizePowChallenge(value) {
        if (!value || typeof value !== "object") {
            return null;
        }

        const challenge = value.challenge || value.biz_data?.challenge || value.bizData?.challenge || null;
        if (challenge && typeof challenge === "object" && challenge.challenge && challenge.salt) {
            return {
                algorithm: challenge.algorithm || "DeepSeekHashV1",
                challenge: challenge.challenge,
                salt: challenge.salt,
                signature: challenge.signature,
                target_path: challenge.target_path || challenge.targetPath || value.target_path || value.targetPath || null,
                difficulty: challenge.difficulty ?? value.difficulty ?? null,
            };
        }

        if (value.challenge && value.salt) {
            return {
                algorithm: value.algorithm || "DeepSeekHashV1",
                challenge: value.challenge,
                salt: value.salt,
                signature: value.signature,
                target_path: value.target_path || value.targetPath || null,
                difficulty: value.difficulty ?? null,
            };
        }

        return null;
    }

    function findPowChallenge(value, seen = new WeakSet(), depth = 0, path = "root") {
        if (depth > 6 || value == null) {
            return null;
        }

        const normalized = normalizePowChallenge(value);
        if (normalized) {
            return { challenge: normalized, path };
        }

        if (typeof value !== "object") {
            return null;
        }

        if (seen.has(value)) {
            return null;
        }
        seen.add(value);

        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) {
                const found = findPowChallenge(value[index], seen, depth + 1, `${path}[${index}]`);
                if (found) {
                    return found;
                }
            }
            return null;
        }

        for (const [key, nested] of Object.entries(value)) {
            const found = findPowChallenge(nested, seen, depth + 1, `${path}.${key}`);
            if (found) {
                return found;
            }
        }

        return null;
    }

    function normalizePowAnswer(value) {
        if (typeof value === "number" && Number.isFinite(value)) {
            return value;
        }

        if (typeof value === "string" && /^\d+$/.test(value)) {
            return Number(value);
        }

        if (value && typeof value === "object") {
            if (typeof value.answer === "number" && Number.isFinite(value.answer)) {
                return value.answer;
            }
            if (typeof value.answer === "string" && /^\d+$/.test(value.answer)) {
                return Number(value.answer);
            }
        }

        return null;
    }

    function findPowAnswer(value, seen = new WeakSet(), depth = 0, path = "root") {
        if (depth > 6 || value == null) {
            return null;
        }

        const direct = normalizePowAnswer(value);
        if (direct != null) {
            return { answer: direct, path };
        }

        if (typeof value !== "object") {
            return null;
        }

        if (seen.has(value)) {
            return null;
        }
        seen.add(value);

        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) {
                const found = findPowAnswer(value[index], seen, depth + 1, `${path}[${index}]`);
                if (found) {
                    return found;
                }
            }
            return null;
        }

        for (const [key, nested] of Object.entries(value)) {
            if (/answer/i.test(key)) {
                const maybe = normalizePowAnswer(nested);
                if (maybe != null) {
                    return { answer: maybe, path: `${path}.${key}` };
                }
            }

            const found = findPowAnswer(nested, seen, depth + 1, `${path}.${key}`);
            if (found) {
                return found;
            }
        }

        return null;
    }

    function buildPowHeader(challengePayload, answer, targetPath) {
        if (!challengePayload || answer == null) {
            return null;
        }

        const payload = {
            algorithm: challengePayload.algorithm || "DeepSeekHashV1",
            challenge: challengePayload.challenge,
            salt: challengePayload.salt,
            answer,
            signature: challengePayload.signature,
            target_path: challengePayload.target_path || targetPath || "/api/v0/chat/completion",
        };

        try {
            return btoa(JSON.stringify(payload));
        } catch {
            return null;
        }
    }

    function probePowRuntime(reason = "probe") {
        const powStore = getPowStore();
        if (!powStore?.getState) {
            sendPowRuntime({
                stage: "probe_store_missing",
                reason,
                pageUrl: window.location.href,
                found: false,
            });
            return;
        }

        const state = powStore.getState();
        sendPowRuntime({
            stage: "probe_state",
            reason,
            pageUrl: window.location.href,
            found: true,
            stateKeys: Object.keys(state || {}),
            functions: listFunctionNames(state).slice(0, 80),
        });
    }

    async function prepareFreshPowHeaders(headers, requestUrl) {
        const nextHeaders = {
            ...(headers || {}),
        };

        const powStore = getPowStore();
        if (!powStore?.getState) {
            if (!powRuntimeReported) {
                powRuntimeReported = true;
                sendPowRuntime({
                    stage: "store_missing",
                    pageUrl: window.location.href,
                    found: false,
                });
            }
            return nextHeaders;
        }

        const state = powStore.getState();
        if (!powRuntimeReported) {
            powRuntimeReported = true;
            sendPowRuntime({
                stage: "store_found",
                pageUrl: window.location.href,
                found: true,
                stateKeys: Object.keys(state || {}),
                functions: listFunctionNames(state).slice(0, 80),
            });
        }

        const targetPath = extractTargetPath(requestUrl);
        const sceneNames = ["completion_like", "completion"];
        const runAttempt = async (attemptName, runner) => {
            let result = null;
            try {
                result = await runner();
            } catch (error) {
                sendPowRuntime({
                    stage: "attempt_error",
                    pageUrl: window.location.href,
                    requestUrl,
                    attemptName,
                    error: error?.message || String(error),
                });
                return null;
            }

            const directPayload = findPowPayload(result);
            if (directPayload?.raw) {
                sendPowRuntime({
                    stage: "pow_prepared",
                    pageUrl: window.location.href,
                    requestUrl,
                    attemptName,
                    source: "return_value",
                    path: directPayload.path,
                });
                return directPayload.raw;
            }

            const challengeFromResult = findPowChallenge(result);
            if (challengeFromResult?.challenge) {
                const solverCandidates = [
                    ["retrieveAnswer", state.retrieveAnswer],
                    ["doSolveChallenge", state.doSolveChallenge],
                    ["solveChallenge", state.solveChallenge],
                ];

                for (const [solverName, solver] of solverCandidates) {
                    if (typeof solver !== "function") {
                        continue;
                    }

                    try {
                        const solved = await solver.call(state, challengeFromResult.challenge);
                        const solvedPayload = findPowPayload(solved);
                        if (solvedPayload?.raw) {
                            sendPowRuntime({
                                stage: "pow_prepared",
                                pageUrl: window.location.href,
                                requestUrl,
                                attemptName: `${attemptName}:${solverName}`,
                                source: "solver_return_value",
                                path: solvedPayload.path,
                            });
                            return solvedPayload.raw;
                        }

                        const answerFromSolver = findPowAnswer(solved);
                        if (answerFromSolver?.answer != null) {
                            const builtHeader = buildPowHeader(challengeFromResult.challenge, answerFromSolver.answer, targetPath);
                            if (builtHeader) {
                                sendPowRuntime({
                                    stage: "pow_prepared",
                                    pageUrl: window.location.href,
                                    requestUrl,
                                    attemptName: `${attemptName}:${solverName}`,
                                    source: "challenge_plus_answer",
                                    path: `${challengeFromResult.path}|${answerFromSolver.path}`,
                                });
                                return builtHeader;
                            }
                        }
                    } catch (error) {
                        sendPowRuntime({
                            stage: "attempt_error",
                            pageUrl: window.location.href,
                            requestUrl,
                            attemptName: `${attemptName}:${solverName}`,
                            error: error?.message || String(error),
                        });
                    }
                }
            }

            const latestState = powStore.getState();
            const payloadFromState = findPowPayload(latestState);
            if (payloadFromState?.raw) {
                sendPowRuntime({
                    stage: "pow_prepared",
                    pageUrl: window.location.href,
                    requestUrl,
                    attemptName,
                    source: "store_state",
                    path: payloadFromState.path,
                });
                return payloadFromState.raw;
            }

            const challengeFromState = findPowChallenge(latestState);
            const answerFromState = findPowAnswer(latestState);
            if (challengeFromState?.challenge && answerFromState?.answer != null) {
                const builtHeader = buildPowHeader(challengeFromState.challenge, answerFromState.answer, targetPath);
                if (builtHeader) {
                    sendPowRuntime({
                        stage: "pow_prepared",
                        pageUrl: window.location.href,
                        requestUrl,
                        attemptName,
                        source: "store_state_challenge_plus_answer",
                        path: `${challengeFromState.path}|${answerFromState.path}`,
                    });
                    return builtHeader;
                }
            }

            return null;
        };

        const attempts = [
            ...sceneNames.map((scene) => [`preparePowByScene(${scene})`, () => state.preparePowByScene?.(scene)]),
            ...sceneNames.map((scene) => [`prepareAndStore(${scene})`, () => state.prepareAndStore?.(scene)]),
            ...sceneNames.map((scene) => [`getChallengeByScene(${scene})`, () => state.getChallengeByScene?.(scene)]),
            ["preparePow(targetPath)", () => state.preparePow?.(targetPath)],
            ["preparePow({scene,targetPath})", () => state.preparePow?.({ scene: "completion_like", targetPath })],
            ["prepareChallengeAndSolve(targetPath)", () => state.prepareChallengeAndSolve?.(targetPath)],
            ["prepareChallengeAndSolve({scene,targetPath})", () => state.prepareChallengeAndSolve?.({ scene: "completion_like", targetPath })],
            ["preparePowChallengeAndSolve(targetPath)", () => state.preparePowChallengeAndSolve?.(targetPath)],
            ["preparePowChallengeAndSolve({scene,targetPath})", () => state.preparePowChallengeAndSolve?.({ scene: "completion_like", targetPath })],
            ["getChallengeAndSolve(targetPath)", () => state.getChallengeAndSolve?.(targetPath)],
            ["getChallengeAndSolve({scene,targetPath})", () => state.getChallengeAndSolve?.({ scene: "completion_like", targetPath })],
        ];

        for (const [attemptName, attempt] of attempts) {
            const preparedHeader = await runAttempt(attemptName, attempt);
            if (preparedHeader) {
                nextHeaders["x-ds-pow-response"] = preparedHeader;
                return nextHeaders;
            }
        }

        sendPowRuntime({
            stage: "pow_prepare_failed",
            pageUrl: window.location.href,
            found: false,
            requestUrl,
            functions: listFunctionNames(state).slice(0, 80),
        });
        return nextHeaders;
    }

    async function readResponsePreview(response, maxChars = 4000) {
        if (!response) {
            return "";
        }

        if (!response.body || typeof response.body.getReader !== "function") {
            return (await response.text().catch(() => "")).slice(0, maxChars);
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

    async function captureDiagnosticResponse({ urlString, method, response, isProxyRequest }) {
        if (!shouldCaptureDiagnosticRequest(urlString) || !response) {
            return;
        }

        const preview = await readResponsePreview(response.clone()).catch(() => "");
        sendObservedHttp({
            phase: "response",
            pageUrl: window.location.href,
            url: urlString,
            method: method || "GET",
            tag: inferDiagnosticTag(urlString),
            status: Number(response.status) || 0,
            isProxyRequest: isProxyRequest === true,
            contentType: response.headers?.get("content-type") || "",
            bodyPreview: preview,
        });
    }

    function captureTemplate(url, headersLike, rawBody) {
        try {
            const headers = normalizeHeaders(headersLike);
            const parsedBody = tryParseBody(rawBody);
            if (!parsedBody || typeof parsedBody !== "object") {
                return;
            }
            const sanitizedBody = sanitizeTemplateBody(parsedBody);

            const chatSessionId = sanitizedBody.chat_session_id || extractChatSessionIdFromUrl(window.location.href);
            if (!chatSessionId || typeof sanitizedBody.prompt !== "string") {
                return;
            }

            lastObservedTemplate = {
                url,
                headers,
                body: sanitizedBody,
                chatSessionId,
            };

            sendToSocket({
                type: "deepseek_request_template",
                url,
                headers,
                body: sanitizedBody,
                pageUrl: window.location.href,
                chatSessionId,
                displayName: deriveDisplayName({
                    thinkingEnabled: sanitizedBody.thinking_enabled === true,
                    searchEnabled: sanitizedBody.search_enabled === true,
                }),
                thinkingEnabled: sanitizedBody.thinking_enabled === true,
                searchEnabled: sanitizedBody.search_enabled === true,
            });
            schedulePageContextReport("deepseek_request");
        } catch (error) {
            console.warn("[DeepSeek Bridge] template capture skipped", error);
        }
    }

    function getRequestBlocker() {
        const context = getCurrentPageContext();
        if (!context.isConversationPage) {
            return "DeepSeek is not focused on a chat session yet. Open the target DeepSeek chat window first.";
        }
        if (context.contaminationReason) {
            return "DeepSeek is currently showing a verification or unavailable state. Restore the normal chat page first.";
        }
        if (!lastObservedTemplate?.headers?.Authorization && !lastObservedTemplate?.headers?.authorization) {
            return "DeepSeek auth headers have not been captured yet. Send one manual message in this chat page first.";
        }
        return null;
    }

    const originalFetch = window.fetch;
    window.fetch = function (...args) {
        const input = args[0];
        const init = args[1];
        const url = input instanceof Request ? input.url : String(input || "");
        const method = (init?.method || input?.method || "GET").toUpperCase();
        const headers = init?.headers || input?.headers;
        const proxyRequest = isProxyRequest(headers);

        if (!proxyRequest && method === "POST" && url.includes("/api/v0/chat/completion")) {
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

        const responsePromise = originalFetch.apply(this, args);
        if (!proxyRequest && shouldCaptureDiagnosticRequest(url)) {
            responsePromise
                .then((response) => captureDiagnosticResponse({
                    urlString: url,
                    method,
                    response,
                    isProxyRequest: false,
                }))
                .catch(() => {
                    // Ignore diagnostic response capture failures.
                });
        }

        return responsePromise;
    };

    const xhrOpen = XMLHttpRequest.prototype.open;
    const xhrSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    const xhrSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url) {
        this.__deepseekBridge = {
            method: (method || "GET").toUpperCase(),
            url: String(url || ""),
            headers: {},
        };
        return xhrOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (key, value) {
        if (this.__deepseekBridge) {
            this.__deepseekBridge.headers[key] = value;
        }
        return xhrSetRequestHeader.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function (body) {
        if (
            this.__deepseekBridge
            && this.__deepseekBridge.method === "POST"
            && this.__deepseekBridge.url.includes("/api/v0/chat/completion")
            && !isProxyRequest(this.__deepseekBridge.headers)
        ) {
            captureTemplate(this.__deepseekBridge.url, this.__deepseekBridge.headers, body);
        }

        if (this.__deepseekBridge && !isProxyRequest(this.__deepseekBridge.headers)) {
            captureDiagnosticRequest({
                urlString: this.__deepseekBridge.url,
                method: this.__deepseekBridge.method,
                headersLike: this.__deepseekBridge.headers,
                body,
                isProxyRequest: false,
            });
        }

        if (this.__deepseekBridge && shouldCaptureDiagnosticRequest(this.__deepseekBridge.url)) {
            this.addEventListener("loadend", () => {
                if (isProxyRequest(this.__deepseekBridge?.headers)) {
                    return;
                }

                sendObservedHttp({
                    phase: "response",
                    pageUrl: window.location.href,
                    url: this.__deepseekBridge.url,
                    method: this.__deepseekBridge.method,
                    tag: inferDiagnosticTag(this.__deepseekBridge.url),
                    status: Number(this.status) || 0,
                    isProxyRequest: false,
                    contentType: this.getResponseHeader("content-type") || "",
                    bodyPreview: String(this.responseText || "").slice(0, 4000),
                });
            }, { once: true });
        }

        return xhrSend.apply(this, arguments);
    };

    window.addEventListener("popstate", () => schedulePageContextReport("popstate"));
    window.addEventListener("focus", () => schedulePageContextReport("focus"));
    document.addEventListener("visibilitychange", () => schedulePageContextReport("visibilitychange"));

    setInterval(() => sendPageContext("heartbeat"), 3000);
    connect();
})();

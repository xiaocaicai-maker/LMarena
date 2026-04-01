const crypto = require("crypto");

const { formatMessagesToPrompt } = require("./common/messageFormatter");
const { createGeminiMetadata } = require("./state/geminiState");

function cloneRequestPayload(requestPayload) {
  return JSON.parse(JSON.stringify(requestPayload || []));
}

function sanitizeHeaders(headers = {}) {
  const forbiddenPatterns = [
    /^cookie$/i,
    /^content-length$/i,
    /^host$/i,
    /^origin$/i,
    /^priority$/i,
    /^referer$/i,
    /^sec-/i,
    /^:/,
    /^x-gemini-bridge-proxy$/i,
  ];

  const next = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (!key || value == null || value === "") {
      continue;
    }

    if (forbiddenPatterns.some((pattern) => pattern.test(key))) {
      continue;
    }

    next[key] = value;
  }

  if (!Object.keys(next).some((key) => /^content-type$/i.test(key))) {
    next["Content-Type"] = "application/x-www-form-urlencoded;charset=utf-8";
  }

  return next;
}

function nextRequestId(existingUrl) {
  try {
    const url = new URL(existingUrl);
    const current = Number.parseInt(url.searchParams.get("_reqid") || "", 10);
    if (Number.isFinite(current)) {
      return current + 100000;
    }
  } catch {
    // Ignore URL parse issues and fall back to a fresh request id.
  }

  return Math.floor(Date.now() % 90000) + 10000;
}

function buildRequestUrl(existingUrl) {
  const url = new URL(existingUrl);
  url.searchParams.set("_reqid", String(nextRequestId(existingUrl)));
  return url.toString();
}

function buildGeminiChatRequest({ messages, requestTemplate, conversationId = null, currentState = null }) {
  if (!requestTemplate?.url || !requestTemplate?.requestPayload || !requestTemplate?.formData?.at) {
    throw new Error("Missing Gemini request template.");
  }

  const recentMessages = Array.isArray(messages) ? messages.slice(-3) : [];
  const promptContent = formatMessagesToPrompt(recentMessages);
  const requestPayload = cloneRequestPayload(requestTemplate.requestPayload);
  const messageContent = Array.isArray(requestPayload[0]) ? [...requestPayload[0]] : [];
  const metadata = createGeminiMetadata(
    currentState?.metadata
    || requestTemplate.metadata
    || requestPayload[2]
  );
  if (conversationId && !metadata[0]) {
    metadata[0] = conversationId;
  }
  if (currentState?.replyId && !metadata[1]) {
    metadata[1] = currentState.replyId;
  }
  if (currentState?.candidateId && !metadata[2]) {
    metadata[2] = currentState.candidateId;
  }

  // Gemini stores uploaded attachments inside the first message payload.
  // Reset the full message shell so we never replay a captured file token.
  messageContent[0] = promptContent;
  messageContent[1] = 0;
  messageContent[2] = null;
  messageContent[3] = null;
  messageContent[4] = null;
  messageContent[5] = null;
  messageContent[6] = 0;
  messageContent.length = 7;
  requestPayload[0] = messageContent;
  requestPayload[2] = metadata;
  requestPayload[7] = 1;

  const requestUuid = crypto.randomUUID().toUpperCase();
  if (requestPayload.length <= 59) {
    requestPayload.length = 60;
  }
  requestPayload[59] = requestUuid;

  const nextHeaders = sanitizeHeaders(requestTemplate.headers || {});
  nextHeaders["x-goog-ext-525005358-jspb"] = `["${requestUuid}",1]`;

  const nextFormData = {
    ...(requestTemplate.formData || {}),
    "f.req": JSON.stringify([
      null,
      JSON.stringify(requestPayload),
    ]),
  };

  return {
    conversationId: conversationId || metadata[0] || requestTemplate.conversationId || null,
    requestData: {
      provider: "gemini",
      method: "POST",
      url: buildRequestUrl(requestTemplate.url),
      headers: nextHeaders,
      body: new URLSearchParams(nextFormData).toString(),
    },
  };
}

module.exports = {
  buildGeminiChatRequest,
};

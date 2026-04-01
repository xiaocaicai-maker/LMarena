const { formatMessagesToPrompt } = require("./common/messageFormatter");
const { prepareDeepSeekProxyHeaders } = require("./deepseekPow");

function sanitizeHeaders(headers = {}) {
  const forbiddenPatterns = [
    /^cookie$/i,
    /^content-length$/i,
    /^host$/i,
    /^origin$/i,
    /^priority$/i,
    /^referer$/i,
    /^sec-/i,
    /^:/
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

  if (!Object.keys(next).some((key) => /^accept$/i.test(key))) {
    next.Accept = "text/event-stream";
  }

  if (!Object.keys(next).some((key) => /^content-type$/i.test(key))) {
    next["Content-Type"] = "application/json";
  }

  return next;
}

async function buildDeepSeekChatRequest({ messages, chatSessionId, requestTemplate, authHeaders }) {
  if (!requestTemplate?.url || !requestTemplate?.body) {
    throw new Error("Missing DeepSeek request template.");
  }

  const recentMessages = Array.isArray(messages) ? messages.slice(-3) : [];
  const promptContent = formatMessagesToPrompt(recentMessages);
  const templateBody = requestTemplate.body || {};
  const resolvedChatSessionId =
    chatSessionId
    || requestTemplate.chatSessionId
    || templateBody.chat_session_id
    || null;

  const currentParentMessageId = Number(templateBody.parent_message_id);
  if (!Number.isFinite(currentParentMessageId)) {
    const error = new Error("DeepSeek is still anchoring this chat from the first manual turn. Wait until that manual reply fully finishes, then retry.");
    error.type = "continuation_anchor_pending";
    throw error;
  }

  const nextParentMessageId = Number.isFinite(currentParentMessageId)
    ? currentParentMessageId + 2
    : null;

  const sanitizedHeaders = sanitizeHeaders(authHeaders);
  const resolvedHeaders = await prepareDeepSeekProxyHeaders({
    requestUrl: requestTemplate.url,
    authHeaders,
    baseHeaders: sanitizedHeaders,
  });

  return {
    conversationId: resolvedChatSessionId,
    nextParentMessageId,
    requestData: {
      provider: "deepseek",
      url: requestTemplate.url,
      headers: resolvedHeaders,
      body: {
        ...templateBody,
        chat_session_id: resolvedChatSessionId,
        prompt: promptContent,
        // Never replay attachment ids captured from a manual browser turn.
        ref_file_ids: [],
      },
    },
  };
}

module.exports = {
  buildDeepSeekChatRequest,
};

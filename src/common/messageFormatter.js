function normalizeMessageContent(message) {
  if (!message || typeof message !== "object") {
    return "";
  }

  if (typeof message.content === "string") {
    return message.content;
  }

  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part?.type === "text") {
          return part.text || "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }

  return "";
}

function formatMessagesToPrompt(messages) {
  if (!Array.isArray(messages)) {
    return "";
  }

  return messages
    .map((msg) => normalizeMessageContent(msg))
    .filter(Boolean)
    .join("\n\n");
}

module.exports = {
  formatMessagesToPrompt,
  normalizeMessageContent,
};

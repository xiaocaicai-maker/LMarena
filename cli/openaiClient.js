const DEFAULT_BASE_URL = process.env.ARENA_BRIDGE_BASE_URL || "http://127.0.0.1:61011/v1";
const DEFAULT_MODEL = process.env.ARENA_BRIDGE_MODEL || "deepseek-current";
const DEFAULT_API_KEY = process.env.ARENA_BRIDGE_API_KEY || "123456";
const DEFAULT_MAX_RETRIES = Number(process.env.ARENA_BRIDGE_MAX_RETRIES || 2);
const DEFAULT_RETRY_BASE_MS = Number(process.env.ARENA_BRIDGE_RETRY_BASE_MS || 1200);
const DEFAULT_STREAM_START_IDLE_MS = Number(process.env.ARENA_BRIDGE_STREAM_START_IDLE_MS || 60000);
const DEFAULT_STREAM_CHUNK_IDLE_MS = Number(process.env.ARENA_BRIDGE_STREAM_CHUNK_IDLE_MS || 15000);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readErrorPayload(response) {
  const text = await response.text().catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: text || `HTTP ${response.status}` } };
  }
}

function buildStreamCompletion(fullContent, model = DEFAULT_MODEL) {
  return {
    id: `stream-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: fullContent,
        },
        finish_reason: "stop",
      },
    ],
  };
}

async function readWithIdleTimeout(reader, timeoutMs) {
  let timeoutId = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          const error = new Error(`Stream stalled for ${timeoutMs}ms while waiting for the next chunk.`);
          error.code = "STREAM_IDLE_TIMEOUT";
          error.status = 504;
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

async function readStreamedCompletion(response, onDelta, model = DEFAULT_MODEL) {
  if (!response.body) {
    throw new Error("Missing response body for streamed completion");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullContent = "";

  while (true) {
    let readResult;
    try {
      readResult = await readWithIdleTimeout(
        reader,
        fullContent.trim() ? DEFAULT_STREAM_CHUNK_IDLE_MS : DEFAULT_STREAM_START_IDLE_MS
      );
    } catch (error) {
      if (error?.code === "STREAM_IDLE_TIMEOUT") {
        void reader.cancel().catch(() => {});
        if (fullContent.trim()) {
          return buildStreamCompletion(fullContent, model);
        }
        error.retryable = false;
      }
      throw error;
    }

    const { value, done } = readResult;
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop() || "";

    for (const event of events) {
      const lines = event.split(/\r?\n/);
      for (const line of lines) {
        if (!line.startsWith("data: ")) {
          continue;
        }

        const payloadText = line.slice(6).trim();
        if (!payloadText) {
          continue;
        }
        if (payloadText === "[DONE]") {
          if (!fullContent.trim()) {
            const error = new Error("Upstream returned an empty streamed completion.");
            error.status = 502;
            error.retryable = true;
            throw error;
          }
          return buildStreamCompletion(fullContent, model);
        }

        let payload;
        try {
          payload = JSON.parse(payloadText);
        } catch {
          continue;
        }

        if (payload?.error) {
          const error = new Error(payload.error.message || "Streamed response error");
          error.status = payload.error.code || 500;
          error.payload = payload;
          throw error;
        }

        const delta = payload?.choices?.[0]?.delta?.content || "";
        if (!delta) {
          continue;
        }

        fullContent += delta;
        if (typeof onDelta === "function") {
          onDelta(delta, payload);
        }
      }
    }
  }

  if (!fullContent.trim()) {
    const error = new Error("Upstream returned an empty streamed completion.");
    error.status = 502;
    error.retryable = true;
    throw error;
  }

  return buildStreamCompletion(fullContent, model);
}

function isRetriableCompletionError(error) {
  if (error?.retryable === true) {
    return true;
  }

  const status = Number(error?.status) || 0;
  return [408, 425, 429, 500, 502, 503, 504].includes(status);
}

async function createChatCompletion({
  messages,
  model = DEFAULT_MODEL,
  temperature = 0.2,
  sessionId = null,
  stream = false,
  onDelta = null,
}) {
  for (let attempt = 0; attempt <= DEFAULT_MAX_RETRIES; attempt += 1) {
    let response;
    try {
      response = await fetch(`${DEFAULT_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${DEFAULT_API_KEY}`,
        },
        body: JSON.stringify({
          model,
          temperature,
          stream,
          messages,
          session_id: sessionId,
        }),
      });
    } catch (error) {
      if (attempt < DEFAULT_MAX_RETRIES) {
        const waitMs = DEFAULT_RETRY_BASE_MS * (attempt + 1);
        await sleep(waitMs);
        continue;
      }
      throw error;
    }

    if (response.ok) {
      try {
        if (stream) {
          return await readStreamedCompletion(response, onDelta, model);
        }
        return await response.json().catch(() => ({}));
      } catch (error) {
        if (attempt < DEFAULT_MAX_RETRIES && isRetriableCompletionError(error)) {
          const waitMs = DEFAULT_RETRY_BASE_MS * (attempt + 1);
          await sleep(waitMs);
          continue;
        }
        throw error;
      }
    }

    const payload = await readErrorPayload(response);
    const message = payload?.error?.message || `HTTP ${response.status}`;
    const retryAfterMs = Number(payload?.error?.retry_after_ms) || 0;

    if ([408, 425, 429, 500, 502, 503, 504].includes(response.status) && attempt < DEFAULT_MAX_RETRIES) {
      const jitterMs = Math.floor(Math.random() * 250);
      const waitMs = retryAfterMs > 0
        ? retryAfterMs + 250
        : (DEFAULT_RETRY_BASE_MS * (attempt + 1)) + jitterMs;
      await sleep(waitMs);
      continue;
    }

    const error = new Error(message);
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
}

module.exports = {
  createChatCompletion,
  DEFAULT_API_KEY,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
};

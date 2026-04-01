const fs = require("fs");
const path = require("path");

const DEFAULT_HEADERS = {
  Accept: "*/*",
  "Content-Type": "application/json",
  "x-client-platform": "web",
  "x-client-version": "1.7.1",
  "x-client-locale": "zh_CN",
  "x-client-timezone-offset": "28800",
  "x-app-version": "20241129.1",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0",
};

const wasmPath = path.join(__dirname, "vendor", "sha3_wasm_bg.7b9ca65ddd.wasm");
let wasmInstancePromise = null;

function getHeader(headers, key) {
  if (!headers || !key) {
    return null;
  }

  const wanted = String(key).toLowerCase();
  for (const [candidateKey, value] of Object.entries(headers)) {
    if (String(candidateKey).toLowerCase() === wanted && value != null && value !== "") {
      return value;
    }
  }

  return null;
}

function setHeader(headers, key, value) {
  if (!key || value == null || value === "") {
    return;
  }

  const wanted = String(key).toLowerCase();
  for (const candidateKey of Object.keys(headers)) {
    if (String(candidateKey).toLowerCase() === wanted) {
      headers[candidateKey] = value;
      return;
    }
  }

  headers[key] = value;
}

function buildChallengeHeaders(authHeaders = {}) {
  const authorization = getHeader(authHeaders, "authorization");
  if (!authorization) {
    const error = new Error("DeepSeek authorization header is missing.");
    error.type = "auth_template_missing";
    throw error;
  }

  const headers = {};
  for (const [key, fallbackValue] of Object.entries(DEFAULT_HEADERS)) {
    setHeader(headers, key, getHeader(authHeaders, key) || fallbackValue);
  }

  setHeader(headers, "Authorization", authorization);
  return headers;
}

function extractTargetPath(requestUrl) {
  if (typeof requestUrl !== "string" || !requestUrl) {
    return "/api/v0/chat/completion";
  }

  try {
    const parsed = new URL(requestUrl);
    return `${parsed.pathname || ""}${parsed.search || ""}` || "/api/v0/chat/completion";
  } catch {
    return requestUrl.startsWith("/") ? requestUrl : "/api/v0/chat/completion";
  }
}

async function getWasmExports() {
  if (!wasmInstancePromise) {
    wasmInstancePromise = fs.promises.readFile(wasmPath)
      .then((buffer) => WebAssembly.instantiate(buffer, { wbg: {} }))
      .then(({ instance }) => instance.exports);
  }

  return wasmInstancePromise;
}

async function requestPowChallenge({ requestUrl, authHeaders }) {
  const targetPath = extractTargetPath(requestUrl);
  const response = await fetch("https://chat.deepseek.com/api/v0/chat/create_pow_challenge", {
    method: "POST",
    headers: buildChallengeHeaders(authHeaders),
    body: JSON.stringify({
      target_path: targetPath,
    }),
  });

  const rawText = await response.text();
  let parsed;
  try {
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const error = new Error(rawText || `DeepSeek create_pow_challenge failed: ${response.status}`);
    error.type = "deepseek_pow_prepare_failed";
    error.status = response.status;
    throw error;
  }

  const challenge = parsed?.data?.biz_data?.challenge || parsed?.data?.challenge || parsed?.challenge || null;
  if (!challenge) {
    const error = new Error("DeepSeek create_pow_challenge did not return a usable challenge.");
    error.type = "deepseek_pow_prepare_failed";
    error.status = 502;
    throw error;
  }

  return {
    targetPath,
    challenge,
  };
}

async function solvePowChallenge(challenge) {
  if (challenge?.algorithm !== "DeepSeekHashV1") {
    const error = new Error(`Unsupported DeepSeek PoW algorithm: ${challenge?.algorithm || "unknown"}`);
    error.type = "deepseek_pow_prepare_failed";
    error.status = 502;
    throw error;
  }

  const exports = await getWasmExports();
  const memory = exports.memory;
  const alloc = exports.__wbindgen_export_0;
  const addToStackPointer = exports.__wbindgen_add_to_stack_pointer;
  const wasmSolve = exports.wasm_solve;

  if (
    !(memory instanceof WebAssembly.Memory)
    || typeof alloc !== "function"
    || typeof addToStackPointer !== "function"
    || typeof wasmSolve !== "function"
  ) {
    const error = new Error("DeepSeek PoW solver exports are incomplete.");
    error.type = "deepseek_pow_prepare_failed";
    error.status = 502;
    throw error;
  }

  const prefix = `${challenge.salt}_${challenge.expire_at}_`;
  const encodeString = (value) => {
    const buffer = Buffer.from(String(value), "utf8");
    const ptr = alloc(buffer.length, 1);
    new Uint8Array(memory.buffer).set(buffer, ptr);
    return [ptr, buffer.length];
  };

  const [challengePtr, challengeLen] = encodeString(challenge.challenge);
  const [prefixPtr, prefixLen] = encodeString(prefix);
  const retPtr = addToStackPointer(-16);

  wasmSolve(retPtr, challengePtr, challengeLen, prefixPtr, prefixLen, Number(challenge.difficulty));

  const view = new DataView(memory.buffer);
  const status = view.getInt32(retPtr, true);
  const answer = view.getFloat64(retPtr + 8, true);
  addToStackPointer(16);

  if (status === 0 || !Number.isFinite(answer)) {
    const error = new Error("DeepSeek PoW solver could not find a valid answer.");
    error.type = "deepseek_pow_prepare_failed";
    error.status = 502;
    throw error;
  }

  return Math.trunc(answer);
}

async function prepareDeepSeekProxyHeaders({ requestUrl, authHeaders, baseHeaders = {} }) {
  const headers = {
    ...(baseHeaders || {}),
  };
  const { targetPath, challenge } = await requestPowChallenge({
    requestUrl,
    authHeaders,
  });
  const answer = await solvePowChallenge(challenge);
  const payload = {
    algorithm: challenge.algorithm,
    challenge: challenge.challenge,
    salt: challenge.salt,
    answer,
    signature: challenge.signature,
    target_path: challenge.target_path || targetPath,
  };

  setHeader(headers, "x-ds-pow-response", Buffer.from(JSON.stringify(payload)).toString("base64"));
  return headers;
}

module.exports = {
  prepareDeepSeekProxyHeaders,
};

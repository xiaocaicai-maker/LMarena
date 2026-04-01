const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { exec, execFile, execFileSync } = require("child_process");
const { TextDecoder } = require("util");

const MAX_FILE_OUTPUT = 20000;
const MAX_DIR_ENTRIES = 200;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_FILES = 200;
const MAX_DIFF_LINES = 4000;
const DEFAULT_READ_FILE_RANGE_LINES = 200;
const DEFAULT_MAX_LIST_DEPTH = 2;
const MAX_TEXT_FILE_BYTES = 1024 * 1024;
const MAX_OUTLINE_ITEMS = 200;
const MAX_REPOSITORY_MAP_FILES = 120;
const MAX_CHECKPOINTS = 12;
const MAX_BATCH_READ_FILES = 12;
const DEFAULT_HTTP_TIMEOUT_MS = 30000;
const utf8Decoder = new TextDecoder("utf-8");
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const utf16LeDecoder = new TextDecoder("utf-16le");
const gbkDecoder = new TextDecoder("gbk");
const DEFAULT_IGNORED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  "vendor",
  ".venv",
  "venv",
  "out",
  "target",
  ".turbo",
  ".cache",
]);
const IGNORE_FILE_NAMES = [".gitignore", ".cursorignore", ".clineignore"];
const PATH_CONTROL_CHAR_ESCAPE_SUFFIX = {
  "\u0008": "b",
  "\t": "t",
  "\n": "n",
  "\u000B": "v",
  "\f": "f",
  "\r": "r",
};

function stripTextBom(text) {
  return String(text || "").replace(/^\uFEFF/, "");
}

function looksLikeUtf16Le(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.length % 2 !== 0) {
    return false;
  }

  if (buffer[0] === 0xFF && buffer[1] === 0xFE) {
    return true;
  }

  const scanLength = Math.min(buffer.length, 512);
  const pairCount = Math.floor(scanLength / 2);
  let oddNulls = 0;
  let evenNulls = 0;

  for (let index = 0; index < pairCount * 2; index += 2) {
    if (buffer[index] === 0x00) {
      evenNulls += 1;
    }
    if (buffer[index + 1] === 0x00) {
      oddNulls += 1;
    }
  }

  const threshold = Math.max(2, Math.floor(pairCount * 0.2));
  return oddNulls >= threshold || evenNulls >= threshold;
}

function isStrictUtf8(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return true;
  }
  try {
    strictUtf8Decoder.decode(buffer);
    return true;
  } catch {
    return false;
  }
}

function scoreDecodedCommandText(text) {
  const normalized = String(text || "");
  let score = 0;

  const replacementMatches = normalized.match(/\uFFFD/g);
  const controlMatches = normalized.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g);
  const mojibakeMatches = normalized.match(/[ÃÂ锟鈥銆€�]/g);
  const cjkMatches = normalized.match(/[\u3400-\u9FFF]/g);
  const printableMatches = normalized.match(/[A-Za-z0-9\u4E00-\u9FFF]/g);

  score -= (replacementMatches?.length || 0) * 120;
  score -= (controlMatches?.length || 0) * 20;
  score -= (mojibakeMatches?.length || 0) * 12;
  score += (cjkMatches?.length || 0) * 2;
  score += (printableMatches?.length || 0) * 0.08;
  if (normalized.trim()) {
    score += 4;
  }

  return score;
}

function decodeCommandOutput(rawOutput) {
  if (rawOutput === undefined || rawOutput === null) {
    return "";
  }

  if (typeof rawOutput === "string") {
    return stripTextBom(rawOutput);
  }

  const buffer = Buffer.isBuffer(rawOutput)
    ? rawOutput
    : (
      rawOutput instanceof Uint8Array
        ? Buffer.from(rawOutput)
        : Buffer.from(String(rawOutput))
    );

  if (buffer.length === 0) {
    return "";
  }

  const candidates = [];
  const hasUtf8Bom = buffer.length >= 3
    && buffer[0] === 0xEF
    && buffer[1] === 0xBB
    && buffer[2] === 0xBF;
  const strictUtf8 = hasUtf8Bom || isStrictUtf8(buffer);
  const likelyUtf16Le = looksLikeUtf16Le(buffer);

  candidates.push({
    encoding: "utf-8",
    bonus: strictUtf8 ? 120 : -40,
    text: stripTextBom(utf8Decoder.decode(buffer)),
  });
  candidates.push({
    encoding: "gbk",
    bonus: strictUtf8 ? 0 : 32,
    text: stripTextBom(gbkDecoder.decode(buffer)),
  });

  if (likelyUtf16Le) {
    candidates.push({
      encoding: "utf-16le",
      bonus: 140,
      text: stripTextBom(utf16LeDecoder.decode(buffer)),
    });
  }

  candidates.sort((left, right) => {
    const leftScore = scoreDecodedCommandText(left.text) + left.bonus;
    const rightScore = scoreDecodedCommandText(right.text) + right.bonus;
    return rightScore - leftScore;
  });

  return candidates[0]?.text || "";
}

function normalizePathFragment(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

function normalizeToolName(toolName) {
  return String(toolName || "")
    .trim()
    .replace(/\\+/g, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s\-/.]+/g, "_")
    .toLowerCase();
}

function getFirstDefined(source, keys) {
  for (const key of keys) {
    if (source?.[key] !== undefined && source[key] !== null && source[key] !== "") {
      return source[key];
    }
  }
  return undefined;
}

function escapeRegex(text) {
  return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globPatternToRegexSource(pattern) {
  let source = "";

  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    const nextChar = pattern[index + 1];

    if (char === "*") {
      if (nextChar === "*") {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
      continue;
    }

    if (char === "?") {
      source += "[^/]";
      continue;
    }

    source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }

  return source;
}

function createPathGlobRegex(pattern) {
  const normalized = normalizePathFragment(pattern);
  const source = globPatternToRegexSource(normalized);
  return new RegExp(`(?:^|/)${source}$`, "i");
}

function compileIgnorePattern(patternText) {
  const trimmed = String(patternText || "").trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }

  const negated = trimmed.startsWith("!");
  let pattern = negated ? trimmed.slice(1) : trimmed;
  const rootAnchored = pattern.startsWith("/");
  pattern = rootAnchored ? pattern.slice(1) : pattern;
  const directoryOnly = pattern.endsWith("/");
  pattern = directoryOnly ? pattern.slice(0, -1) : pattern;
  pattern = pattern.trim();
  if (!pattern) {
    return null;
  }

  const hasSlash = pattern.includes("/");
  const globSource = globPatternToRegexSource(pattern);

  let regexSource;
  if (!hasSlash && !rootAnchored) {
    regexSource = directoryOnly
      ? `(?:^|/)${globSource}(?:/|$)`
      : `(?:^|/)${globSource}$`;
  } else {
    const prefix = rootAnchored ? "^" : "(?:^|/)";
    regexSource = directoryOnly
      ? `${prefix}${globSource}(?:/|$)`
      : `${prefix}${globSource}$`;
  }

  return {
    negated,
    regex: new RegExp(regexSource, "i"),
  };
}

function loadIgnoreRules(rootPath) {
  const rules = [];
  for (const fileName of IGNORE_FILE_NAMES) {
    const ignorePath = path.join(rootPath, fileName);
    if (!fs.existsSync(ignorePath)) {
      continue;
    }

    let content;
    try {
      content = fs.readFileSync(ignorePath, "utf8");
    } catch {
      continue;
    }

    for (const line of content.split(/\r?\n/)) {
      const compiled = compileIgnorePattern(line);
      if (compiled) {
        rules.push(compiled);
      }
    }
  }
  return rules;
}

function createToolRuntime({ workspaceRoot, extraReadRoots = [] }) {
  const root = path.resolve(workspaceRoot);
  const changeState = {
    originals: new Map(),
    changes: [],
    observedVersions: new Map(),
    checkpoints: [],
  };
  const ignoreRules = loadIgnoreRules(root);

  function isInsideRoot(candidateRoot, targetPath) {
    return targetPath === candidateRoot || targetPath.startsWith(`${candidateRoot}${path.sep}`);
  }

  function isReadablePath(targetPath) {
    return path.isAbsolute(targetPath);
  }

  function normalizeRelativePath(targetPath) {
    const resolved = path.resolve(targetPath);
    if (isInsideRoot(root, resolved)) {
      return path.relative(root, resolved).replace(/\\/g, "/") || ".";
    }
    return resolved;
  }

  function repairLikelyCorruptedPathValue(value) {
    if (typeof value !== "string") {
      return value;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      return trimmed;
    }

    if (!/[\u0008\t\n\u000B\f\r]/.test(trimmed)) {
      return trimmed;
    }

    return trimmed.replace(/[\u0008\t\n\u000B\f\r]/g, (char) => `\\${PATH_CONTROL_CHAR_ESCAPE_SUFFIX[char] || ""}`);
  }

  function resolveWorkspacePath(inputPath = ".") {
    const normalizedInputPath = repairLikelyCorruptedPathValue(String(inputPath || "."));
    const resolved = path.resolve(root, normalizedInputPath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Path escapes workspace: ${normalizedInputPath}`);
    }
    return resolved;
  }

  function resolveReadablePath(inputPath = ".") {
    const trimmed = repairLikelyCorruptedPathValue(String(inputPath || ".").trim() || ".");
    const resolved = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(root, trimmed);
    if (!isReadablePath(resolved)) {
      throw new Error(`Path is not readable: ${inputPath}`);
    }
    return resolved;
  }

  function getExtraReadRoots() {
    return [];
  }

  function getReadableRoots() {
    return ["*"];
  }

  function setExtraReadRoots(nextRoots = []) {
    return [];
  }

  function formatForModel(value) {
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    if (text.length <= MAX_FILE_OUTPUT) {
      return {
        text,
        truncated: false,
      };
    }
    return {
      text: `${text.slice(0, MAX_FILE_OUTPUT)}\n... [truncated ${text.length - MAX_FILE_OUTPUT} chars]`,
      truncated: true,
    };
  }

  function detectLineEnding(text) {
    return String(text || "").includes("\r\n") ? "\r\n" : "\n";
  }

  function splitLinesPreserveIntent(text) {
    return String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  }

  function computeContentVersionToken(text) {
    return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 16);
  }

  function recordObservedVersion(targetPath, content) {
    const version = computeContentVersionToken(content);
    changeState.observedVersions.set(targetPath, version);
    return version;
  }

  function isMutationProtectedPath(targetPath) {
    const relativePath = normalizeRelativePath(targetPath);
    if (relativePath === ".") {
      return false;
    }

    const segments = relativePath.split("/").filter(Boolean);
    return segments.some((segment) => DEFAULT_IGNORED_DIR_NAMES.has(segment)) || isIgnoredByRules(relativePath);
  }

  function shouldBypassMutationGuards(args = {}) {
    return args?.force === true || args?.allowIgnored === true || args?.allowGenerated === true;
  }

  function runPreMutationHooks(targetPath, args = {}, operation = "edit") {
    if (!targetPath) {
      return {
        ok: true,
        checks: [],
      };
    }

    const checks = [];
    const blockedByProtection = isMutationProtectedPath(targetPath);
    if (blockedByProtection && !shouldBypassMutationGuards(args)) {
      throw new Error(
        `Refusing to ${operation} ignored/generated path ${normalizeRelativePath(targetPath)}. If the user explicitly requested it, retry with force: true.`
      );
    }

    if (blockedByProtection) {
      checks.push({
        name: "generated_path_guard",
        ok: true,
        bypassed: true,
      });
    }

    return {
      ok: true,
      checks,
    };
  }

  function buildValidationResult(checks = []) {
    const normalizedChecks = checks.filter(Boolean);
    return {
      ok: normalizedChecks.every((item) => item.ok !== false),
      checks: normalizedChecks,
    };
  }

  function runJsonValidation(targetPath, content) {
    try {
      JSON.parse(content);
      return {
        name: "json_parse",
        ok: true,
        target: normalizeRelativePath(targetPath),
      };
    } catch (error) {
      return {
        name: "json_parse",
        ok: false,
        target: normalizeRelativePath(targetPath),
        message: error.message,
      };
    }
  }

  function runNodeSyntaxValidation(targetPath) {
    try {
      execFileSync(process.execPath, ["--check", targetPath], {
        cwd: root,
        timeout: 15000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        name: "node_syntax_check",
        ok: true,
        target: normalizeRelativePath(targetPath),
      };
    } catch (error) {
      const stderrText = decodeCommandOutput(error?.stderr || error?.stdout || error?.message || "").trim();
      return {
        name: "node_syntax_check",
        ok: false,
        target: normalizeRelativePath(targetPath),
        message: stderrText || String(error.message || "node --check failed"),
      };
    }
  }

  function runPostMutationHooks(targetPath, content) {
    const extension = path.extname(targetPath).toLowerCase();
    const fileName = path.basename(targetPath).toLowerCase();
    const checks = [];

    if (extension === ".json" || fileName === "package.json") {
      checks.push(runJsonValidation(targetPath, content));
    }

    if ([".js", ".cjs", ".mjs"].includes(extension)) {
      checks.push(runNodeSyntaxValidation(targetPath));
    }

    return buildValidationResult(checks);
  }

  function getObservedVersion(targetPath) {
    return changeState.observedVersions.get(targetPath) || null;
  }

  function resolveExpectedVersion(args = {}, targetPath = null) {
    const explicit = getFirstDefined(args, ["expectedVersion", "baseVersion", "version", "ifMatch"]);
    if (explicit) {
      return String(explicit).trim();
    }
    if (targetPath) {
      return getObservedVersion(targetPath);
    }
    return null;
  }

  function assertExpectedVersion(targetPath, currentContent, args = {}) {
    const expectedVersion = resolveExpectedVersion(args, targetPath);
    const actualVersion = computeContentVersionToken(currentContent);

    if (expectedVersion && expectedVersion !== actualVersion) {
      throw new Error(
        `Version mismatch for ${normalizeRelativePath(targetPath)}. Expected ${expectedVersion}, found ${actualVersion}. Re-read the file before editing.`
      );
    }

    return {
      expectedVersion,
      actualVersion,
    };
  }

  function writeTextFileAtomic(targetPath, content) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tempPath = path.join(
      path.dirname(targetPath),
      `.${path.basename(targetPath)}.codex-${process.pid}-${Date.now()}.tmp`
    );

    fs.writeFileSync(tempPath, content, "utf8");
    try {
      fs.renameSync(tempPath, targetPath);
    } catch (error) {
      fs.copyFileSync(tempPath, targetPath);
      fs.rmSync(tempPath, { force: true });
    }
  }

  function findChangedLineWindow(beforeText, afterText) {
    const beforeLines = splitLinesPreserveIntent(beforeText);
    const afterLines = splitLinesPreserveIntent(afterText);
    let prefix = 0;

    while (
      prefix < beforeLines.length
      && prefix < afterLines.length
      && beforeLines[prefix] === afterLines[prefix]
    ) {
      prefix += 1;
    }

    let suffix = 0;
    while (
      suffix < beforeLines.length - prefix
      && suffix < afterLines.length - prefix
      && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }

    const startLine = Math.max(1, prefix + 1);
    const beforeEndLine = Math.max(startLine, beforeLines.length - suffix);
    const afterEndLine = Math.max(startLine, afterLines.length - suffix);

    return {
      startLine,
      beforeEndLine,
      afterEndLine,
      totalLinesBefore: beforeLines.length,
      totalLinesAfter: afterLines.length,
    };
  }

  function buildVerificationPreview(content, startLine, endLine, padding = 3) {
    const lines = splitLinesPreserveIntent(content);
    const totalLines = lines.length;
    const previewStartLine = Math.max(1, Math.min(totalLines, startLine) - padding);
    const previewEndLine = Math.min(totalLines, Math.max(endLine, startLine) + padding);
    const excerpt = lines.slice(previewStartLine - 1, previewEndLine).join("\n");
    const formatted = formatForModel(excerpt);

    return {
      startLine: previewStartLine,
      endLine: previewEndLine,
      totalLines,
      truncated: formatted.truncated,
      excerpt: formatted.text,
    };
  }

  function buildPostEditVerification({ targetPath, beforeContent, afterContent, suggestedReadRange = null }) {
    const window = suggestedReadRange || findChangedLineWindow(beforeContent, afterContent);
    const versionAfter = recordObservedVersion(targetPath, afterContent);
    const versionBefore = computeContentVersionToken(beforeContent);

    return {
      versionBefore,
      versionAfter,
      verification: buildVerificationPreview(afterContent, window.startLine, window.endLine),
    };
  }

  function normalizeBooleanish(value) {
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "number") {
      return value !== 0;
    }
    const normalized = String(value ?? "").trim().toLowerCase();
    if (!normalized) {
      return null;
    }
    if (["true", "1", "yes", "y", "on"].includes(normalized)) {
      return true;
    }
    if (["false", "0", "no", "n", "off"].includes(normalized)) {
      return false;
    }
    return null;
  }

  function normalizeIntegerish(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.trunc(value);
    }
    const normalized = String(value ?? "").trim();
    if (!normalized) {
      return null;
    }
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }

  function splitCommandArguments(value) {
    const raw = String(value ?? "").trim();
    if (!raw) {
      return [];
    }

    const matches = raw.match(/"[^"]*"|'[^']*'|`[^`]*`|\S+/g) || [];
    return matches.map((part) => part.replace(/^['"`]|['"`]$/g, ""));
  }

function unwrapCommandToken(value) {
  const text = String(value ?? "").trim();
  if (!text) {
    return "";
  }

    const markdownLinkMatch = text.match(/^\[[^\]]+\]\((https?:\/\/[^)\s]+)\)$/i);
    if (markdownLinkMatch) {
      return markdownLinkMatch[1];
    }

    const bracketedUrlMatch = text.match(/^\[(https?:\/\/[^\]\s]+)\]$/i);
    if (bracketedUrlMatch) {
      return bracketedUrlMatch[1];
    }

  return text;
}

function parseMaybeJsonValue(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "object") {
    return value;
  }

  const text = String(value).trim();
  if (!text) {
    return undefined;
  }

  if ((text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"))) {
    try {
      return JSON.parse(text);
    } catch {
      return value;
    }
  }

  return value;
}

  function readTextFile(targetPath) {
    return fs.readFileSync(targetPath, "utf8");
  }

  function readFileBuffer(targetPath) {
    return fs.readFileSync(targetPath);
  }

  function isLikelyBinary(buffer) {
    const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
    for (const byte of sample) {
      if (byte === 0) {
        return true;
      }
    }
    return false;
  }

  function isIgnoredByRules(relativePath) {
    const normalized = normalizePathFragment(relativePath);
    let ignored = false;

    for (const rule of ignoreRules) {
      if (rule.regex.test(normalized)) {
        ignored = !rule.negated;
      }
    }

    return ignored;
  }

  function ensureOriginalSnapshot(targetPath) {
    if (changeState.originals.has(targetPath)) {
      return changeState.originals.get(targetPath);
    }

    let snapshot;
    if (!fs.existsSync(targetPath)) {
      snapshot = { exists: false, type: "missing", content: null };
    } else {
      const stat = fs.statSync(targetPath);
      if (stat.isDirectory()) {
        snapshot = { exists: true, type: "dir", content: null };
      } else {
        snapshot = { exists: true, type: "file", content: readTextFile(targetPath) };
      }
    }

    changeState.originals.set(targetPath, snapshot);
    return snapshot;
  }

  function readCurrentPathSnapshot(targetPath) {
    if (!fs.existsSync(targetPath)) {
      return { exists: false, type: "missing", content: null };
    }

    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      return { exists: true, type: "dir", content: null };
    }

    return { exists: true, type: "file", content: readTextFile(targetPath) };
  }

  function applyStoredSnapshot(targetPath, snapshot) {
    const currentExists = fs.existsSync(targetPath);
    if (!snapshot?.exists) {
      if (currentExists) {
        const stat = fs.statSync(targetPath);
        if (stat.isDirectory()) {
          fs.rmSync(targetPath, { recursive: true, force: false });
        } else {
          fs.rmSync(targetPath, { force: false });
        }
      }
      changeState.observedVersions.delete(targetPath);
      return;
    }

    if (snapshot.type === "dir") {
      if (currentExists && !fs.statSync(targetPath).isDirectory()) {
        fs.rmSync(targetPath, { force: false });
      }
      fs.mkdirSync(targetPath, { recursive: true });
      changeState.observedVersions.delete(targetPath);
      return;
    }

    if (currentExists && fs.statSync(targetPath).isDirectory()) {
      fs.rmSync(targetPath, { recursive: true, force: false });
    }
    writeTextFileAtomic(targetPath, String(snapshot.content ?? ""));
    recordObservedVersion(targetPath, String(snapshot.content ?? ""));
  }

  function createCheckpointId() {
    return `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function listTrackedPaths() {
    return [...changeState.originals.keys()].sort((left, right) => left.localeCompare(right));
  }

  function createCheckpoint(label = null) {
    const entries = listTrackedPaths().map((targetPath) => ({
      targetPath,
      path: normalizeRelativePath(targetPath),
      snapshot: readCurrentPathSnapshot(targetPath),
    }));

    const checkpoint = {
      id: createCheckpointId(),
      label: label ? String(label).trim() : null,
      createdAt: new Date().toISOString(),
      entries,
    };

    changeState.checkpoints.push(checkpoint);
    if (changeState.checkpoints.length > MAX_CHECKPOINTS) {
      changeState.checkpoints.shift();
    }

    return {
      id: checkpoint.id,
      label: checkpoint.label,
      createdAt: checkpoint.createdAt,
      trackedPaths: entries.map((entry) => entry.path),
      trackedFileCount: entries.length,
      changedFiles: new Set(changeState.changes.map((change) => change.path)).size,
    };
  }

  function listCheckpoints() {
    return changeState.checkpoints.map((checkpoint) => ({
      id: checkpoint.id,
      label: checkpoint.label,
      createdAt: checkpoint.createdAt,
      trackedFileCount: checkpoint.entries.length,
      paths: checkpoint.entries.map((entry) => entry.path),
    }));
  }

  function restoreSnapshotEntries(entries, reason) {
    const restoredPaths = [];

    for (const entry of entries) {
      const beforeSnapshot = readCurrentPathSnapshot(entry.targetPath);
      applyStoredSnapshot(entry.targetPath, entry.snapshot);
      const afterSnapshot = readCurrentPathSnapshot(entry.targetPath);
      restoredPaths.push(entry.path);

      const beforeContent = beforeSnapshot.type === "file" ? beforeSnapshot.content : null;
      const afterContent = afterSnapshot.type === "file" ? afterSnapshot.content : null;
      const summary = `Restored ${entry.path} from ${reason}`;

      if (beforeContent !== null || afterContent !== null) {
        recordChange({
          targetPath: entry.targetPath,
          operation: "restore_checkpoint",
          beforeContent: beforeContent ?? "",
          afterContent: afterContent ?? "",
          summary,
        });
      } else if (
        beforeSnapshot.exists !== afterSnapshot.exists
        || beforeSnapshot.type !== afterSnapshot.type
      ) {
        recordChange({
          targetPath: entry.targetPath,
          operation: "restore_checkpoint",
          summary,
        });
      }
    }

    return restoredPaths;
  }

  function restoreCheckpoint(selector = "last") {
    const normalizedSelector = String(selector || "last").trim();
    let checkpoint = null;

    if (!normalizedSelector || normalizedSelector === "last") {
      checkpoint = changeState.checkpoints[changeState.checkpoints.length - 1] || null;
    } else {
      checkpoint = changeState.checkpoints.find(
        (item) => item.id === normalizedSelector || item.label === normalizedSelector
      ) || null;
    }

    if (!checkpoint) {
      throw new Error("Checkpoint not found");
    }

    const restoredPaths = restoreSnapshotEntries(checkpoint.entries, `checkpoint ${checkpoint.label || checkpoint.id}`);
    return {
      id: checkpoint.id,
      label: checkpoint.label,
      createdAt: checkpoint.createdAt,
      restoredPaths,
      restoredCount: restoredPaths.length,
    };
  }

  function restoreSessionStart() {
    const entries = listTrackedPaths().map((targetPath) => ({
      targetPath,
      path: normalizeRelativePath(targetPath),
      snapshot: changeState.originals.get(targetPath),
    }));

    if (entries.length === 0) {
      return {
        restoredPaths: [],
        restoredCount: 0,
      };
    }

    const restoredPaths = restoreSnapshotEntries(entries, "session start");
    return {
      restoredPaths,
      restoredCount: restoredPaths.length,
    };
  }

  function getCheckpointSummary() {
    const latest = changeState.checkpoints[changeState.checkpoints.length - 1] || null;
    return {
      count: changeState.checkpoints.length,
      latestId: latest?.id || null,
      latestLabel: latest?.label || null,
      latestCreatedAt: latest?.createdAt || null,
    };
  }

  function createUnifiedDiff(relativePath, beforeText, afterText) {
    if (beforeText === afterText) {
      return `No textual changes for ${relativePath}.`;
    }

    const beforeLines = String(beforeText ?? "").split("\n");
    const afterLines = String(afterText ?? "").split("\n");

    if (beforeLines.length + afterLines.length > MAX_DIFF_LINES) {
      return [
        `--- a/${relativePath}`,
        `+++ b/${relativePath}`,
        `# diff omitted because the file is too large (${beforeLines.length} -> ${afterLines.length} lines)`,
      ].join("\n");
    }

    let prefix = 0;
    while (
      prefix < beforeLines.length
      && prefix < afterLines.length
      && beforeLines[prefix] === afterLines[prefix]
    ) {
      prefix += 1;
    }

    let suffix = 0;
    while (
      suffix < beforeLines.length - prefix
      && suffix < afterLines.length - prefix
      && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }

    const contextStart = Math.max(0, prefix - 3);
    const beforeEnd = beforeLines.length - suffix;
    const afterEnd = afterLines.length - suffix;
    const contextBefore = beforeLines.slice(contextStart, prefix);
    const removed = beforeLines.slice(prefix, beforeEnd);
    const added = afterLines.slice(prefix, afterEnd);
    const contextAfter = afterLines.slice(afterEnd, Math.min(afterLines.length, afterEnd + 3));

    const beforeCount = removed.length || 1;
    const afterCount = added.length || 1;
    const hunkStartBefore = contextStart + 1;
    const hunkStartAfter = contextStart + 1;

    const lines = [
      `--- a/${relativePath}`,
      `+++ b/${relativePath}`,
      `@@ -${hunkStartBefore},${beforeCount} +${hunkStartAfter},${afterCount} @@`,
      ...contextBefore.map((line) => ` ${line}`),
      ...removed.map((line) => `-${line}`),
      ...added.map((line) => `+${line}`),
      ...contextAfter.map((line) => ` ${line}`),
    ];

    return lines.join("\n");
  }

  function recordChange({ targetPath, operation, beforeContent = null, afterContent = null, summary, metadata = null }) {
    const relativePath = normalizeRelativePath(targetPath);
    const diff = typeof beforeContent === "string" || typeof afterContent === "string"
      ? createUnifiedDiff(relativePath, beforeContent ?? "", afterContent ?? "")
      : null;

    const change = {
      path: relativePath,
      operation,
      summary,
      diff,
      metadata,
      recordedAt: new Date().toISOString(),
    };

    changeState.changes.push(change);
    return change;
  }

  function commitTextEdit({
    targetPath,
    args,
    operation,
    beforeContent,
    afterContent,
    summary,
    metadata = null,
    suggestedReadRange = null,
  }) {
    const preHooks = runPreMutationHooks(targetPath, args, operation);
    const versionCheck = assertExpectedVersion(targetPath, beforeContent, args);
    ensureOriginalSnapshot(targetPath);
    writeTextFileAtomic(targetPath, afterContent);
    const change = recordChange({
      targetPath,
      operation,
      beforeContent,
      afterContent,
      summary,
      metadata,
    });
    const verificationResult = buildPostEditVerification({
      targetPath,
      beforeContent,
      afterContent,
      suggestedReadRange,
    });
    const postHooks = runPostMutationHooks(targetPath, afterContent);

    return {
      change,
      expectedVersion: versionCheck.expectedVersion,
      versionBefore: verificationResult.versionBefore,
      versionAfter: verificationResult.versionAfter,
      verification: verificationResult.verification,
      hooks: {
        pre: preHooks,
        post: postHooks,
      },
    };
  }

  function applyExactReplacements(original, patches) {
    let updated = original;
    let replacements = 0;

    for (const patch of patches) {
      const find = String(patch?.find ?? "");
      if (!find) {
        throw new Error("apply_patch requires every patch to include non-empty find text");
      }

      const replace = String(patch?.replace ?? "");
      const replaceAll = patch?.all === true;

      if (replaceAll) {
        const next = updated.split(find).join(replace);
        if (next !== updated) {
          replacements += updated.split(find).length - 1;
          updated = next;
        }
      } else {
        const index = updated.indexOf(find);
        if (index !== -1) {
          updated = `${updated.slice(0, index)}${replace}${updated.slice(index + find.length)}`;
          replacements += 1;
        }
      }
    }

    return { updated, replacements };
  }

  function replaceLineRange(originalText, startLine, endLine, replacementText) {
    const eol = detectLineEnding(originalText);
    const originalLines = splitLinesPreserveIntent(originalText);
    const totalLinesBefore = originalLines.length;

    if (startLine < 1) {
      throw new Error("replace_range_in_file requires startLine >= 1");
    }
    if (endLine < startLine) {
      throw new Error("replace_range_in_file requires endLine >= startLine");
    }
    if (startLine > totalLinesBefore || endLine > totalLinesBefore) {
      throw new Error(`replace_range_in_file range ${startLine}-${endLine} is outside the file (${totalLinesBefore} lines)`);
    }

    const replacementLines = splitLinesPreserveIntent(replacementText);
    const updatedLines = [
      ...originalLines.slice(0, startLine - 1),
      ...replacementLines,
      ...originalLines.slice(endLine),
    ];

    return {
      updated: updatedLines.join(eol),
      replacedLines: endLine - startLine + 1,
      insertedLines: replacementLines.length,
      totalLinesBefore,
      totalLinesAfter: updatedLines.length,
    };
  }

  function insertAtLine(originalText, lineNumber, content, position = "before") {
    const eol = detectLineEnding(originalText);
    const originalLines = splitLinesPreserveIntent(originalText);
    const totalLinesBefore = originalLines.length;
    const normalizedPosition = String(position || "before").toLowerCase();
    const offset = normalizedPosition === "after" ? 1 : 0;
    const insertionIndex = Math.max(0, Math.min(totalLinesBefore, lineNumber - 1 + offset));
    const insertedLines = splitLinesPreserveIntent(content);
    const updatedLines = [
      ...originalLines.slice(0, insertionIndex),
      ...insertedLines,
      ...originalLines.slice(insertionIndex),
    ];

    return {
      updated: updatedLines.join(eol),
      insertedAtLine: insertionIndex + 1,
      insertedLines: insertedLines.length,
      totalLinesBefore,
      totalLinesAfter: updatedLines.length,
    };
  }

  function createLineNumberResolver(text) {
    const lineStarts = [0];
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] === "\n") {
        lineStarts.push(index + 1);
      }
    }

    return function lineNumberAt(position) {
      let low = 0;
      let high = lineStarts.length - 1;

      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        if (lineStarts[middle] <= position) {
          low = middle + 1;
        } else {
          high = middle - 1;
        }
      }

      return Math.max(1, high + 1);
    };
  }

  function detectLanguageFromPath(targetPath) {
    const extension = path.extname(String(targetPath || "")).toLowerCase();
    const fileName = path.basename(String(targetPath || "")).toLowerCase();

    if ([".js", ".cjs", ".mjs", ".jsx"].includes(extension)) {
      return "javascript";
    }
    if ([".ts", ".tsx", ".cts", ".mts"].includes(extension)) {
      return "typescript";
    }
    if (extension === ".py") {
      return "python";
    }
    if (extension === ".go") {
      return "go";
    }
    if (extension === ".rs") {
      return "rust";
    }
    if ([".java"].includes(extension)) {
      return "java";
    }
    if ([".cs"].includes(extension)) {
      return "csharp";
    }
    if ([".json", ".jsonc"].includes(extension) || fileName === "package.json") {
      return "json";
    }
    return extension.replace(/^\./, "") || "text";
  }

  function pushOutlineMatches(entries, text, resolver, regex, kind, nameGroup = 1) {
    regex.lastIndex = 0;
    let match = regex.exec(text);
    while (match) {
      const name = match[nameGroup] || match.groups?.name;
      if (name) {
        entries.push({
          kind,
          name,
          line: resolver(match.index),
        });
      }
      match = regex.exec(text);
    }
  }

  function buildFileOutline(text, language) {
    const resolver = createLineNumberResolver(text);
    const entries = [];
    const totalLines = text.split("\n").length;
    const allLines = text.split("\n");

    if (language === "javascript" || language === "typescript") {
      pushOutlineMatches(entries, text, resolver, /^[ \t]*export\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/gm, "class");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*class\s+([A-Za-z_$][\w$]*)/gm, "class");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm, "function");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm, "function");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm, "function");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm, "variable");
      if (language === "typescript") {
        pushOutlineMatches(entries, text, resolver, /^[ \t]*export\s+interface\s+([A-Za-z_$][\w$]*)/gm, "interface");
        pushOutlineMatches(entries, text, resolver, /^[ \t]*interface\s+([A-Za-z_$][\w$]*)/gm, "interface");
        pushOutlineMatches(entries, text, resolver, /^[ \t]*export\s+type\s+([A-Za-z_$][\w$]*)\s*=/gm, "type");
        pushOutlineMatches(entries, text, resolver, /^[ \t]*type\s+([A-Za-z_$][\w$]*)\s*=/gm, "type");
        pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/gm, "enum");
      }
    } else if (language === "python") {
      pushOutlineMatches(entries, text, resolver, /^[ \t]*class\s+([A-Za-z_][\w]*)\b/gm, "class");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*def\s+([A-Za-z_][\w]*)\s*\(/gm, "function");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*async\s+def\s+([A-Za-z_][\w]*)\s*\(/gm, "function");
    } else if (language === "go") {
      pushOutlineMatches(entries, text, resolver, /^[ \t]*type\s+([A-Za-z_][\w]*)\s+struct\b/gm, "struct");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*type\s+([A-Za-z_][\w]*)\s+interface\b/gm, "interface");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/gm, "function");
    } else if (language === "rust") {
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:pub\s+)?struct\s+([A-Za-z_][\w]*)\b/gm, "struct");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:pub\s+)?enum\s+([A-Za-z_][\w]*)\b/gm, "enum");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:pub\s+)?trait\s+([A-Za-z_][\w]*)\b/gm, "trait");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:pub\s+)?fn\s+([A-Za-z_][\w]*)\s*\(/gm, "function");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*impl\s+([A-Za-z_][\w]*)\b/gm, "impl");
    } else if (language === "java" || language === "csharp") {
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:public|private|protected|internal|abstract|static|final|sealed|\s)*class\s+([A-Za-z_][\w]*)\b/gm, "class");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:public|private|protected|internal|abstract|static|final|sealed|\s)*interface\s+([A-Za-z_][\w]*)\b/gm, "interface");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:public|private|protected|internal|abstract|static|final|sealed|\s)*enum\s+([A-Za-z_][\w]*)\b/gm, "enum");
      pushOutlineMatches(entries, text, resolver, /^[ \t]*(?:public|private|protected|internal|static|async|virtual|override|final|\s)+[A-Za-z_<>\[\],?]+\s+([A-Za-z_][\w]*)\s*\([^;\n]*\)\s*\{/gm, "method");
    } else if (language === "json") {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }

      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const key of Object.keys(parsed).slice(0, MAX_OUTLINE_ITEMS)) {
          entries.push({
            kind: "key",
            name: key,
            line: 1,
          });
        }
      }
    }

    const deduped = [];
    const seen = new Set();
    for (const entry of entries) {
      const fingerprint = `${entry.kind}:${entry.name}:${entry.line}`;
      if (seen.has(fingerprint)) {
        continue;
      }
      seen.add(fingerprint);
      deduped.push(entry);
    }

    deduped.sort((left, right) => {
      if (left.line !== right.line) {
        return left.line - right.line;
      }
      if (left.kind !== right.kind) {
        return left.kind.localeCompare(right.kind);
      }
      return left.name.localeCompare(right.name);
    });

    for (let index = 0; index < deduped.length; index += 1) {
      const current = deduped[index];
      const next = deduped[index + 1];
      current.startLine = current.line;
      let endLine = next ? Math.max(current.line, next.line - 1) : totalLines;
      while (endLine > current.startLine && String(allLines[endLine - 1] || "").trim() === "") {
        endLine -= 1;
      }
      current.endLine = endLine;
    }

    return deduped;
  }

  function isSourceLikePath(relativePath) {
    const extension = path.extname(relativePath).toLowerCase();
    return [
      ".js", ".cjs", ".mjs", ".jsx",
      ".ts", ".tsx", ".cts", ".mts",
      ".py", ".go", ".rs", ".java", ".cs",
      ".json", ".jsonc", ".yml", ".yaml",
      ".md", ".css", ".scss", ".html",
    ].includes(extension) || path.basename(relativePath).toLowerCase() === "package.json";
  }

  function buildRepositoryMapEntries(targetPath, options = {}) {
    const files = [];
    gatherSearchFiles(targetPath, true, files, {
      includeIgnored: options.includeIgnored === true,
    });

    const maxFiles = Math.min(Number(options.maxFiles) || 40, MAX_REPOSITORY_MAP_FILES);
    const includeSymbols = options.includeSymbols !== false;
    const maxSymbolsPerFile = Math.min(Number(options.maxSymbolsPerFile) || 5, 12);
    const results = [];

    for (const file of files) {
      if (results.length >= maxFiles) {
        break;
      }
      if (!isSourceLikePath(file.relativePath)) {
        continue;
      }

      let buffer;
      try {
        buffer = readFileBuffer(file.absolutePath);
      } catch {
        continue;
      }
      if (buffer.length > MAX_TEXT_FILE_BYTES || isLikelyBinary(buffer)) {
        continue;
      }

      const content = buffer.toString("utf8");
      const language = detectLanguageFromPath(file.absolutePath);
      const entry = {
        path: file.relativePath,
        language,
        totalLines: content.split("\n").length,
      };

      if (includeSymbols) {
        const symbols = buildFileOutline(content, language);
        if (symbols.length > 0) {
          entry.symbols = symbols.slice(0, maxSymbolsPerFile);
          entry.symbolCount = symbols.length;
        } else {
          entry.symbols = [];
          entry.symbolCount = 0;
        }
      }

      results.push(entry);
    }

    return {
      files: results,
      truncated: results.length >= maxFiles,
    };
  }

  function replaceWholeWordOccurrences(text, fromName, toName, options = {}) {
    const source = String(text ?? "");
    const oldName = String(fromName ?? "").trim();
    if (!oldName) {
      throw new Error("rename requires a non-empty old symbol name");
    }
    const newName = String(toName ?? "").trim();
    if (!newName) {
      throw new Error("rename requires a non-empty new symbol name");
    }

    const flags = options.caseSensitive === false ? "gi" : "g";
    const matcher = new RegExp(`\\b${escapeRegex(oldName)}\\b`, flags);
    let replacements = 0;
    const updated = source.replace(matcher, () => {
      replacements += 1;
      return newName;
    });

    return { updated, replacements };
  }

  function resolveImportCandidates(baseFilePath, specifier) {
    const baseDirectory = path.dirname(baseFilePath);
    const normalizedSpecifier = String(specifier || "").trim();
    if (!normalizedSpecifier.startsWith(".")) {
      return [];
    }

    const rawTarget = path.resolve(baseDirectory, normalizedSpecifier);
    const extension = path.extname(rawTarget).toLowerCase();
    const candidates = new Set();

    if (extension) {
      candidates.add(rawTarget);
    } else {
      for (const suffix of [
        ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs",
        ".py", ".go", ".rs", ".java", ".cs", ".json",
      ]) {
        candidates.add(`${rawTarget}${suffix}`);
      }
      for (const suffix of [
        "index.js", "index.jsx", "index.ts", "index.tsx", "index.mjs", "index.cjs",
        "index.py", "index.go", "index.rs", "index.java", "index.cs", "index.json",
      ]) {
        candidates.add(path.join(rawTarget, suffix));
      }
    }

    return [...candidates].filter((candidate) => fs.existsSync(candidate));
  }

  function collectFileRelationships(targetPath, content, language) {
    const imports = [];
    const addImport = (specifier, kind) => {
      const resolved = resolveImportCandidates(targetPath, specifier).map((candidate) => normalizeRelativePath(candidate));
      imports.push({
        kind,
        specifier,
        resolvedPaths: resolved,
      });
    };

    if (language === "javascript" || language === "typescript") {
      const patterns = [
        { regex: /^[ \t]*import[\s\S]*?from\s+["']([^"']+)["']/gm, kind: "import" },
        { regex: /^[ \t]*import\s+["']([^"']+)["']/gm, kind: "import" },
        { regex: /^[ \t]*export[\s\S]*?from\s+["']([^"']+)["']/gm, kind: "export" },
        { regex: /require\(\s*["']([^"']+)["']\s*\)/g, kind: "require" },
      ];

      for (const { regex, kind } of patterns) {
        regex.lastIndex = 0;
        let match = regex.exec(content);
        while (match) {
          addImport(match[1], kind);
          match = regex.exec(content);
        }
      }
    } else if (language === "python") {
      const fromRegex = /^[ \t]*from\s+(\.[\w.]+)\s+import\s+/gm;
      fromRegex.lastIndex = 0;
      let match = fromRegex.exec(content);
      while (match) {
        addImport(match[1], "import");
        match = fromRegex.exec(content);
      }
    }

    const deduped = [];
    const seen = new Set();
    for (const item of imports) {
      const fingerprint = `${item.kind}:${item.specifier}:${item.resolvedPaths.join(",")}`;
      if (seen.has(fingerprint)) {
        continue;
      }
      seen.add(fingerprint);
      deduped.push(item);
    }

    return deduped;
  }

  function makeSuggestedReadRange(startLine, endLine, totalLines, padding = 10) {
    const normalizedStart = Math.max(1, Number(startLine) || 1);
    const normalizedEnd = Math.max(normalizedStart, Number(endLine) || normalizedStart);
    const normalizedTotal = Math.max(normalizedEnd, Number(totalLines) || normalizedEnd);
    return {
      startLine: Math.max(1, normalizedStart - padding),
      endLine: Math.min(normalizedTotal, normalizedEnd + padding),
    };
  }

  function normalizeSymbolText(value) {
    return String(value || "").trim().toLowerCase();
  }

  function resolveSymbolEntry(targetPath, args = {}) {
    const buffer = readFileBuffer(targetPath);
    if (isLikelyBinary(buffer)) {
      throw new Error(`symbol lookup does not support binary files: ${normalizeRelativePath(targetPath)}`);
    }

    const content = buffer.toString("utf8");
    const language = detectLanguageFromPath(targetPath);
    const outline = buildFileOutline(content, language);
    const symbolQuery = normalizeSymbolText(getFirstDefined(args, ["symbol", "name", "query", "text"]));
    const kindQuery = normalizeSymbolText(getFirstDefined(args, ["kind", "type"]));
    if (!symbolQuery) {
      throw new Error("symbol lookup requires symbol");
    }

    const candidates = outline.filter((entry) => {
      if (kindQuery && normalizeSymbolText(entry.kind) !== kindQuery) {
        return false;
      }
      return normalizeSymbolText(entry.name) === symbolQuery
        || normalizeSymbolText(entry.name).includes(symbolQuery);
    });

    if (candidates.length === 0) {
      throw new Error(`Could not find symbol '${symbolQuery}' in ${normalizeRelativePath(targetPath)}`);
    }

    candidates.sort((left, right) => {
      const leftExact = normalizeSymbolText(left.name) === symbolQuery ? 0 : 1;
      const rightExact = normalizeSymbolText(right.name) === symbolQuery ? 0 : 1;
      if (leftExact !== rightExact) {
        return leftExact - rightExact;
      }
      if (left.line !== right.line) {
        return left.line - right.line;
      }
      return left.name.localeCompare(right.name);
    });

    return {
      symbol: candidates[0],
      language,
      totalLines: content.split("\n").length,
      content,
      outline,
    };
  }

  function isCommentLikeLine(line, language) {
    const trimmed = String(line || "").trim();
    if (!trimmed) {
      return true;
    }
    if (["javascript", "typescript", "java", "csharp", "go", "rust"].includes(language)) {
      return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("*/");
    }
    if (language === "python") {
      return trimmed.startsWith("#");
    }
    return false;
  }

  function isImportLikeLine(line, language) {
    const trimmed = String(line || "").trim();
    if (!trimmed) {
      return false;
    }
    if (language === "javascript" || language === "typescript") {
      return /^import\b/.test(trimmed)
        || /^export\s+\{/.test(trimmed)
        || /^export\s+\*\s+from\b/.test(trimmed)
        || /^const\s+\w+\s*=\s*require\(/.test(trimmed)
        || /^['"]use\s+(strict|client|server)['"]/.test(trimmed);
    }
    if (language === "python") {
      return /^(from\s+\S+\s+import\s+|import\s+)/.test(trimmed);
    }
    if (language === "go") {
      return /^package\s+/.test(trimmed) || /^import\b/.test(trimmed);
    }
    if (language === "rust") {
      return /^(use|mod|pub\s+mod)\b/.test(trimmed);
    }
    if (language === "java" || language === "csharp") {
      return /^(package|namespace|using|import)\b/.test(trimmed);
    }
    return false;
  }

  function extractLeadingContextBlock(text, language) {
    const lines = String(text || "").split("\n");
    const selected = [];
    let sawImportLike = false;

    for (const line of lines) {
      if (!line.trim()) {
        if (selected.length > 0) {
          selected.push(line);
        }
        continue;
      }

      if (isImportLikeLine(line, language)) {
        sawImportLike = true;
        selected.push(line);
        continue;
      }

      if (!sawImportLike && isCommentLikeLine(line, language)) {
        selected.push(line);
        continue;
      }

      break;
    }

    while (selected.length > 0 && !String(selected[selected.length - 1] || "").trim()) {
      selected.pop();
    }

    return selected.join("\n");
  }

  function summarizeNeighborSymbols(outline, symbol, count = 1) {
    const index = outline.findIndex((entry) => (
      entry.name === symbol.name
      && entry.kind === symbol.kind
      && entry.startLine === symbol.startLine
      && entry.endLine === symbol.endLine
    ));
    if (index === -1) {
      return { previous: [], next: [] };
    }

    const previous = outline.slice(Math.max(0, index - count), index).map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      startLine: entry.startLine,
      endLine: entry.endLine,
    }));
    const next = outline.slice(index + 1, index + 1 + count).map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      startLine: entry.startLine,
      endLine: entry.endLine,
    }));

    return { previous, next };
  }

  function buildRefactorSummary(targetPath = null) {
    const normalizedTarget = targetPath ? normalizeRelativePath(resolveWorkspacePath(targetPath)) : null;
    const relevantChanges = normalizedTarget
      ? changeState.changes.filter((change) => change.path === normalizedTarget)
      : changeState.changes;

    if (relevantChanges.length === 0) {
      return {
        summary: normalizedTarget
          ? `No local changes recorded in this session for ${normalizedTarget}.`
          : "No local changes recorded in this session.",
        changeCount: 0,
        changedFiles: 0,
        files: [],
      };
    }

    const byPath = new Map();
    for (const change of relevantChanges) {
      if (!byPath.has(change.path)) {
        byPath.set(change.path, {
          path: change.path,
          operations: new Set(),
          symbols: new Set(),
          lineRanges: [],
          latestSummary: change.summary,
        });
      }

      const bucket = byPath.get(change.path);
      bucket.operations.add(change.operation);
      bucket.latestSummary = change.summary;

      const metadata = change.metadata || {};
      if (metadata.symbol) {
        bucket.symbols.add(metadata.kind ? `${metadata.kind}:${metadata.symbol}` : metadata.symbol);
      }
      if (Array.isArray(metadata.symbols)) {
        for (const symbolEntry of metadata.symbols) {
          if (!symbolEntry) {
            continue;
          }
          if (typeof symbolEntry === "string") {
            bucket.symbols.add(symbolEntry);
            continue;
          }
          if (symbolEntry.symbol) {
            bucket.symbols.add(symbolEntry.kind ? `${symbolEntry.kind}:${symbolEntry.symbol}` : symbolEntry.symbol);
          }
        }
      }
      if (metadata.touchedRanges) {
        for (const range of metadata.touchedRanges) {
          bucket.lineRanges.push(`${range.startLine}-${range.endLine}`);
        }
      } else if (metadata.startLine && metadata.endLine) {
        bucket.lineRanges.push(`${metadata.startLine}-${metadata.endLine}`);
      }
    }

    const files = [...byPath.values()].map((bucket) => ({
      path: bucket.path,
      operations: [...bucket.operations],
      symbols: [...bucket.symbols],
      lineRanges: [...new Set(bucket.lineRanges)].slice(0, 6),
      latestSummary: bucket.latestSummary,
    }));

    files.sort((left, right) => left.path.localeCompare(right.path));

    const lines = [
      `Changed ${files.length} file(s) across ${relevantChanges.length} operation(s).`,
      ...files.map((file) => {
        const parts = [`- ${file.path}`];
        if (file.symbols.length > 0) {
          parts.push(`symbols: ${file.symbols.join(", ")}`);
        }
        if (file.lineRanges.length > 0) {
          parts.push(`ranges: ${file.lineRanges.join(", ")}`);
        }
        parts.push(`ops: ${file.operations.join(", ")}`);
        return parts.join(" | ");
      }),
    ];

    return {
      summary: lines.join("\n"),
      changeCount: relevantChanges.length,
      changedFiles: files.length,
      files,
    };
  }

  function normalizePatchDefinition(patch, index) {
    const startLineValue = getFirstDefined(patch, ["startLine", "start", "lineStart", "fromLine"]);
    const endLineValue = getFirstDefined(patch, ["endLine", "end", "lineEnd", "toLine"]);
    const hasLineRange = startLineValue !== undefined || endLineValue !== undefined;

    if (hasLineRange) {
      const startLine = Math.max(1, Number(startLineValue) || 0);
      const endLine = Number(endLineValue) || 0;
      if (!startLine || !endLine) {
        throw new Error(`apply_patch patch ${index + 1} requires startLine and endLine`);
      }

      return {
        type: "line_range",
        index,
        startLine,
        endLine,
        content: String(getFirstDefined(patch, ["content", "text", "value", "replace", "replacement", "newText"]) ?? ""),
      };
    }

    const find = String(getFirstDefined(patch, [
      "find",
      "search",
      "oldText",
      "old_str",
      "oldStr",
      "old_string",
      "oldString",
      "match",
    ]) ?? "");
    if (!find) {
      throw new Error(`apply_patch patch ${index + 1} must include either startLine/endLine or non-empty find text`);
    }

    return {
      type: "exact_text",
      index,
      find,
      replace: String(getFirstDefined(patch, [
        "replace",
        "replacement",
        "newText",
        "new_str",
        "newStr",
        "new_string",
        "newString",
        "content",
        "text",
        "value",
      ]) ?? ""),
      all: patch?.all === true,
    };
  }

  function collectPatchDefinitions(args = {}) {
    const patchList = getFirstDefined(args, ["patches", "hunks", "changes", "edits"]);
    if (Array.isArray(patchList) && patchList.length > 0) {
      return patchList;
    }

    const hasLineRange = getFirstDefined(args, ["startLine", "start", "lineStart", "fromLine"]) !== undefined
      || getFirstDefined(args, ["endLine", "end", "lineEnd", "toLine"]) !== undefined;
    const hasExactPatch = getFirstDefined(args, [
      "find",
      "search",
      "oldText",
      "old_str",
      "oldStr",
      "old_string",
      "oldString",
      "match",
    ]) !== undefined;

    if (hasLineRange || hasExactPatch) {
      return [args];
    }

    return null;
  }

  function applyStructuredPatches(original, patches) {
    const normalizedPatches = patches.map((patch, index) => normalizePatchDefinition(patch, index));
    const allLineRange = normalizedPatches.length > 0
      && normalizedPatches.every((patch) => patch.type === "line_range");
    const patchQueue = allLineRange
      ? [...normalizedPatches].sort((left, right) => {
        if (right.startLine !== left.startLine) {
          return right.startLine - left.startLine;
        }
        if (right.endLine !== left.endLine) {
          return right.endLine - left.endLine;
        }
        return left.index - right.index;
      })
      : normalizedPatches;

    let updated = original;
    let replacements = 0;
    let exactTextPatches = 0;
    let lineRangePatches = 0;
    const touchedRanges = [];

    for (const patch of patchQueue) {
      if (patch.type === "line_range") {
        const result = replaceLineRange(updated, patch.startLine, patch.endLine, patch.content);
        updated = result.updated;
        lineRangePatches += 1;
        touchedRanges.push({
          startLine: patch.startLine,
          endLine: patch.endLine,
          replacedLines: result.replacedLines,
          insertedLines: result.insertedLines,
        });
        continue;
      }

      const result = applyExactReplacements(updated, [patch]);
      if (result.replacements === 0) {
        throw new Error(`apply_patch could not find target text for patch ${patch.index + 1}`);
      }
      updated = result.updated;
      replacements += result.replacements;
      exactTextPatches += 1;
    }

    touchedRanges.sort((left, right) => {
      if (left.startLine !== right.startLine) {
        return left.startLine - right.startLine;
      }
      return left.endLine - right.endLine;
    });

    return {
      updated,
      replacements,
      exactTextPatches,
      lineRangePatches,
      patchesApplied: normalizedPatches.length,
      touchedRanges,
    };
  }

  function shouldSkipEntry(entry, relativePath, options = {}) {
    if (options.includeIgnored === true) {
      return false;
    }

    if (entry.isDirectory()) {
      return DEFAULT_IGNORED_DIR_NAMES.has(entry.name) || isIgnoredByRules(relativePath);
    }

    return isIgnoredByRules(relativePath);
  }

  function walkFiles(targetPath, recursive, collector, options = {}, relativeBase = "", currentDepth = 1) {
    const entries = fs.readdirSync(targetPath, { withFileTypes: true }).sort((left, right) => {
      if (left.isDirectory() !== right.isDirectory()) {
        return left.isDirectory() ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
    const maxDepth = Number.isFinite(Number(options.maxDepth))
      ? Math.max(1, Number(options.maxDepth))
      : (recursive ? Number.POSITIVE_INFINITY : DEFAULT_MAX_LIST_DEPTH);

    for (const entry of entries) {
      if (collector.length >= MAX_DIR_ENTRIES) {
        return;
      }
      const rel = path.join(relativeBase, entry.name) || entry.name;
      if (shouldSkipEntry(entry, rel, options)) {
        continue;
      }
      collector.push({
        path: rel.replace(/\\/g, "/"),
        type: entry.isDirectory() ? "dir" : "file",
      });
      if (recursive && entry.isDirectory() && currentDepth < maxDepth) {
        walkFiles(path.join(targetPath, entry.name), recursive, collector, options, rel, currentDepth + 1);
      }
    }
  }

  function gatherSearchFiles(targetPath, recursive, files, options = {}, relativeBase = "") {
    const stat = fs.statSync(targetPath);
    if (!stat.isDirectory()) {
      files.push({
        absolutePath: targetPath,
        relativePath: normalizeRelativePath(targetPath),
      });
      return;
    }

    const entries = fs.readdirSync(targetPath, { withFileTypes: true }).sort((left, right) => {
      if (left.isDirectory() !== right.isDirectory()) {
        return left.isDirectory() ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
    for (const entry of entries) {
      if (files.length >= MAX_SEARCH_FILES) {
        return;
      }
      const relativePath = path.join(relativeBase, entry.name).replace(/\\/g, "/");
      if (shouldSkipEntry(entry, relativePath, options)) {
        continue;
      }
      const absolutePath = path.join(targetPath, entry.name);
      if (entry.isDirectory()) {
        if (recursive) {
          gatherSearchFiles(absolutePath, recursive, files, options, relativePath);
        }
        continue;
      }

      files.push({
        absolutePath,
        relativePath,
      });
    }
  }

  const tools = {
    pwd: {
      description: "Return the current workspace root.",
      async run() {
        return {
          workspaceRoot: root,
          readableRoots: getReadableRoots(),
          readScope: "all-local-folders",
          writeScope: root,
        };
      },
    },
    list_files: {
      description: "List files or directories. Args: { path?: string, recursive?: boolean, maxDepth?: number, includeIgnored?: boolean }",
      async run(args = {}) {
        const targetPath = resolveReadablePath(
          getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]) || "."
        );
        const recursive = args.recursive === true;
        const entries = [];
        const stat = fs.statSync(targetPath);

        if (stat.isDirectory()) {
          walkFiles(targetPath, recursive, entries, {
            includeIgnored: args.includeIgnored === true,
            maxDepth: getFirstDefined(args, ["maxDepth", "depth"]),
          });
        } else {
          entries.push({
            path: normalizeRelativePath(targetPath),
            type: "file",
          });
        }

        return {
          path: normalizeRelativePath(targetPath),
          recursive,
          maxDepth: recursive
            ? (Number(getFirstDefined(args, ["maxDepth", "depth"])) || null)
            : 1,
          entries,
          truncated: entries.length >= MAX_DIR_ENTRIES,
        };
      },
    },
    repository_map: {
      description: "Build a lightweight project map for refactors. Args: { path?: string, maxFiles?: number, includeSymbols?: boolean, maxSymbolsPerFile?: number, includeIgnored?: boolean }",
      async run(args = {}) {
        const targetPath = resolveReadablePath(
          getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]) || "."
        );
        const map = buildRepositoryMapEntries(targetPath, args);
        return {
          path: normalizeRelativePath(targetPath),
          fileCount: map.files.length,
          truncated: map.truncated,
          files: map.files,
        };
      },
    },
    find_symbol: {
      description: "Find a symbol across source files. Args: { symbol: string, path?: string, kind?: string, maxResults?: number, includeIgnored?: boolean }",
      async run(args = {}) {
        const symbolQuery = normalizeSymbolText(getFirstDefined(args, ["symbol", "name", "query", "text"]));
        if (!symbolQuery) {
          throw new Error("find_symbol requires symbol");
        }

        const targetPath = resolveReadablePath(
          getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]) || "."
        );
        const kindQuery = normalizeSymbolText(getFirstDefined(args, ["kind", "type"]));
        const maxResults = Math.min(Number(getFirstDefined(args, ["maxResults", "limit"])) || 20, 80);
        const map = buildRepositoryMapEntries(targetPath, {
          includeIgnored: args.includeIgnored === true,
          maxFiles: MAX_REPOSITORY_MAP_FILES,
          includeSymbols: true,
          maxSymbolsPerFile: MAX_OUTLINE_ITEMS,
        });

        const results = [];
        for (const file of map.files) {
          if (results.length >= maxResults) {
            break;
          }

          for (const symbol of file.symbols || []) {
            if (results.length >= maxResults) {
              break;
            }
            const normalizedName = normalizeSymbolText(symbol.name);
            if (kindQuery && normalizeSymbolText(symbol.kind) !== kindQuery) {
              continue;
            }
            if (!normalizedName.includes(symbolQuery)) {
              continue;
            }
            results.push({
              path: file.path,
              language: file.language,
              kind: symbol.kind,
              name: symbol.name,
              line: symbol.startLine || symbol.line,
              endLine: symbol.endLine || symbol.line,
              exact: normalizeSymbolText(symbol.name) === symbolQuery,
            });
          }
        }

        results.sort((left, right) => {
          const leftScore = (left.exact ? 0 : 1) + (left.language === "json" ? 1 : 0);
          const rightScore = (right.exact ? 0 : 1) + (right.language === "json" ? 1 : 0);
          if (leftScore !== rightScore) {
            return leftScore - rightScore;
          }
          if (left.path !== right.path) {
            return left.path.localeCompare(right.path);
          }
          if (left.line !== right.line) {
            return left.line - right.line;
          }
          return left.name.localeCompare(right.name);
        });

        return {
          path: normalizeRelativePath(targetPath),
          symbol: symbolQuery,
          kind: kindQuery || null,
          results: results.slice(0, maxResults),
          truncated: results.length >= maxResults,
        };
      },
    },
    find_references: {
      description: "Find likely references to a symbol across source files. Args: { symbol: string, path?: string, caseSensitive?: boolean, filePattern?: string, maxResults?: number, includeIgnored?: boolean }",
      async run(args = {}) {
        const symbolQuery = String(getFirstDefined(args, ["symbol", "name", "query", "text"]) ?? "").trim();
        if (!symbolQuery) {
          throw new Error("find_references requires symbol");
        }

        const targetPath = resolveReadablePath(
          getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]) || "."
        );
        const caseSensitive = args.caseSensitive === true;
        const maxResults = Math.min(Number(getFirstDefined(args, ["maxResults", "limit"])) || 50, MAX_SEARCH_RESULTS);
        const filePattern = String(getFirstDefined(args, ["filePattern", "glob", "filenamePattern"]) ?? "").trim();
        const filePatternRegex = filePattern
          ? createPathGlobRegex(filePattern)
          : null;
        const files = [];
        gatherSearchFiles(targetPath, true, files, {
          includeIgnored: args.includeIgnored === true,
        });

        const flags = caseSensitive ? "g" : "gi";
        const matcher = new RegExp(`\\b${escapeRegex(symbolQuery)}\\b`, flags);
        const results = [];

        for (const file of files) {
          if (results.length >= maxResults) {
            break;
          }
          if (!isSourceLikePath(file.relativePath)) {
            continue;
          }
          if (filePatternRegex && !filePatternRegex.test(file.relativePath)) {
            continue;
          }

          let buffer;
          try {
            buffer = readFileBuffer(file.absolutePath);
          } catch {
            continue;
          }
          if (buffer.length > MAX_TEXT_FILE_BYTES || isLikelyBinary(buffer)) {
            continue;
          }

          const content = buffer.toString("utf8");
          const lines = content.split("\n");
          for (let index = 0; index < lines.length; index += 1) {
            if (results.length >= maxResults) {
              break;
            }

            const line = lines[index];
            matcher.lastIndex = 0;
            const match = matcher.exec(line);
            if (!match) {
              continue;
            }

            results.push({
              path: file.relativePath,
              line: index + 1,
              column: match.index + 1,
              preview: line.trim(),
            });
          }
        }

        return {
          path: normalizeRelativePath(targetPath),
          symbol: symbolQuery,
          filePattern: filePattern || null,
          results,
          truncated: results.length >= maxResults,
        };
      },
    },
    related_files: {
      description: "Inspect file relationships such as local imports. Args: { path: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("related_files requires path");
        }

        const targetPath = resolveReadablePath(requestedPath);
        const buffer = readFileBuffer(targetPath);
        if (isLikelyBinary(buffer)) {
          throw new Error(`related_files does not support binary files: ${requestedPath}`);
        }

        const content = buffer.toString("utf8");
        const language = detectLanguageFromPath(targetPath);
        const imports = collectFileRelationships(targetPath, content, language);

        return {
          path: normalizeRelativePath(targetPath),
          language,
          importCount: imports.length,
          imports,
        };
      },
    },
    session_diff: {
      description: "Show the local diff recorded in this terminal session. Args: { path?: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        const normalizedPath = requestedPath
          ? normalizeRelativePath(resolveWorkspacePath(requestedPath))
          : null;
        return {
          path: normalizedPath,
          summary: getChangeSummary(),
          diff: formatForModel(getDiffText(requestedPath || null)).text,
        };
      },
    },
    refactor_summary: {
      description: "Summarize the local refactor changes recorded in this terminal session. Args: { path?: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        const normalizedPath = requestedPath
          ? normalizeRelativePath(resolveWorkspacePath(requestedPath))
          : null;
        const summary = buildRefactorSummary(requestedPath || null);
        return {
          path: normalizedPath,
          changeCount: summary.changeCount,
          changedFiles: summary.changedFiles,
          files: summary.files,
          summary: summary.summary,
        };
      },
    },
    find_files: {
      description: "Find files by name or glob. Args: { pattern: string, path?: string, recursive?: boolean, maxResults?: number, includeIgnored?: boolean }",
      async run(args = {}) {
        const pattern = String(getFirstDefined(args, ["pattern", "query", "text", "name", "glob"]) ?? "");
        if (!pattern) {
          throw new Error("find_files requires pattern");
        }

        const targetPath = resolveReadablePath(
          getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]) || "."
        );
        const recursive = args.recursive !== false;
        const maxResults = Math.min(Number(getFirstDefined(args, ["maxResults", "limit"])) || 50, MAX_SEARCH_RESULTS);
        const files = [];
        gatherSearchFiles(targetPath, recursive, files, {
          includeIgnored: args.includeIgnored === true,
        });

        const normalizedPattern = pattern.toLowerCase();
        const globLike = /[*?]/.test(pattern);
        const globRegex = globLike
          ? createPathGlobRegex(pattern)
          : null;
        const results = [];

        for (const file of files) {
          if (results.length >= maxResults) {
            break;
          }

          const basename = path.basename(file.relativePath).toLowerCase();
          const relativePath = file.relativePath.toLowerCase();
          const matched = globRegex
            ? globRegex.test(file.relativePath)
            : basename.includes(normalizedPattern) || relativePath.includes(normalizedPattern);

          if (matched) {
            results.push({
              path: file.relativePath,
              name: path.basename(file.relativePath),
            });
          }
        }

        return {
          path: normalizeRelativePath(targetPath),
          pattern,
          recursive,
          results,
          truncated: results.length >= maxResults,
        };
      },
    },
    search_text: {
      description: "Search text in files. Args: { pattern: string, path?: string, recursive?: boolean, caseSensitive?: boolean, regex?: boolean, filePattern?: string, maxResults?: number, includeIgnored?: boolean }",
      async run(args = {}) {
        const pattern = String(args.pattern ?? args.query ?? args.text ?? "");
        if (!pattern) {
          throw new Error("search_text requires pattern");
        }

        const targetPath = resolveReadablePath(
          getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]) || "."
        );
        const recursive = args.recursive !== false;
        const caseSensitive = args.caseSensitive === true;
        const useRegex = args.regex === true;
        const maxResults = Math.min(Number(getFirstDefined(args, ["maxResults", "limit"])) || 50, MAX_SEARCH_RESULTS);
        const filePattern = String(getFirstDefined(args, ["filePattern", "glob", "filenamePattern"]) ?? "").trim();
        const filePatternRegex = filePattern
          ? createPathGlobRegex(filePattern)
          : null;
        const files = [];
        gatherSearchFiles(targetPath, recursive, files, {
          includeIgnored: args.includeIgnored === true,
        });

        const matcher = useRegex
          ? new RegExp(pattern, caseSensitive ? "g" : "gi")
          : null;
        const needle = caseSensitive ? pattern : pattern.toLowerCase();
        const results = [];

        for (const file of files) {
          if (results.length >= maxResults) {
            break;
          }

          if (filePatternRegex && !filePatternRegex.test(file.relativePath)) {
            continue;
          }

          let buffer;
          try {
            buffer = readFileBuffer(file.absolutePath);
          } catch {
            continue;
          }
          if (buffer.length > MAX_TEXT_FILE_BYTES || isLikelyBinary(buffer)) {
            continue;
          }

          const content = buffer.toString("utf8");
          const lines = content.split("\n");
          for (let index = 0; index < lines.length; index += 1) {
            if (results.length >= maxResults) {
              break;
            }

            const line = lines[index];
            if (useRegex) {
              matcher.lastIndex = 0;
              const match = matcher.exec(line);
              if (!match) {
                continue;
              }
              results.push({
                path: file.relativePath,
                line: index + 1,
                column: match.index + 1,
                preview: line.trim(),
              });
              continue;
            }

            const haystack = caseSensitive ? line : line.toLowerCase();
            const matchIndex = haystack.indexOf(needle);
            if (matchIndex === -1) {
              continue;
            }

            results.push({
              path: file.relativePath,
              line: index + 1,
              column: matchIndex + 1,
              preview: line.trim(),
            });
          }
        }

        return {
          path: normalizeRelativePath(targetPath),
          pattern,
          filePattern: filePattern || null,
          recursive,
          filesSearched: files.length,
          results,
          truncated: results.length >= maxResults,
        };
      },
    },
    read_file: {
      description: "Read a text file. Args: { path: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("read_file requires path");
        }
        const targetPath = resolveReadablePath(requestedPath);
        const content = readTextFile(targetPath);
        const version = recordObservedVersion(targetPath, content);
        const formatted = formatForModel(content);
        return {
          path: normalizeRelativePath(targetPath),
          version,
          totalLines: content.split("\n").length,
          truncated: formatted.truncated,
          content: formatted.text,
        };
      },
    },
    read_many_files: {
      description: "Read several text files in one call. Args: { paths: string[] }",
      async run(args = {}) {
        const rawPaths = getFirstDefined(args, ["paths", "files", "items"]);
        const normalizedPaths = Array.isArray(rawPaths)
          ? rawPaths
          : (typeof rawPaths === "string" && rawPaths.trim()
            ? rawPaths.split(/\r?\n|,/).map((item) => item.trim()).filter(Boolean)
            : []);
        if (normalizedPaths.length === 0) {
          throw new Error("read_many_files requires a non-empty paths array");
        }

        const maxFiles = Math.min(
          MAX_BATCH_READ_FILES,
          Math.max(1, Number(getFirstDefined(args, ["maxFiles", "limit"])) || normalizedPaths.length)
        );
        const files = [];

        for (const requestedPath of normalizedPaths.slice(0, maxFiles)) {
          try {
            const targetPath = resolveReadablePath(requestedPath);
            const content = readTextFile(targetPath);
            const version = recordObservedVersion(targetPath, content);
            const formatted = formatForModel(content);
            files.push({
              path: normalizeRelativePath(targetPath),
              version,
              totalLines: content.split("\n").length,
              truncated: formatted.truncated,
              content: formatted.text,
            });
          } catch (error) {
            files.push({
              path: String(requestedPath),
              error: error.message,
            });
          }
        }

        return {
          requestedCount: normalizedPaths.length,
          returnedCount: files.length,
          truncated: normalizedPaths.length > files.length,
          files,
        };
      },
    },
    read_file_range: {
      description: "Read a line range from a text file. Args: { path: string, startLine?: number, endLine?: number }. If endLine is omitted, reads a 200-line chunk.",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("read_file_range requires path");
        }
        const startLine = Math.max(1, Number(getFirstDefined(args, ["startLine", "start", "lineStart", "fromLine"])) || 1);
        const targetPath = resolveReadablePath(requestedPath);
        const fullContent = readTextFile(targetPath);
        const version = recordObservedVersion(targetPath, fullContent);
        const lines = fullContent.split("\n");
        const requestedEndLine = Number(getFirstDefined(args, ["endLine", "end", "lineEnd", "toLine"]));
        const endLine = Math.min(
          lines.length,
          Math.max(
            startLine,
            Number.isFinite(requestedEndLine) && requestedEndLine > 0
              ? requestedEndLine
              : startLine + DEFAULT_READ_FILE_RANGE_LINES - 1
          )
        );
        const selected = lines.slice(startLine - 1, endLine);
        const formatted = formatForModel(selected.join("\n"));
        return {
          path: normalizeRelativePath(targetPath),
          version,
          startLine,
          endLine,
          totalLines: lines.length,
          hasMoreAbove: startLine > 1,
          hasMoreBelow: endLine < lines.length,
          prevStartLine: startLine > 1 ? Math.max(1, startLine - DEFAULT_READ_FILE_RANGE_LINES) : null,
          prevEndLine: startLine > 1 ? startLine - 1 : null,
          nextStartLine: endLine < lines.length ? endLine + 1 : null,
          nextEndLine: endLine < lines.length ? Math.min(lines.length, endLine + DEFAULT_READ_FILE_RANGE_LINES) : null,
          truncated: formatted.truncated,
          content: formatted.text,
        };
      },
    },
    outline_file: {
      description: "Return a lightweight symbol outline for a source file. Args: { path: string, maxItems?: number }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("outline_file requires path");
        }

        const targetPath = resolveReadablePath(requestedPath);
        const buffer = readFileBuffer(targetPath);
        if (isLikelyBinary(buffer)) {
          throw new Error(`outline_file does not support binary files: ${requestedPath}`);
        }

        const content = buffer.toString("utf8");
        const version = recordObservedVersion(targetPath, content);
        const language = detectLanguageFromPath(targetPath);
        const maxItems = Math.min(Number(getFirstDefined(args, ["maxItems", "limit"])) || 80, MAX_OUTLINE_ITEMS);
        const symbols = buildFileOutline(content, language);

        return {
          path: normalizeRelativePath(targetPath),
          version,
          language,
          totalLines: content.split("\n").length,
          symbolCount: symbols.length,
          truncated: symbols.length > maxItems,
          symbols: symbols.slice(0, maxItems),
        };
      },
    },
    read_symbol: {
      description: "Read a symbol block from a source file. Args: { path: string, symbol: string, kind?: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("read_symbol requires path");
        }

        const targetPath = resolveReadablePath(requestedPath);
        const { symbol, language, totalLines, content } = resolveSymbolEntry(targetPath, args);
        const version = recordObservedVersion(targetPath, content);
        const lines = content.split("\n");
        const selected = lines.slice(symbol.startLine - 1, symbol.endLine);
        const formatted = formatForModel(selected.join("\n"));

        return {
          path: normalizeRelativePath(targetPath),
          version,
          language,
          symbol: symbol.name,
          kind: symbol.kind,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
          totalLines,
          truncated: formatted.truncated,
          content: formatted.text,
        };
      },
    },
    read_symbol_context: {
      description: "Read a symbol with lightweight file context. Args: { path: string, symbol: string, kind?: string, neighborCount?: number }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("read_symbol_context requires path");
        }

        const targetPath = resolveReadablePath(requestedPath);
        const neighborCount = Math.max(0, Math.min(Number(getFirstDefined(args, ["neighborCount", "neighbors", "contextSymbols"])) || 1, 3));
        const { symbol, language, totalLines, content, outline } = resolveSymbolEntry(targetPath, args);
        const version = recordObservedVersion(targetPath, content);
        const lines = content.split("\n");
        const symbolContent = lines.slice(symbol.startLine - 1, symbol.endLine).join("\n");
        const importContext = extractLeadingContextBlock(content, language);
        const neighbors = summarizeNeighborSymbols(outline, symbol, neighborCount);

        return {
          path: normalizeRelativePath(targetPath),
          version,
          language,
          symbol: symbol.name,
          kind: symbol.kind,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
          totalLines,
          importContext: formatForModel(importContext).text,
          symbolContent: formatForModel(symbolContent).text,
          previousSymbols: neighbors.previous,
          nextSymbols: neighbors.next,
        };
      },
    },
    replace_range_in_file: {
      description: "Replace an exact line range in a text file. Args: { path: string, startLine: number, endLine: number, content: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("replace_range_in_file requires path");
        }

        const startLine = Math.max(1, Number(getFirstDefined(args, ["startLine", "start", "lineStart", "fromLine"])) || 0);
        const endLine = Number(getFirstDefined(args, ["endLine", "end", "lineEnd", "toLine"])) || 0;
        if (!startLine || !endLine) {
          throw new Error("replace_range_in_file requires startLine and endLine");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const original = readTextFile(targetPath);
        const replacementText = String(getFirstDefined(args, ["content", "text", "value", "replace", "replacement", "newText"]) ?? "");
        const {
          updated,
          replacedLines,
          insertedLines,
          totalLinesBefore,
          totalLinesAfter,
        } = replaceLineRange(original, startLine, endLine, replacementText);

        const suggestedReadRange = makeSuggestedReadRange(
          startLine,
          Math.max(endLine, startLine + insertedLines - 1),
          totalLinesAfter
        );
        const { change, expectedVersion, versionBefore, versionAfter, verification } = commitTextEdit({
          targetPath,
          args,
          operation: "replace_range_in_file",
          beforeContent: original,
          afterContent: updated,
          summary: `Replaced lines ${startLine}-${endLine} in ${normalizeRelativePath(targetPath)}`,
          metadata: {
            startLine,
            endLine,
            touchedRanges: [{ startLine, endLine }],
          },
          suggestedReadRange,
        });

        return {
          path: normalizeRelativePath(targetPath),
          startLine,
          endLine,
          replacedLines,
          insertedLines,
          totalLinesBefore,
          totalLinesAfter,
          expectedVersion,
          versionBefore,
          versionAfter,
          suggestedReadRange,
          verification,
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    replace_symbol_in_file: {
      description: "Replace a whole symbol block in a source file. Args: { path: string, symbol: string, content: string, kind?: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("replace_symbol_in_file requires path");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const original = readTextFile(targetPath);
        const { symbol, totalLines } = resolveSymbolEntry(targetPath, args);
        const replacementText = String(getFirstDefined(args, ["content", "text", "value", "replace", "replacement", "newText"]) ?? "");
        const {
          updated,
          replacedLines,
          insertedLines,
          totalLinesAfter,
        } = replaceLineRange(original, symbol.startLine, symbol.endLine, replacementText);

        const suggestedReadRange = makeSuggestedReadRange(
          symbol.startLine,
          Math.max(symbol.endLine, symbol.startLine + insertedLines - 1),
          totalLinesAfter
        );
        const { change, expectedVersion, versionBefore, versionAfter, verification } = commitTextEdit({
          targetPath,
          args,
          operation: "replace_symbol_in_file",
          beforeContent: original,
          afterContent: updated,
          summary: `Replaced symbol ${symbol.name} in ${normalizeRelativePath(targetPath)}`,
          metadata: {
            symbol: symbol.name,
            kind: symbol.kind,
            startLine: symbol.startLine,
            endLine: symbol.endLine,
            touchedRanges: [{ startLine: symbol.startLine, endLine: symbol.endLine }],
          },
          suggestedReadRange,
        });

        return {
          path: normalizeRelativePath(targetPath),
          symbol: symbol.name,
          kind: symbol.kind,
          startLine: symbol.startLine,
          endLine: symbol.endLine,
          replacedLines,
          insertedLines,
          totalLinesBefore: totalLines,
          totalLinesAfter,
          expectedVersion,
          versionBefore,
          versionAfter,
          suggestedReadRange,
          verification,
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    rename_symbol_in_file: {
      description: "Rename a symbol by whole-word matches inside one file. Args: { path: string, oldName: string, newName: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("rename_symbol_in_file requires path");
        }

        const oldName = String(getFirstDefined(args, ["oldName", "from", "source", "symbol", "name"]) ?? "").trim();
        const newName = String(getFirstDefined(args, ["newName", "to", "destination", "renameTo"]) ?? "").trim();
        const targetPath = resolveWorkspacePath(requestedPath);
        const original = readTextFile(targetPath);
        const { updated, replacements } = replaceWholeWordOccurrences(original, oldName, newName);
        if (replacements === 0) {
          throw new Error(`rename_symbol_in_file could not find '${oldName}' in ${requestedPath}`);
        }

        const changedWindow = findChangedLineWindow(original, updated);
        const suggestedReadRange = makeSuggestedReadRange(
          changedWindow.startLine,
          changedWindow.afterEndLine,
          changedWindow.totalLinesAfter
        );
        const { change, expectedVersion, versionBefore, versionAfter, verification } = commitTextEdit({
          targetPath,
          args,
          operation: "rename_symbol_in_file",
          beforeContent: original,
          afterContent: updated,
          summary: `Renamed ${oldName} -> ${newName} in ${normalizeRelativePath(targetPath)}`,
          metadata: {
            symbols: [{ symbol: `${oldName}->${newName}`, kind: "rename" }],
            touchedRanges: [{ startLine: changedWindow.startLine, endLine: changedWindow.afterEndLine }],
          },
          suggestedReadRange,
        });

        return {
          path: normalizeRelativePath(targetPath),
          oldName,
          newName,
          replacements,
          expectedVersion,
          versionBefore,
          versionAfter,
          suggestedReadRange,
          verification,
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    rename_symbol_references: {
      description: "Rename a symbol by whole-word matches across source files. Args: { oldName: string, newName: string, path?: string, filePattern?: string, maxFiles?: number, includeIgnored?: boolean }",
      async run(args = {}) {
        const oldName = String(getFirstDefined(args, ["oldName", "from", "source", "symbol", "name"]) ?? "").trim();
        const newName = String(getFirstDefined(args, ["newName", "to", "destination", "renameTo"]) ?? "").trim();
        const targetPath = resolveWorkspacePath(
          getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]) || "."
        );
        const filePattern = String(getFirstDefined(args, ["filePattern", "glob", "filenamePattern"]) ?? "").trim();
        const filePatternRegex = filePattern ? createPathGlobRegex(filePattern) : null;
        const maxFiles = Math.min(Number(getFirstDefined(args, ["maxFiles", "limit"])) || 20, 80);
        const files = [];
        gatherSearchFiles(targetPath, true, files, {
          includeIgnored: args.includeIgnored === true,
        });

        const changed = [];
        const rollbackQueue = [];
        try {
          for (const file of files) {
            if (changed.length >= maxFiles) {
              break;
            }
            if (!isSourceLikePath(file.relativePath)) {
              continue;
            }
            if (filePatternRegex && !filePatternRegex.test(file.relativePath)) {
              continue;
            }

            let original;
            try {
              original = readTextFile(file.absolutePath);
            } catch {
              continue;
            }

            const { updated, replacements } = replaceWholeWordOccurrences(original, oldName, newName);
            if (replacements === 0) {
              continue;
            }

            const changedWindow = findChangedLineWindow(original, updated);
            const suggestedReadRange = makeSuggestedReadRange(
              changedWindow.startLine,
              changedWindow.afterEndLine,
              changedWindow.totalLinesAfter
            );
            const { change, versionBefore, versionAfter, verification, hooks } = commitTextEdit({
              targetPath: file.absolutePath,
              args,
              operation: "rename_symbol_references",
              beforeContent: original,
              afterContent: updated,
              summary: `Renamed ${oldName} -> ${newName} in ${file.relativePath}`,
              metadata: {
                symbols: [{ symbol: `${oldName}->${newName}`, kind: "rename" }],
                touchedRanges: [{ startLine: changedWindow.startLine, endLine: changedWindow.afterEndLine }],
              },
              suggestedReadRange,
            });

            rollbackQueue.push({
              absolutePath: file.absolutePath,
              original,
            });
            changed.push({
              path: file.relativePath,
              replacements,
              versionBefore,
              versionAfter,
              suggestedReadRange,
              verification,
              hooks,
              diff: formatForModel(change.diff || change.summary).text,
            });
          }
        } catch (error) {
          for (const rollbackEntry of rollbackQueue.reverse()) {
            try {
              writeTextFileAtomic(rollbackEntry.absolutePath, rollbackEntry.original);
              recordObservedVersion(rollbackEntry.absolutePath, rollbackEntry.original);
            } catch {
              // Best-effort rollback.
            }
          }
          throw error;
        }

        if (changed.length === 0) {
          throw new Error(`rename_symbol_references could not find '${oldName}' under ${normalizeRelativePath(targetPath)}`);
        }

        const aggregatedPostChecks = changed.flatMap((item) => item?.hooks?.post?.checks || []);

        return {
          path: normalizeRelativePath(targetPath),
          oldName,
          newName,
          changedFiles: changed.length,
          totalReplacements: changed.reduce((sum, item) => sum + item.replacements, 0),
          truncated: changed.length >= maxFiles,
          hooks: {
            post: buildValidationResult(aggregatedPostChecks),
          },
          files: changed,
        };
      },
    },
    insert_relative_to_symbol: {
      description: "Insert content before or after a named symbol block. Args: { path: string, symbol: string, content: string, position?: 'before' | 'after', kind?: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("insert_relative_to_symbol requires path");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const original = readTextFile(targetPath);
        const { symbol, totalLines } = resolveSymbolEntry(targetPath, args);
        const position = String(getFirstDefined(args, ["position", "where", "place"]) ?? "before").toLowerCase();
        if (!["before", "after"].includes(position)) {
          throw new Error("insert_relative_to_symbol position must be 'before' or 'after'");
        }

        const content = String(getFirstDefined(args, ["content", "text", "value", "insert", "newText"]) ?? "");
        const anchorLine = position === "after" ? symbol.endLine : symbol.startLine;
        const {
          updated,
          insertedAtLine,
          insertedLines,
          totalLinesAfter,
        } = insertAtLine(original, anchorLine, content, position === "after" ? "after" : "before");

        const suggestedReadRange = makeSuggestedReadRange(
          Math.min(symbol.startLine, insertedAtLine),
          Math.max(symbol.endLine, insertedAtLine + Math.max(0, insertedLines - 1)),
          totalLinesAfter
        );
        const { change, expectedVersion, versionBefore, versionAfter, verification } = commitTextEdit({
          targetPath,
          args,
          operation: "insert_relative_to_symbol",
          beforeContent: original,
          afterContent: updated,
          summary: `Inserted ${insertedLines} line(s) ${position} symbol ${symbol.name} in ${normalizeRelativePath(targetPath)}`,
          metadata: {
            symbol: symbol.name,
            kind: symbol.kind,
            startLine: symbol.startLine,
            endLine: symbol.endLine,
            touchedRanges: [{
              startLine: insertedAtLine,
              endLine: insertedAtLine + Math.max(0, insertedLines - 1),
            }],
          },
          suggestedReadRange,
        });

        return {
          path: normalizeRelativePath(targetPath),
          symbol: symbol.name,
          kind: symbol.kind,
          position,
          anchorLine,
          insertedAtLine,
          insertedLines,
          totalLinesBefore: totalLines,
          totalLinesAfter,
          expectedVersion,
          versionBefore,
          versionAfter,
          suggestedReadRange,
          verification,
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    insert_in_file: {
      description: "Insert content before or after a specific line. Args: { path: string, line: number, content: string, position?: 'before' | 'after' }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("insert_in_file requires path");
        }

        const line = Math.max(1, Number(getFirstDefined(args, ["line", "lineNumber", "atLine", "startLine"])) || 0);
        if (!line) {
          throw new Error("insert_in_file requires line");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const original = readTextFile(targetPath);
        const position = String(getFirstDefined(args, ["position", "where", "place"]) ?? "before").toLowerCase();
        if (!["before", "after"].includes(position)) {
          throw new Error("insert_in_file position must be 'before' or 'after'");
        }

        const content = String(getFirstDefined(args, ["content", "text", "value", "insert", "newText"]) ?? "");
        const {
          updated,
          insertedAtLine,
          insertedLines,
          totalLinesBefore,
          totalLinesAfter,
        } = insertAtLine(original, line, content, position);

        const suggestedReadRange = makeSuggestedReadRange(
          insertedAtLine,
          insertedAtLine + Math.max(0, insertedLines - 1),
          totalLinesAfter
        );
        const { change, expectedVersion, versionBefore, versionAfter, verification } = commitTextEdit({
          targetPath,
          args,
          operation: "insert_in_file",
          beforeContent: original,
          afterContent: updated,
          summary: `Inserted ${insertedLines} line(s) ${position} line ${line} in ${normalizeRelativePath(targetPath)}`,
          metadata: {
            startLine: insertedAtLine,
            endLine: insertedAtLine + Math.max(0, insertedLines - 1),
            touchedRanges: [{
              startLine: insertedAtLine,
              endLine: insertedAtLine + Math.max(0, insertedLines - 1),
            }],
          },
          suggestedReadRange,
        });

        return {
          path: normalizeRelativePath(targetPath),
          line,
          position,
          insertedAtLine,
          insertedLines,
          totalLinesBefore,
          totalLinesAfter,
          expectedVersion,
          versionBefore,
          versionAfter,
          suggestedReadRange,
          verification,
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    write_file: {
      description: "Write a text file. Args: { path: string, content: string, expectedVersion?: string, force?: boolean }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("write_file requires path");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const preHooks = runPreMutationHooks(targetPath, args, "write_file");
        const snapshot = ensureOriginalSnapshot(targetPath);
        const beforeContent = snapshot.type === "file" ? snapshot.content : null;
        const nextContent = String(getFirstDefined(args, ["content", "text", "value"]) ?? "");

        if (beforeContent !== null) {
          assertExpectedVersion(targetPath, beforeContent, args);
        }
        writeTextFileAtomic(targetPath, nextContent);
        const change = recordChange({
          targetPath,
          operation: snapshot.exists ? "write_file" : "create_file",
          beforeContent,
          afterContent: nextContent,
          summary: snapshot.exists
            ? `Updated ${normalizeRelativePath(targetPath)}`
            : `Created ${normalizeRelativePath(targetPath)}`,
        });
        const versionBefore = beforeContent === null ? null : computeContentVersionToken(beforeContent);
        const versionAfter = recordObservedVersion(targetPath, nextContent);
        const verification = buildVerificationPreview(
          nextContent,
          1,
          Math.min(splitLinesPreserveIntent(nextContent).length, DEFAULT_READ_FILE_RANGE_LINES)
        );
        const postHooks = runPostMutationHooks(targetPath, nextContent);

        return {
          path: normalizeRelativePath(targetPath),
          bytesWritten: Buffer.byteLength(nextContent, "utf8"),
          versionBefore,
          versionAfter,
          verification,
          hooks: {
            pre: preHooks,
            post: postHooks,
          },
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    replace_in_file: {
      description: "Replace exact text in a file. Args: { path: string, find: string, replace: string, all?: boolean } Aliases: old_str/new_str, oldText/newText.",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("replace_in_file requires path");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const original = readTextFile(targetPath);
        const find = String(getFirstDefined(args, [
          "find",
          "search",
          "oldText",
          "old_str",
          "oldStr",
          "old_string",
          "oldString",
        ]) ?? "");
        if (!find) {
          throw new Error("replace_in_file requires non-empty find");
        }

        const { updated, replacements } = applyExactReplacements(original, [{
          find,
          replace: String(getFirstDefined(args, [
            "replace",
            "replacement",
            "newText",
            "new_str",
            "newStr",
            "new_string",
            "newString",
          ]) ?? ""),
          all: args.all === true,
        }]);

        if (replacements === 0) {
          throw new Error("replace_in_file could not find target text");
        }

        const changedWindow = findChangedLineWindow(original, updated);
        const suggestedReadRange = makeSuggestedReadRange(
          changedWindow.startLine,
          changedWindow.afterEndLine,
          changedWindow.totalLinesAfter
        );
        const { change, expectedVersion, versionBefore, versionAfter, verification } = commitTextEdit({
          targetPath,
          args,
          operation: "replace_in_file",
          beforeContent: original,
          afterContent: updated,
          summary: `Replaced ${replacements} occurrence(s) in ${normalizeRelativePath(targetPath)}`,
          metadata: {
            touchedRanges: [{ startLine: changedWindow.startLine, endLine: changedWindow.afterEndLine }],
          },
          suggestedReadRange,
        });

        return {
          path: normalizeRelativePath(targetPath),
          replacements,
          expectedVersion,
          versionBefore,
          versionAfter,
          suggestedReadRange,
          verification,
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    apply_patch: {
      description: "Apply one or more localized patches to a text file. Args: { path: string, patches: [{ startLine: number, endLine: number, content: string } | { find: string, replace: string, all?: boolean }] }. A single top-level patch also works.",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "target"]);
        if (!requestedPath) {
          throw new Error("apply_patch requires path");
        }
        const patches = collectPatchDefinitions(args);
        if (!patches) {
          throw new Error("apply_patch requires a non-empty patches array, hunks array, or a single patch definition");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const original = readTextFile(targetPath);
        const {
          updated,
          replacements,
          exactTextPatches,
          lineRangePatches,
          patchesApplied,
          touchedRanges,
        } = applyStructuredPatches(original, patches);

        const suggestedReadRange = touchedRanges.length > 0
          ? makeSuggestedReadRange(
            Math.min(...touchedRanges.map((range) => range.startLine)),
            Math.max(...touchedRanges.map((range) => Math.max(range.endLine, range.startLine + Math.max(0, range.insertedLines - 1)))),
            updated.split("\n").length
          )
          : findChangedLineWindow(original, updated);
        const { change, expectedVersion, versionBefore, versionAfter, verification } = commitTextEdit({
          targetPath,
          args,
          operation: "apply_patch",
          beforeContent: original,
          afterContent: updated,
          summary: `Applied ${patchesApplied} patch(es) to ${normalizeRelativePath(targetPath)}`,
          metadata: {
            touchedRanges,
          },
          suggestedReadRange,
        });

        return {
          path: normalizeRelativePath(targetPath),
          patchesApplied,
          replacements,
          exactTextPatches,
          lineRangePatches,
          touchedRanges,
          totalLinesBefore: original.split("\n").length,
          totalLinesAfter: updated.split("\n").length,
          expectedVersion,
          versionBefore,
          versionAfter,
          suggestedReadRange,
          verification,
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    make_dir: {
      description: "Create a directory. Args: { path: string }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "dir", "directory", "folder", "target"]);
        if (!requestedPath) {
          throw new Error("make_dir requires path");
        }
        const targetPath = resolveWorkspacePath(requestedPath);
        const preHooks = runPreMutationHooks(targetPath, args, "make_dir");
        ensureOriginalSnapshot(targetPath);
        fs.mkdirSync(targetPath, { recursive: true });
        const change = recordChange({
          targetPath,
          operation: "make_dir",
          summary: `Created directory ${normalizeRelativePath(targetPath)}`,
        });
        return {
          path: normalizeRelativePath(targetPath),
          created: true,
          hooks: {
            pre: preHooks,
          },
          diff: change.summary,
        };
      },
    },
    move_path: {
      description: "Move or rename a file or directory. Args: { from: string, to: string }",
      async run(args = {}) {
        const fromPath = getFirstDefined(args, ["from", "source", "src"]);
        const toPath = getFirstDefined(args, ["to", "destination", "dest"]);
        if (!fromPath || !toPath) {
          throw new Error("move_path requires from and to");
        }

        const sourcePath = resolveWorkspacePath(fromPath);
        const targetPath = resolveWorkspacePath(toPath);
        const preHooks = {
          source: runPreMutationHooks(sourcePath, args, "move_path"),
          target: runPreMutationHooks(targetPath, args, "move_path"),
        };
        ensureOriginalSnapshot(sourcePath);
        ensureOriginalSnapshot(targetPath);
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.renameSync(sourcePath, targetPath);

        const change = recordChange({
          targetPath,
          operation: "move_path",
          summary: `Moved ${normalizeRelativePath(sourcePath)} -> ${normalizeRelativePath(targetPath)}`,
        });

        return {
          from: normalizeRelativePath(sourcePath),
          to: normalizeRelativePath(targetPath),
          hooks: {
            pre: preHooks,
          },
          diff: change.summary,
        };
      },
    },
    delete_path: {
      description: "Delete a file or directory. Args: { path: string, recursive?: boolean }",
      async run(args = {}) {
        const requestedPath = getFirstDefined(args, ["path", "file", "dir", "directory", "folder", "target"]);
        if (!requestedPath) {
          throw new Error("delete_path requires path");
        }

        const targetPath = resolveWorkspacePath(requestedPath);
        const preHooks = runPreMutationHooks(targetPath, args, "delete_path");
        const snapshot = ensureOriginalSnapshot(targetPath);
        const recursive = args.recursive === true;

        if (!snapshot.exists) {
          throw new Error(`Path does not exist: ${requestedPath}`);
        }

        const stat = fs.statSync(targetPath);
        if (stat.isDirectory()) {
          fs.rmSync(targetPath, { recursive, force: false });
          const change = recordChange({
            targetPath,
            operation: "delete_path",
            summary: `Deleted directory ${normalizeRelativePath(targetPath)}`,
          });
          return {
            path: normalizeRelativePath(targetPath),
            deleted: true,
            hooks: {
              pre: preHooks,
            },
            diff: change.summary,
          };
        }

        const beforeContent = snapshot.type === "file" ? snapshot.content : readTextFile(targetPath);
        fs.rmSync(targetPath, { force: false });
        const change = recordChange({
          targetPath,
          operation: "delete_path",
          beforeContent,
          afterContent: "",
          summary: `Deleted file ${normalizeRelativePath(targetPath)}`,
        });
        return {
          path: normalizeRelativePath(targetPath),
          deleted: true,
          hooks: {
            pre: preHooks,
          },
          diff: formatForModel(change.diff || change.summary).text,
        };
      },
    },
    run_command: {
      description: "Run a local terminal command. Args: { command: string, args?: string[], cwd?: string, timeoutMs?: number }. command may be a full command line string when args are omitted.",
      async run(args = {}) {
        const command = getFirstDefined(args, ["command", "cmd", "script", "value"]);
        if (!command) {
          throw new Error("run_command requires command");
        }

        const rawArgs = getFirstDefined(args, ["args", "argv"]);
        const execArgs = Array.isArray(rawArgs) ? rawArgs.map(String) : [];
        const timeoutMs = Number(getFirstDefined(args, ["timeoutMs", "timeout"])) || 20000;
        const requestedCwd = getFirstDefined(args, ["cwd", "workdir", "workingDirectory", "workingDir", "directory"]);
        const normalizedRequestedCwd = typeof requestedCwd === "string"
          ? repairLikelyCorruptedPathValue(requestedCwd.trim())
          : "";
        const resolvedCwd = normalizedRequestedCwd
          ? (
            path.isAbsolute(normalizedRequestedCwd)
              ? path.resolve(normalizedRequestedCwd)
              : path.resolve(root, normalizedRequestedCwd)
          )
          : root;

        if (!fs.existsSync(resolvedCwd)) {
          throw new Error(`Command cwd does not exist: ${resolvedCwd}`);
        }

        if (!fs.statSync(resolvedCwd).isDirectory()) {
          throw new Error(`Command cwd is not a directory: ${resolvedCwd}`);
        }

        const normalizedCommand = String(command).trim();
        const shouldUseShellCommand = execArgs.length === 0 && (
          /[|&;<>()]/.test(normalizedCommand)
          || /\s/.test(normalizedCommand)
          || /["']/.test(normalizedCommand)
        );

        if (shouldUseShellCommand) {
          return await new Promise((resolve, reject) => {
            exec(normalizedCommand, { cwd: resolvedCwd, timeout: timeoutMs, windowsHide: true, encoding: "buffer" }, (error, stdoutText, stderrText) => {
              if (error && error.killed) {
                return reject(new Error(`Command timed out after ${timeoutMs}ms`));
              }

              resolve({
                command: normalizedCommand,
                args: [],
                cwd: resolvedCwd,
                code: error?.code ?? 0,
                stdout: formatForModel(decodeCommandOutput(stdoutText || "")).text,
                stderr: formatForModel(decodeCommandOutput(stderrText || "")).text,
              });
            });
          });
        }

        return await new Promise((resolve, reject) => {
          execFile(normalizedCommand, execArgs, { cwd: resolvedCwd, timeout: timeoutMs, windowsHide: true, encoding: "buffer" }, (error, stdoutText, stderrText) => {
            if (error && error.killed) {
              return reject(new Error(`Command timed out after ${timeoutMs}ms`));
            }

            resolve({
              command: normalizedCommand,
              args: execArgs,
              cwd: resolvedCwd,
              code: error?.code ?? 0,
              stdout: formatForModel(decodeCommandOutput(stdoutText || "")).text,
              stderr: formatForModel(decodeCommandOutput(stderrText || "")).text,
            });
          });
        });
      },
    },
    http_request: {
      description: "Send an HTTP request directly. Args: { method?: string, url: string, headers?: object, json?: object|string, body?: string, timeoutMs?: number }",
      async run(args = {}) {
        const rawUrl = getFirstDefined(args, ["url", "uri", "endpoint", "target"]);
        if (!rawUrl) {
          throw new Error("http_request requires url");
        }

        const url = unwrapCommandToken(rawUrl);
        if (!/^https?:\/\//i.test(url)) {
          throw new Error("http_request only supports http:// or https:// URLs");
        }

        const method = String(getFirstDefined(args, ["method", "verb"]) || "GET").trim().toUpperCase();
        const timeoutMs = Math.max(1000, Number(getFirstDefined(args, ["timeoutMs", "timeout"])) || DEFAULT_HTTP_TIMEOUT_MS);
        const parsedHeaders = parseMaybeJsonValue(getFirstDefined(args, ["headers", "header"]));
        const headers = parsedHeaders && typeof parsedHeaders === "object" && !Array.isArray(parsedHeaders)
          ? Object.fromEntries(Object.entries(parsedHeaders).map(([key, value]) => [String(key), String(value)]))
          : {};

        let body;
        const jsonPayload = parseMaybeJsonValue(getFirstDefined(args, ["json", "data", "payload"]));
        if (jsonPayload !== undefined && jsonPayload !== null) {
          body = typeof jsonPayload === "string" ? jsonPayload : JSON.stringify(jsonPayload);
          if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
            headers["Content-Type"] = "application/json";
          }
        } else {
          const rawBody = getFirstDefined(args, ["body", "text", "content", "value"]);
          if (rawBody !== undefined && rawBody !== null) {
            body = String(rawBody);
          }
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
          const response = await fetch(url, {
            method,
            headers,
            body,
            signal: controller.signal,
          });

          const responseText = await response.text();
          const formattedBody = formatForModel(responseText || "");
          const responseHeaders = Object.fromEntries(response.headers.entries());
          let parsedJson = null;

          const contentType = String(response.headers.get("content-type") || "");
          if (contentType.includes("json") || /^\s*[\[{]/.test(responseText || "")) {
            try {
              parsedJson = JSON.parse(responseText);
            } catch {
              parsedJson = null;
            }
          }

          return {
            method,
            url,
            status: response.status,
            ok: response.ok,
            statusText: response.statusText,
            headers: responseHeaders,
            body: formattedBody.text,
            bodyTruncated: formattedBody.truncated,
            json: parsedJson,
          };
        } catch (error) {
          if (error?.name === "AbortError") {
            throw new Error(`HTTP request timed out after ${timeoutMs}ms`);
          }
          throw error;
        } finally {
          clearTimeout(timer);
        }
      },
    },
  };

  function normalizeToolArgs(toolName, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? { ...rawArgs }
      : {};

    const applyArgAlias = (canonicalKey, aliases = []) => {
      if (args[canonicalKey] !== undefined) {
        return;
      }
      for (const alias of aliases) {
        if (args[alias] !== undefined) {
          args[canonicalKey] = args[alias];
          return;
        }
      }
    };

    if (!getFirstDefined(args, ["path", "file", "target"])) {
      applyArgAlias("path", ["file_path", "filePath", "filepath", "full_path", "fullPath"]);
    }

    applyArgAlias("cwd", ["working_dir", "working_directory", "work_dir", "workDirectory"]);
    applyArgAlias("startLine", ["start_line", "line_start", "from_line"]);
    applyArgAlias("endLine", ["end_line", "line_end", "to_line"]);
    applyArgAlias("line", ["line_number", "line_no", "lineno", "at_line"]);
    applyArgAlias("maxResults", ["max_results", "max_results_count"]);
    applyArgAlias("maxFiles", ["max_files"]);
    applyArgAlias("maxItems", ["max_items"]);
    applyArgAlias("neighborCount", ["neighbor_count"]);
    applyArgAlias("timeoutMs", ["timeout_ms"]);
    applyArgAlias("includeIgnored", ["include_ignored"]);
    applyArgAlias("caseSensitive", ["case_sensitive"]);
    applyArgAlias("allowIgnored", ["allow_ignored"]);
    applyArgAlias("allowGenerated", ["allow_generated"]);
    applyArgAlias("expectedVersion", ["expected_version", "base_version", "if_match"]);
    applyArgAlias("recursive", ["recurse"]);

    if (toolName === "read_many_files") {
      applyArgAlias("paths", ["file_paths", "filePaths", "path_list", "pathList"]);
    }

    if (toolName === "replace_in_file" || toolName === "apply_patch") {
      applyArgAlias("find", [
        "old_str",
        "oldStr",
        "old_string",
        "oldString",
        "old_text",
        "oldText",
        "search_text",
        "searchText",
        "needle",
      ]);
      applyArgAlias("replace", [
        "new_str",
        "newStr",
        "new_string",
        "newString",
        "new_text",
        "newText",
        "replacement_text",
        "replacementText",
        "replace_with",
        "replaceWith",
      ]);
      applyArgAlias("all", ["replace_all", "replaceAll", "global"]);
    }

    if (
      toolName === "write_file"
      || toolName === "replace_range_in_file"
      || toolName === "insert_in_file"
      || toolName === "insert_relative_to_symbol"
    ) {
      applyArgAlias("content", [
        "new_content",
        "newContent",
        "file_content",
        "fileContent",
        "body",
        "contents",
        "insert_text",
        "insertText",
      ]);
    }

    if (
      toolName === "replace_range_in_file"
      || toolName === "insert_in_file"
      || toolName === "insert_relative_to_symbol"
    ) {
      applyArgAlias("content", ["new_str", "new_text", "newStr", "newText"]);
    }

    if (
      toolName === "find_symbol"
      || toolName === "find_references"
      || toolName === "read_symbol"
      || toolName === "read_symbol_context"
      || toolName === "replace_symbol_in_file"
      || toolName === "rename_symbol_in_file"
      || toolName === "rename_symbol_references"
      || toolName === "insert_relative_to_symbol"
    ) {
      applyArgAlias("symbol", ["symbol_name", "symbolName", "anchor_symbol", "anchorSymbol"]);
    }

    if (toolName === "rename_symbol_in_file" || toolName === "rename_symbol_references") {
      applyArgAlias("oldName", ["old_name", "oldNameText", "from_name", "fromName"]);
      applyArgAlias("newName", ["new_name", "newNameText", "to_name", "toName"]);
    }

    if (toolName === "run_command") {
      applyArgAlias("command", ["cmd", "script", "shell_command", "shellCommand"]);
    }

    if (toolName === "http_request") {
      applyArgAlias("url", ["uri", "endpoint"]);
      applyArgAlias("method", ["http_method", "httpMethod"]);
      applyArgAlias("headers", ["header_map", "headerMap"]);
      applyArgAlias("json", ["json_body", "jsonBody", "request_body", "requestBody"]);
    }

    for (const key of [
      "startLine",
      "endLine",
      "line",
      "lineNumber",
      "maxResults",
      "limit",
      "maxFiles",
      "maxItems",
      "maxSymbolsPerFile",
      "neighborCount",
      "timeoutMs",
      "timeout",
      "maxDepth",
      "depth",
    ]) {
      const normalized = normalizeIntegerish(args[key]);
      if (normalized !== null) {
        args[key] = normalized;
      }
    }

    for (const key of [
      "recursive",
      "includeIgnored",
      "caseSensitive",
      "regex",
      "includeSymbols",
      "all",
      "force",
      "allowIgnored",
      "allowGenerated",
    ]) {
      const normalized = normalizeBooleanish(args[key]);
      if (normalized !== null) {
        args[key] = normalized;
      }
    }

    if (toolName === "run_command") {
      if (!args.command && typeof args.value === "string" && args.value.trim()) {
        args.command = unwrapCommandToken(args.value.trim());
      }

      if (typeof args.command === "string") {
        args.command = unwrapCommandToken(args.command);
      }

      if (typeof args.args === "string") {
        args.args = splitCommandArguments(args.args).map(unwrapCommandToken).filter(Boolean);
      } else if (!Array.isArray(args.args) && args.args !== undefined && args.args !== null) {
        args.args = [unwrapCommandToken(args.args)];
      } else if (Array.isArray(args.args)) {
        args.args = args.args.map((item) => unwrapCommandToken(item)).filter((item) => item !== "");
      }
    }

    if (toolName === "read_many_files") {
      const rawPaths = getFirstDefined(args, ["paths", "files", "items", "value"]);
      if (typeof rawPaths === "string") {
        args.paths = rawPaths
          .split(/\r?\n|,/)
          .map((item) => repairLikelyCorruptedPathValue(item.trim()))
          .filter(Boolean);
      } else if (Array.isArray(rawPaths)) {
        args.paths = rawPaths
          .map((item) => repairLikelyCorruptedPathValue(String(item).trim()))
          .filter(Boolean);
      }
    }

    if (toolName === "http_request") {
      if (typeof args.url === "string") {
        args.url = unwrapCommandToken(args.url);
      }

      const headerValue = parseMaybeJsonValue(getFirstDefined(args, ["headers", "header"]));
      if (headerValue && typeof headerValue === "object" && !Array.isArray(headerValue)) {
        args.headers = headerValue;
      }

      const jsonValue = parseMaybeJsonValue(getFirstDefined(args, ["json", "data", "payload"]));
      if (jsonValue !== undefined) {
        args.json = jsonValue;
      }
    }

    if ((toolName === "list_files"
      || toolName === "repository_map"
      || toolName === "read_file"
      || toolName === "read_many_files"
      || toolName === "read_file_range"
      || toolName === "outline_file"
      || toolName === "related_files"
      || toolName === "session_diff")
      && !getFirstDefined(args, ["path", "file", "target"])
      && typeof args.value === "string"
      && args.value.trim()) {
      args.path = args.value.trim();
    }

    if ((toolName === "find_symbol"
      || toolName === "find_references"
      || toolName === "read_symbol"
      || toolName === "read_symbol_context"
      || toolName === "replace_symbol_in_file"
      || toolName === "rename_symbol_in_file"
      || toolName === "rename_symbol_references"
      || toolName === "insert_relative_to_symbol")
      && !getFirstDefined(args, ["symbol", "name", "query", "text", "oldName"])
      && typeof args.value === "string"
      && args.value.trim()) {
      args.symbol = args.value.trim();
    }

    if (toolName === "search_text"
      && !getFirstDefined(args, ["pattern", "query", "text"])
      && typeof args.value === "string"
      && args.value.trim()) {
      args.pattern = args.value.trim();
    }

    if (toolName === "find_files"
      && !getFirstDefined(args, ["pattern", "query", "text", "name", "glob"])
      && typeof args.value === "string"
      && args.value.trim()) {
      args.pattern = args.value.trim();
    }

    for (const key of [
      "path",
      "file",
      "target",
      "from",
      "to",
      "src",
      "dest",
      "dir",
      "directory",
      "cwd",
      "workdir",
      "workingDirectory",
      "workingDir",
    ]) {
      if (typeof args[key] === "string") {
        args[key] = repairLikelyCorruptedPathValue(args[key]);
      }
    }

    return args;
  }

  async function runTool(toolName, args) {
    const normalizedToolName = normalizeToolName(toolName);
    const canonicalToolName = ({
      shell: "run_command",
      command: "run_command",
      execute: "run_command",
      execute_command: "run_command",
      exec: "run_command",
      run_terminal: "run_command",
      run_terminal_command: "run_command",
      run_shell_command: "run_command",
      shell_command: "run_command",
      cmd: "run_command",
      bash: "run_command",
      powershell: "run_command",
      pwsh: "run_command",
      terminal: "run_command",
      sh: "run_command",
      run: "run_command",
      run_command: "run_command",
      runcommand: "run_command",
      http: "http_request",
      http_request: "http_request",
      httprequest: "http_request",
      request_http: "http_request",
      fetch_url: "http_request",
      fetch_http: "http_request",
      api_request: "http_request",
      call_api: "http_request",
      list: "list_files",
      dir: "list_files",
      ls: "list_files",
      tree: "list_files",
      file_tree: "list_files",
      list_tree: "list_files",
      show_files: "list_files",
      show_directory: "list_files",
      list_workspace: "list_files",
      list_dir: "list_files",
      list_directory: "list_files",
      list_files: "list_files",
      listfiles: "list_files",
      filesystem_list: "list_files",
      read_lines: "read_file_range",
      readlines: "read_file_range",
      repo_map: "repository_map",
      repository_map: "repository_map",
      repositorymap: "repository_map",
      project_map: "repository_map",
      projectmap: "repository_map",
      workspace_map: "repository_map",
      find_symbol: "find_symbol",
      findsymbol: "find_symbol",
      symbol_search: "find_symbol",
      search_symbol: "find_symbol",
      lookup_symbol: "find_symbol",
      goto_symbol: "find_symbol",
      find_references: "find_references",
      findreferences: "find_references",
      references: "find_references",
      search_references: "find_references",
      symbol_references: "find_references",
      reference_search: "find_references",
      related_files: "related_files",
      relatedfiles: "related_files",
      file_relationships: "related_files",
      file_dependencies: "related_files",
      diff: "session_diff",
      show_diff: "session_diff",
      session_diff: "session_diff",
      sessiondiff: "session_diff",
      local_changes: "session_diff",
      review_changes: "session_diff",
      refactor_summary: "refactor_summary",
      refactorsummary: "refactor_summary",
      change_summary: "refactor_summary",
      summarize_changes: "refactor_summary",
      read: "read_file",
      open: "read_file",
      cat: "read_file",
      read_many: "read_many_files",
      read_many_files: "read_many_files",
      readmanyfiles: "read_many_files",
      batch_read: "read_many_files",
      batch_read_files: "read_many_files",
      multi_read: "read_many_files",
      multi_file_read: "read_many_files",
      open_file: "read_file",
      view_file: "read_file",
      read_file: "read_file",
      readfile: "read_file",
      read_file_content: "read_file",
      readfilecontent: "read_file",
      read_text_file: "read_file",
      gettextfile: "read_file",
      get_file: "read_file",
      load_file: "read_file",
      outline: "outline_file",
      outline_file: "outline_file",
      outlinefile: "outline_file",
      file_outline: "outline_file",
      fileoutline: "outline_file",
      symbols: "outline_file",
      symbol_outline: "outline_file",
      inspect_file: "outline_file",
      inspect_file_structure: "outline_file",
      analyzefile: "outline_file",
      analyze_file: "outline_file",
      read_symbol: "read_symbol",
      readsymbol: "read_symbol",
      open_symbol: "read_symbol",
      view_symbol: "read_symbol",
      read_symbol_context: "read_symbol_context",
      readsymbolcontext: "read_symbol_context",
      symbol_context: "read_symbol_context",
      readsymbolwithcontext: "read_symbol_context",
      read_symbol_with_context: "read_symbol_context",
      read_range: "read_file_range",
      read_file_range: "read_file_range",
      readfilerange: "read_file_range",
      read_chunk: "read_file_range",
      read_section: "read_file_range",
      read_segment: "read_file_range",
      open_range: "read_file_range",
      replace_range_in_file: "replace_range_in_file",
      replacerangeinfile: "replace_range_in_file",
      replace_lines: "replace_range_in_file",
      replacelines: "replace_range_in_file",
      edit_lines: "replace_range_in_file",
      editlines: "replace_range_in_file",
      edit_range: "replace_range_in_file",
      editrange: "replace_range_in_file",
      edit_file_range: "replace_range_in_file",
      write_range: "replace_range_in_file",
      replace_symbol_in_file: "replace_symbol_in_file",
      replacesymbolinfile: "replace_symbol_in_file",
      replace_symbol: "replace_symbol_in_file",
      editsymbol: "replace_symbol_in_file",
      edit_symbol: "replace_symbol_in_file",
      rename_symbol_in_file: "rename_symbol_in_file",
      renamesymbolinfile: "rename_symbol_in_file",
      rename_symbol: "rename_symbol_in_file",
      rename_local_symbol: "rename_symbol_in_file",
      rename_symbol_references: "rename_symbol_references",
      renamesymbolreferences: "rename_symbol_references",
      rename_references: "rename_symbol_references",
      insert_relative_to_symbol: "insert_relative_to_symbol",
      insertrelativetosymbol: "insert_relative_to_symbol",
      insert_symbol: "insert_relative_to_symbol",
      insertsymbol: "insert_relative_to_symbol",
      add_near_symbol: "insert_relative_to_symbol",
      insert: "insert_in_file",
      insert_in_file: "insert_in_file",
      insertinfile: "insert_in_file",
      insert_lines: "insert_in_file",
      insertlines: "insert_in_file",
      add_lines: "insert_in_file",
      addlines: "insert_in_file",
      grep: "search_text",
      ripgrep: "search_text",
      search: "search_text",
      search_text: "search_text",
      searchtext: "search_text",
      search_in_files: "search_text",
      searchfiles: "search_text",
      search_code: "search_text",
      code_search: "search_text",
      search_codebase: "search_text",
      grep_files: "search_text",
      find_text: "search_text",
      find: "find_files",
      find_file: "find_files",
      find_files: "find_files",
      findfiles: "find_files",
      search_files: "find_files",
      locate_files: "find_files",
      glob_search: "find_files",
      glob: "find_files",
      mkdir: "make_dir",
      make_dir: "make_dir",
      makedir: "make_dir",
      mv: "move_path",
      move: "move_path",
      rename: "move_path",
      move_path: "move_path",
      movepath: "move_path",
      rm: "delete_path",
      del: "delete_path",
      delete: "delete_path",
      delete_path: "delete_path",
      deletepath: "delete_path",
      patch: "apply_patch",
      edit: "apply_patch",
      apply_patch: "apply_patch",
      applypatch: "apply_patch",
      replace: "replace_in_file",
      replace_in_file: "replace_in_file",
      replaceinfile: "replace_in_file",
      write: "write_file",
      write_file: "write_file",
      writefile: "write_file",
    })[normalizedToolName] || normalizedToolName;
    const tool = tools[canonicalToolName];
    if (!tool) {
      throw new Error(`Unknown tool: ${toolName}`);
    }
    return await tool.run(normalizeToolArgs(canonicalToolName, args));
  }

  function getChangeSummary() {
    const uniquePaths = [...new Set(changeState.changes.map((change) => change.path))];
    return {
      changeCount: changeState.changes.length,
      changedFiles: uniquePaths.length,
      paths: uniquePaths,
    };
  }

  function getDiffText(targetPath = null) {
    const normalizedTarget = targetPath ? normalizeRelativePath(resolveWorkspacePath(targetPath)) : null;
    const relevantChanges = normalizedTarget
      ? changeState.changes.filter((change) => change.path === normalizedTarget)
      : changeState.changes;

    if (relevantChanges.length === 0) {
      return normalizedTarget
        ? `No local changes recorded in this session for ${normalizedTarget}.`
        : "No local changes recorded in this session.";
    }

    return relevantChanges
      .map((change, index) => {
        const header = `# Change ${index + 1} · ${change.operation} · ${change.path}`;
        return `${header}\n${change.diff || change.summary}`;
      })
      .join("\n\n");
  }

  return {
    workspaceRoot: root,
    extraReadRoots: getExtraReadRoots(),
    toolSpecs: Object.entries(tools).map(([name, value]) => ({
      name,
      description: value.description,
    })),
    runTool,
    getChangeSummary,
    getDiffText,
    createCheckpoint,
    listCheckpoints,
    restoreCheckpoint,
    restoreSessionStart,
    getCheckpointSummary,
    getReadableRoots,
    getExtraReadRoots,
    setExtraReadRoots(nextRoots = []) {
      const updated = setExtraReadRoots(nextRoots);
      this.extraReadRoots = updated;
      return updated;
    },
  };
}

module.exports = {
  createToolRuntime,
};

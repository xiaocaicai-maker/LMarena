#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const readline = require("readline/promises");
const { stdin, stdout } = require("process");

const { createChatCompletion, DEFAULT_BASE_URL, DEFAULT_MODEL } = require("./openaiClient");
const {
  DEFAULT_PROVIDER_ID,
  createProviderSelection,
  describeProviderTemplate,
  getProviderClientCount,
  getProviderLiveSnapshot,
  getProviderPreset,
  resolveProviderIdFromModelId,
} = require("./providerModes");
const { createToolRuntime } = require("./tools");
const { badge, createSpinner, divider, formatDuration, paint } = require("./ui");

const TOOL_CALL_PATTERN = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i;
const TOOL_CALL_GLOBAL_PATTERN = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
const TOOL_CALL_PREFIX = "<tool_call>";
const REMOTE_PROMPT_TEMPLATE_PATH = path.join(__dirname, "remote_prompt_template.txt");
const MAX_CONSECUTIVE_IDENTICAL_TOOL_BATCHES = 4;
const DEFAULT_READ_FILE_RANGE_LINES = 200;
const MAX_HANDOFF_SECTION_CHARS = 500;
const COLLAPSED_CODE_MIN_LINES = 12;
const COLLAPSED_CODE_PREVIEW_LINES = 6;
const MAX_REMOTE_TOOL_CONTEXT_CHARS = 16000;
const MAX_REMOTE_TOOL_BLOCK_CHARS = 4200;
const MAX_REMOTE_TOOL_EXCERPT_CHARS = 2400;
const MAX_REMOTE_TOOL_EXCERPT_LINES = 28;
const MAX_REMOTE_TOOL_FACT_LINES = 10;

class AgentTurnHaltError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "AgentTurnHaltError";
    this.manualRecovery = options.manualRecovery === true;
    this.recoveryHint = options.recoveryHint || null;
    this.recoveryCode = options.recoveryCode || null;
    this.status = options.status || null;
  }
}

function makeSessionId() {
  return `cc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createToolContinuationInterruptController(options = {}) {
  const stream = options.stdinStream || stdin;
  const interruptKey = String(options.interruptKey || "x").trim().toLowerCase() || "x";
  const shouldInterrupt = typeof options.shouldInterrupt === "function"
    ? options.shouldInterrupt
    : null;

  let interrupted = false;
  let restoreRawMode = false;
  let dataHandler = null;

  if (stream?.isTTY && typeof stream.on === "function") {
    try {
      stream.resume?.();
      if (typeof stream.setRawMode === "function" && stream.isRaw !== true) {
        stream.setRawMode(true);
        restoreRawMode = true;
      }
      dataHandler = (chunk) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
        if (!text) {
          return;
        }
        if (text.includes("\u0003")) {
          interrupted = true;
          return;
        }
        if (text.toLowerCase().includes(interruptKey)) {
          interrupted = true;
        }
      };
      stream.on("data", dataHandler);
    } catch {
      dataHandler = null;
    }
  }

  return {
    interruptKey,
    enabled: Boolean(dataHandler) || Boolean(shouldInterrupt),
    wasInterrupted() {
      return interrupted || Boolean(shouldInterrupt?.());
    },
    cleanup() {
      if (dataHandler && typeof stream.off === "function") {
        stream.off("data", dataHandler);
      }
      if (restoreRawMode && typeof stream.setRawMode === "function") {
        try {
          stream.setRawMode(false);
        } catch {}
      }
    },
  };
}

function launchDownCode() {
  try {
    const child = spawn(process.execPath, [path.join(__dirname, "down.js")], {
      cwd: path.resolve(__dirname, ".."),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function getRandomToolResultDelayMs(stepIndex = 0) {
  const clampedStep = Math.max(0, Number(stepIndex) || 0);
  const minMs = 7000 + Math.min(clampedStep, 3) * 1500;
  const maxMs = 11000 + Math.min(clampedStep, 3) * 2500;
  const span = maxMs - minMs;
  return minMs + Math.floor(Math.random() * (span + 1));
}

function makeToolExecutionSignature(toolCall) {
  return JSON.stringify({
    tool: String(toolCall?.tool || ""),
    args: toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
      ? toolCall.args
      : {},
  });
}

function countMatchingToolExecutions(toolCall, toolCalls = []) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return 1;
  }
  const target = makeToolExecutionSignature(toolCall);
  const count = toolCalls.filter((candidate) => makeToolExecutionSignature(candidate) === target).length;
  return Math.max(1, count);
}

function formatCompactToolExecutionTitle(toolCall) {
  if (toolCall?.tool === "run_command") {
    const args = toolCall?.args || {};
    const commandText = String(args.command || args.cmd || args.script || "").trim();
    const quotedPathMatch = commandText.match(/["']([^"']+\.(?:exe|cmd|bat|ps1))["']/i);
    if (quotedPathMatch?.[1]) {
      return collapseDisplayText(path.basename(quotedPathMatch[1]), 24);
    }

    const executable = getCommandExecutablePreview(commandText);
    return collapseDisplayText(executable || "command", 20);
  }

  return collapseDisplayText(formatToolTitle(toolCall?.tool, toolCall?.args || {}), 28);
}

function formatToolExecutionRunningLabel(toolCall, toolIndex = 0, toolCalls = [], elapsedMs = 0) {
  const category = formatToolCategoryLabel(getToolDisplayCategory(toolCall?.tool));
  const totalTools = Array.isArray(toolCalls) ? toolCalls.length : Math.max(1, Number(toolCalls) || 1);
  const repeatedCount = countMatchingToolExecutions(toolCall, toolCalls);
  if (repeatedCount > 1) {
    return `Running ${category} · x${repeatedCount} · ${formatDuration(elapsedMs)}`;
  }

  const title = formatCompactToolExecutionTitle(toolCall);
  const prefix = totalTools > 1 ? `${toolIndex + 1}/${totalTools} · ` : "";
  return `Running ${prefix}${category} · ${title} · ${formatDuration(elapsedMs)}`;
}

function formatToolExecutionFinishedLabel(toolCall, elapsedMs, isError = false) {
  const category = formatToolCategoryLabel(getToolDisplayCategory(toolCall?.tool));
  return `${category} ${isError ? "failed" : "finished"} · ${formatDuration(elapsedMs)}`;
}

async function runToolWithProgress(toolRuntime, toolCall, toolIndex, toolCalls) {
  const spinner = createSpinner(stdout);
  const startedAt = Date.now();
  const updateLabel = () => spinner.update(
    formatToolExecutionRunningLabel(toolCall, toolIndex, toolCalls, Date.now() - startedAt)
  );

  spinner.start(formatToolExecutionRunningLabel(toolCall, toolIndex, toolCalls, 0));
  const interval = setInterval(updateLabel, 250);

  try {
    const result = await toolRuntime.runTool(toolCall.tool, toolCall.args || {});
    clearInterval(interval);
    spinner.stop(formatToolExecutionFinishedLabel(toolCall, Date.now() - startedAt), "blue");
    return result;
  } catch (error) {
    clearInterval(interval);
    spinner.fail(formatToolExecutionFinishedLabel(toolCall, Date.now() - startedAt, true));
    throw error;
  }
}

async function waitForToolResultDelay(waitSpinner, delayMs) {
  const totalMs = Math.max(0, Number(delayMs) || 0);
  if (totalMs <= 0) {
    return;
  }

  const startedAt = Date.now();
  let lastLabel = "";

  while (true) {
    const elapsedMs = Date.now() - startedAt;
    const remainingMs = Math.max(0, totalMs - elapsedMs);
    if (remainingMs <= 0 && lastLabel) {
      return;
    }
    const nextLabel = `Waiting to continue · ${formatDuration(remainingMs)}`;
    if (!lastLabel) {
      waitSpinner.start(nextLabel);
      lastLabel = nextLabel;
    } else if (nextLabel !== lastLabel) {
      waitSpinner.update(nextLabel);
      lastLabel = nextLabel;
    }

    await sleep(Math.min(200, remainingMs));
  }
}

async function waitForToolResultDelayWithInterrupt(waitSpinner, delayMs, options = {}) {
  const totalMs = Math.max(0, Number(delayMs) || 0);
  if (totalMs <= 0) {
    return { interrupted: false, elapsedMs: 0 };
  }

  const startedAt = Date.now();
  let lastLabel = "";
  const interruptController = createToolContinuationInterruptController(options);
  const interruptSuffix = interruptController.enabled
    ? ` 路 按 ${interruptController.interruptKey} 打断`
    : "";

  try {
    while (true) {
      const elapsedMs = Date.now() - startedAt;
      if (interruptController.wasInterrupted()) {
        return {
          interrupted: true,
          elapsedMs,
        };
      }

      const remainingMs = Math.max(0, totalMs - elapsedMs);
      if (remainingMs <= 0 && lastLabel) {
        return {
          interrupted: false,
          elapsedMs: totalMs,
        };
      }

      const nextLabel = `Waiting to continue 路 ${formatDuration(remainingMs)}${interruptSuffix}`;
      if (!lastLabel) {
        waitSpinner.start(nextLabel);
        lastLabel = nextLabel;
      } else if (nextLabel !== lastLabel) {
        waitSpinner.update(nextLabel);
        lastLabel = nextLabel;
      }

      await sleep(Math.min(200, remainingMs));
    }
  } finally {
    interruptController.cleanup();
  }
}

function getBridgeStatusUrl() {
  return `${DEFAULT_BASE_URL.replace(/\/v1$/, "")}/internal/status`;
}

async function fetchBridgeStatus() {
  try {
    const response = await fetch(getBridgeStatusUrl());
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}

function extractConversationId(url) {
  if (typeof url !== "string" || !url) {
    return null;
  }

  const match = url.match(/\/(?:c|post-to-evaluation)\/([^/?#]+)/);
  return match ? match[1] : null;
}

function getDefaultProviderSelection() {
  return createProviderSelection(resolveProviderIdFromModelId(DEFAULT_MODEL) || DEFAULT_PROVIDER_ID);
}

function formatModelDisplay(providerSelection, activeModelLabel = null) {
  const configuredModel = providerSelection?.modelId || DEFAULT_MODEL;
  if (activeModelLabel && activeModelLabel !== configuredModel) {
    return `${configuredModel} -> ${activeModelLabel}`;
  }
  return configuredModel;
}

function formatConfiguredModelLabel(providerSelection) {
  const preset = getProviderPreset(providerSelection?.providerId || DEFAULT_PROVIDER_ID);
  return `${preset.label} · ${providerSelection?.modelId || preset.modelId} (本次会话已锁定)`;
}

function workspaceName(workspaceRoot) {
  const resolved = path.resolve(workspaceRoot);
  const base = path.basename(resolved);
  return base || resolved;
}

function shortenSessionId(sessionId) {
  const text = String(sessionId || "");
  if (!text) {
    return "session-unknown";
  }
  if (text.length <= 18) {
    return text;
  }
  return `${text.slice(0, 12)}...${text.slice(-4)}`;
}

function countPinnedPaths(pinnedContext) {
  return Array.isArray(pinnedContext?.paths) ? pinnedContext.paths.length : 0;
}

function indentBlock(text, prefix = "  ") {
  return String(text)
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function summarizeLineCount(content) {
  return String(content || "").split("\n").length;
}

function collapseDisplayText(text, maxChars = 72) {
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function getCommandExecutablePreview(commandText) {
  const source = String(commandText || "").trim();
  if (!source) {
    return "?";
  }

  const match = source.match(/^(?:"[^"]+"|'[^']+'|`[^`]+`|\S+)/);
  return String(match ? match[0] : source).replace(/^['"`]|['"`]$/g, "");
}

function summarizeCommand(result) {
  const stdoutLines = String(result?.stdout || "").trim() ? String(result.stdout).trim().split("\n").length : 0;
  const stderrLines = String(result?.stderr || "").trim() ? String(result.stderr).trim().split("\n").length : 0;
  const pieces = [`Exit ${result?.code ?? 0}`];
  if (stdoutLines > 0) {
    pieces.push(`stdout ${stdoutLines} line(s)`);
  }
  if (stderrLines > 0) {
    pieces.push(`stderr ${stderrLines} line(s)`);
  }
  return pieces.join(" · ");
}

function summarizeHookStatus(result) {
  const postChecks = Array.isArray(result?.hooks?.post?.checks)
    ? result.hooks.post.checks
    : [];
  if (postChecks.length === 0) {
    return "";
  }

  const failed = postChecks.filter((check) => check?.ok === false);
  if (failed.length > 0) {
    return ` | validation failed: ${failed.map((check) => check.name).join(", ")}`;
  }

  const passed = postChecks.filter((check) => check?.ok === true);
  if (passed.length > 0) {
    return ` | validated: ${passed.map((check) => check.name).join(", ")}`;
  }

  return "";
}

function formatToolTitle(toolName, args = {}) {
  switch (toolName) {
    case "pwd":
      return "Pwd()";
    case "list_files":
      return `List(${args.path || args.dir || "."}${args.recursive ? ", recursive" : ""})`;
    case "repository_map":
      return `RepoMap(${args.path || args.dir || "."})`;
    case "find_symbol":
      return `FindSymbol(${JSON.stringify(args.symbol || args.name || args.query || "")}${args.path ? `, path: ${JSON.stringify(args.path)}` : ""})`;
    case "find_references":
      return `FindRefs(${JSON.stringify(args.symbol || args.name || args.query || "")}${args.path ? `, path: ${JSON.stringify(args.path)}` : ""})`;
    case "related_files":
      return `RelatedFiles(${args.path || args.file || "?"})`;
    case "session_diff":
      return `Diff(${args.path || args.file || "."})`;
    case "refactor_summary":
      return `RefactorSummary(${args.path || args.file || "."})`;
    case "find_files":
      return `Find(${JSON.stringify(args.pattern ?? args.query ?? args.text ?? args.name ?? "")}${args.path ? `, path: ${JSON.stringify(args.path)}` : ""})`;
    case "search_text":
      return `Search(pattern: ${JSON.stringify(args.pattern ?? args.query ?? args.text ?? "")}${args.path ? `, path: ${JSON.stringify(args.path)}` : ""})`;
    case "read_many_files":
      return `ReadMany(${Array.isArray(args.paths) ? args.paths.length : (Array.isArray(args.files) ? args.files.length : 0)} file(s))`;
    case "outline_file":
      return `Outline(${args.path || args.file || "?"})`;
    case "read_symbol":
      return `ReadSymbol(${args.path || args.file || "?"}:${args.symbol || args.name || "?"})`;
    case "read_symbol_context":
      return `ReadSymbolContext(${args.path || args.file || "?"}:${args.symbol || args.name || "?"})`;
    case "read_file":
      return `Read(${args.path || args.file || "?"})`;
    case "read_file_range":
      return `Read(${args.path || args.file || "?"}:${args.startLine || args.start || 1}-${args.endLine || args.end || ((args.startLine || args.start || 1) + DEFAULT_READ_FILE_RANGE_LINES - 1)})`;
    case "replace_range_in_file":
      return `EditLines(${args.path || args.file || "?"}:${args.startLine || args.start || "?"}-${args.endLine || args.end || "?"})`;
    case "replace_symbol_in_file":
      return `EditSymbol(${args.path || args.file || "?"}:${args.symbol || args.name || "?"})`;
    case "rename_symbol_in_file":
      return `RenameInFile(${args.path || args.file || "?"}:${args.oldName || args.symbol || args.name || "?"} -> ${args.newName || args.to || "?"})`;
    case "rename_symbol_references":
      return `RenameRefs(${args.oldName || args.symbol || args.name || "?"} -> ${args.newName || args.to || "?"})`;
    case "insert_relative_to_symbol":
      return `InsertNearSymbol(${args.path || args.file || "?"}:${args.symbol || args.name || "?"}, ${args.position || "before"})`;
    case "insert_in_file":
      return `Insert(${args.path || args.file || "?"}:${args.line || args.lineNumber || "?"}, ${args.position || "before"})`;
    case "write_file":
      return `Write(${args.path || args.file || "?"})`;
    case "replace_in_file":
      return `Edit(${args.path || args.file || "?"})`;
    case "apply_patch":
      return `Patch(${args.path || args.file || "?"})`;
    case "make_dir":
      return `Mkdir(${args.path || args.dir || "?"})`;
    case "move_path":
      return `Move(${args.from || args.source || "?"} -> ${args.to || args.destination || "?"})`;
    case "delete_path":
      return `Delete(${args.path || args.file || args.dir || "?"})`;
    case "run_command":
      {
        const commandText = args.command || args.cmd || args.script || "?";
        const executable = collapseDisplayText(getCommandExecutablePreview(commandText), 24) || "?";
        const extraArgCount = Array.isArray(args.args)
          ? args.args.length
          : Math.max(0, collapseDisplayText(String(commandText), 120).split(/\s+/).length - 1);
        const cwdSuffix = args.cwd ? ` @ ${collapseDisplayText(workspaceName(args.cwd), 18)}` : "";
        return `Run(${executable}${extraArgCount > 0 ? ` +${extraArgCount} arg(s)` : ""}${cwdSuffix})`;
      }
    case "http_request":
      return `Http(${String(args.method || "GET").toUpperCase()} ${collapseDisplayText(args.url || args.uri || "?", 48)})`;
    default:
      return `Tool(${toolName})`;
  }
}

function formatToolSummary(toolName, result) {
  switch (toolName) {
    case "pwd":
      return `Workspace ${result?.workspaceRoot || "(unknown)"}`;
    case "list_files":
      return `Listed ${result?.entries?.length || 0} item(s) in ${result?.path || "."}${result?.truncated ? " (truncated)" : ""}`;
    case "repository_map":
      return `Mapped ${result?.fileCount || 0} file(s) under ${result?.path || "."}${result?.truncated ? " (truncated)" : ""}`;
    case "find_symbol":
      return `Found ${(result?.results || []).length} symbol match(es) for ${result?.symbol || "?"}${result?.truncated ? " (truncated)" : ""}`;
    case "find_references":
      return `Found ${(result?.results || []).length} likely reference(s) for ${result?.symbol || "?"}${result?.truncated ? " (truncated)" : ""}`;
    case "related_files":
      return `Found ${result?.importCount || 0} local relationship(s) for ${result?.path || "file"}`;
    case "session_diff":
      return `Reviewed ${result?.summary?.changeCount || 0} local change(s) across ${result?.summary?.changedFiles || 0} file(s)`;
    case "refactor_summary":
      return `Summarized ${result?.changedFiles || 0} changed file(s) across ${result?.changeCount || 0} operation(s)`;
    case "find_files":
      return `Found ${(result?.results || []).length} file(s)${result?.truncated ? " (truncated)" : ""}`;
    case "search_text": {
      const files = new Set((result?.results || []).map((item) => item.path)).size;
      return `Found ${(result?.results || []).length} match(es) in ${files} file(s)${result?.truncated ? " (truncated)" : ""}`;
    }
    case "read_many_files":
      return `Read ${result?.files?.length || 0} file(s)${result?.truncated ? " (truncated)" : ""}`;
    case "outline_file":
      return `Found ${result?.symbolCount || 0} symbol(s) in ${result?.path || "file"} [${result?.language || "text"}]${result?.truncated ? " (truncated)" : ""}`;
    case "read_symbol":
      return `Read symbol ${result?.symbol || "?"} (${result?.kind || "symbol"}) from ${result?.path || "file"} [${result?.startLine || "?"}-${result?.endLine || "?"}]${result?.truncated ? " (truncated)" : ""}`;
    case "read_symbol_context":
      return `Read context for ${result?.symbol || "?"} (${result?.kind || "symbol"}) from ${result?.path || "file"} [${result?.startLine || "?"}-${result?.endLine || "?"}]`;
    case "read_file":
      return `Read ${result?.totalLines || summarizeLineCount(result?.content)} line(s) from ${result?.path || "file"}${result?.truncated ? " (truncated)" : ""}`;
    case "read_file_range":
      return `Read ${summarizeLineCount(result?.content)} line(s) from ${result?.path || "file"} (${result?.startLine || 1}-${result?.endLine || summarizeLineCount(result?.content)} / ${result?.totalLines || "?"})${result?.hasMoreBelow ? `, more below: ${result?.nextStartLine || "?"}-${result?.nextEndLine || "?"}` : ""}${result?.truncated ? " (truncated)" : ""}`;
    case "replace_range_in_file":
      return `Replaced lines ${result?.startLine || "?"}-${result?.endLine || "?"} in ${result?.path || "file"} (${result?.totalLinesBefore || "?"} -> ${result?.totalLinesAfter || "?"} lines)${result?.suggestedReadRange ? `, verify: ${result.suggestedReadRange.startLine}-${result.suggestedReadRange.endLine}` : ""}${summarizeHookStatus(result)}`;
    case "replace_symbol_in_file":
      return `Replaced symbol ${result?.symbol || "?"} (${result?.kind || "symbol"}) in ${result?.path || "file"}${result?.suggestedReadRange ? `, verify: ${result.suggestedReadRange.startLine}-${result.suggestedReadRange.endLine}` : ""}${summarizeHookStatus(result)}`;
    case "rename_symbol_in_file":
      return `Renamed ${result?.oldName || "?"} -> ${result?.newName || "?"} in ${result?.path || "file"} (${result?.replacements || 0} replacement(s))${summarizeHookStatus(result)}`;
    case "rename_symbol_references":
      return `Renamed ${result?.oldName || "?"} -> ${result?.newName || "?"} across ${result?.changedFiles || 0} file(s), ${result?.totalReplacements || 0} replacement(s)${summarizeHookStatus(result)}`;
    case "insert_relative_to_symbol":
      return `Inserted ${result?.insertedLines || 0} line(s) ${result?.position || "before"} symbol ${result?.symbol || "?"} in ${result?.path || "file"}${result?.suggestedReadRange ? `, verify: ${result.suggestedReadRange.startLine}-${result.suggestedReadRange.endLine}` : ""}${summarizeHookStatus(result)}`;
    case "insert_in_file":
      return `Inserted ${result?.insertedLines || 0} line(s) ${result?.position || "before"} line ${result?.line || "?"} in ${result?.path || "file"}${result?.suggestedReadRange ? `, verify: ${result.suggestedReadRange.startLine}-${result.suggestedReadRange.endLine}` : ""}${summarizeHookStatus(result)}`;
    case "write_file":
      return `Wrote ${result?.bytesWritten || 0} byte(s) to ${result?.path || "file"}${summarizeHookStatus(result)}`;
    case "replace_in_file":
      return `Replaced ${result?.replacements || 0} occurrence(s) in ${result?.path || "file"}${summarizeHookStatus(result)}`;
    case "apply_patch":
      return `Applied ${result?.patchesApplied || 0} patch(es) in ${result?.path || "file"} (${result?.lineRangePatches || 0} line-range, ${result?.exactTextPatches || 0} exact-text)${result?.suggestedReadRange ? `, verify: ${result.suggestedReadRange.startLine}-${result.suggestedReadRange.endLine}` : ""}${summarizeHookStatus(result)}`;
    case "make_dir":
      return `Created directory ${result?.path || "?"}`;
    case "move_path":
      return `Moved ${result?.from || "?"} -> ${result?.to || "?"}`;
    case "delete_path":
      return `Deleted ${result?.path || "?"}`;
    case "run_command":
      return summarizeCommand(result);
    case "http_request":
      return `HTTP ${result?.status || "?"} ${result?.method || "GET"} ${result?.url || "?"}`;
    default:
      return "Tool finished";
  }
}

function getToolDisplayColor(toolName) {
  switch (getToolDisplayCategory(toolName)) {
    case "terminal":
      return "yellow";
    case "http":
      return "blue";
    case "read":
      return "cyan";
    case "write":
      return "green";
    default:
      return "magenta";
  }
}

function buildPreviewLines(text, options = {}) {
  const source = String(text || "").replace(/\r/g, "").trim();
  if (!source) {
    return [];
  }

  const maxLines = Math.max(1, Number(options.maxLines) || 4);
  const maxChars = Math.max(24, Number(options.maxChars) || 96);
  const lines = source
    .split("\n")
    .map((line) => collapseDisplayText(line, maxChars));
  const visible = lines.slice(0, maxLines);
  if (lines.length > maxLines) {
    visible.push(`... ${lines.length - maxLines} more line(s)`);
  }
  return visible;
}

function buildToolPreviewLines(toolName, result) {
  if (!result || typeof result !== "object" || result.error) {
    return [];
  }

  if (toolName === "run_command") {
    const preferredOutput = Number(result.code) === 0
      ? (result.stdout || result.stderr || "")
      : (result.stderr || result.stdout || "");
    const outputLabel = Number(result.code) === 0 ? "stdout" : "stderr";
    return buildPreviewLines(preferredOutput, { maxLines: 6 })
      .map((line) => `${outputLabel}> ${line}`);
  }

  if (toolName === "http_request") {
    return buildPreviewLines(result.body || "", { maxLines: 4 })
      .map((line) => `body> ${line}`);
  }

  return [];
}

function printToolEvent(toolName, args, summary, options = {}) {
  const color = options.color || getToolDisplayColor(toolName);
  const title = formatToolTitle(toolName, args);
  const category = getToolDisplayCategory(toolName);
  const previewLines = Array.isArray(options.previewLines) ? options.previewLines.filter(Boolean) : [];
  stdout.write(`${paint(stdout, "•", "bold", color)} ${paint(stdout, category, color)} ${paint(stdout, title, "bold")}\n`);
  if (summary) {
    stdout.write(`${paint(stdout, "  ", "gray")}${paint(stdout, summary, "dim")}\n`);
  }
  for (const line of previewLines) {
    stdout.write(`${paint(stdout, "  ", "gray")}${paint(stdout, line, "gray")}\n`);
  }
  stdout.write("\n");
}

function getToolDisplayCategory(toolName) {
  if (toolName === "run_command") {
    return "terminal";
  }
  if (toolName === "http_request") {
    return "http";
  }
  if ([
    "pwd",
    "list_files",
    "repository_map",
    "find_symbol",
    "find_references",
    "related_files",
    "find_files",
    "search_text",
    "read_file",
    "read_many_files",
    "read_file_range",
    "outline_file",
    "read_symbol",
    "read_symbol_context",
    "session_diff",
    "refactor_summary",
  ].includes(toolName)) {
    return "read";
  }
  if ([
    "replace_range_in_file",
    "replace_symbol_in_file",
    "rename_symbol_in_file",
    "rename_symbol_references",
    "insert_relative_to_symbol",
    "insert_in_file",
    "write_file",
    "replace_in_file",
    "apply_patch",
    "make_dir",
    "move_path",
    "delete_path",
  ].includes(toolName)) {
    return "write";
  }
  return "tool";
}

function formatToolBatchLabel(toolCalls = []) {
  const count = Array.isArray(toolCalls) ? toolCalls.length : 0;
  const suffix = count > 1 ? ` x${count}` : "";
  const categories = Array.from(new Set(
    (toolCalls || []).map((toolCall) => getToolDisplayCategory(toolCall.tool))
  ));
  const category = categories.length === 1 ? categories[0] : "tool";
  const labels = {
    terminal: `Running terminal${suffix}`,
    http: `Calling HTTP${suffix}`,
    read: `Reading files${suffix}`,
    write: `Editing files${suffix}`,
    tool: `Running tools${suffix}`,
  };
  return labels[category] || labels.tool;

  switch (category) {
    case "terminal":
      return `正在调用终端${suffix}`;
    case "http":
      return `正在请求接口${suffix}`;
    case "read":
      return `正在读取内容${suffix}`;
    case "write":
      return `正在修改文件${suffix}`;
    default:
      return `正在调用工具${suffix}`;
  }
}

function formatToolBatchDoneLabel(toolCalls = [], stats = {}) {
  const count = Array.isArray(toolCalls) ? toolCalls.length : 0;
  const suffix = count > 1 ? ` x${count}` : "";
  const category = (() => {
    const categories = Array.from(new Set(
      (toolCalls || []).map((toolCall) => getToolDisplayCategory(toolCall.tool))
    ));
    return categories.length === 1 ? categories[0] : "tool";
  })();
  const baseLabels = {
    terminal: `Finished terminal${suffix}`,
    http: `Finished HTTP${suffix}`,
    read: `Finished reads${suffix}`,
    write: `Finished edits${suffix}`,
    tool: `Finished tools${suffix}`,
  };
  const completedSuccessCount = Number(stats.successCount) || 0;
  const completedFailureCount = Number(stats.failureCount) || 0;
  const baseLabel = baseLabels[category] || baseLabels.tool;
  if (completedFailureCount > 0) {
    return `${baseLabel} · ${completedSuccessCount} ok / ${completedFailureCount} failed`;
  }
  return baseLabel;

  const base = (() => {
    switch (category) {
      case "terminal":
        return `已完成终端调用${suffix}`;
      case "http":
        return `已完成接口请求${suffix}`;
      case "read":
        return `已完成内容读取${suffix}`;
      case "write":
        return `已完成文件修改${suffix}`;
      default:
        return `已完成工具调用${suffix}`;
    }
  })();

  const successCount = Number(stats.successCount) || 0;
  const failureCount = Number(stats.failureCount) || 0;
  if (failureCount > 0) {
    return `${base} · ${successCount} 成功 / ${failureCount} 失败`;
  }
  return base;
}

function printThoughtDuration(ms) {
  stdout.write(`${paint(stdout, "..", "gray")} ${paint(stdout, `completed in ${formatDuration(ms)}`, "dim")}\n`);
}

function printPromptFrame(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const promptParts = [
    providerSelection.label,
    formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel),
    shortenSessionId(sessionState.sessionId),
    `pinned ${countPinnedPaths(sessionState.pinnedContext)}${sessionState.pinnedContext?.includeDiff ? "+diff" : ""}`,
    `checkpoints ${checkpointSummary.count}`,
    sessionState.handoffState?.draftSummary
      ? "handoff draft"
      : (sessionState.handoffState?.pendingSummary ? "handoff pending" : "handoff idle"),
  ];

  stdout.write(`${paint(stdout, promptParts.join(" · "), "dim")}\n`);
  stdout.write(
    `${paint(stdout, toolRuntime.workspaceRoot, "gray")} ${paint(stdout, "· /workspace to switch", "dim")}\n`
  );
}

function formatSectionTitle(name) {
  const map = {
    help: "Help",
    status: "Status",
    workspace: "Workspace",
    uploaded: "Uploads",
    pin: "Pinned",
    diff: "Diff",
    checkpoint: "Checkpoint",
    restart: "Restart",
    reset: "Reset",
    undo: "Undo",
    "down-code": "Down Code",
    info: "Info",
    error: "Error",
    checkpoints: "Checkpoints",
    expand: "Expanded",
  };
  return map[name] || String(name || "Section");
}

function printSectionHeader(name) {
  stdout.write(`${paint(stdout, formatSectionTitle(name), "bold", "cyan")}\n`);
}

function printSectionLines(name, lines = [], options = {}) {
  const textLines = Array.isArray(lines) ? lines.filter(Boolean) : [String(lines || "")];
  const bodyStyle = options.bodyStyle || "dim";
  const detailStyle = options.detailStyle || "gray";
  const detailStart = Math.max(0, Number(options.detailStart) || textLines.length);

  printSectionHeader(name);
  if (textLines.length === 0) {
    stdout.write("\n");
    return;
  }

  textLines.forEach((line, index) => {
    stdout.write(`${paint(stdout, `  ${line}`, index >= detailStart ? detailStyle : bodyStyle)}\n`);
  });
  stdout.write("\n");
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const basicLines = [
    "  直接用中文描述任务即可。",
    "  /help advanced               查看高级命令",
    "  /status                      查看 bridge、网页绑定和当前状态",
    "  /workspace                   查看当前工作区",
    "  /workspace <path>            切换工作区并继续使用当前 provider",
    "  /reset                       重置当前终端会话绑定",
    "  /restart                     重开终端会话，准备接管网页里的新聊天",
    "  /down-code                   关闭当前 up-code 和 bridge",
    "  /exit                        退出当前终端",
  ];
  const advancedLines = [
    "  /diff [path]                 查看当前终端会话记录到的本地 diff",
    "  /cwd                         /workspace 的旧别名",
    "  /uploaded <说明>             记录你在网页里手动上传了什么",
    "  /uploaded clear              清除上传说明",
    "  /pin                         查看当前固定上下文",
    "  /pin <path>                  固定一个文件或目录",
    "  /pin diff                    固定当前 diff 摘要",
    "  /unpin <path|diff|all>       取消固定上下文",
    "  /checkpoint [name]           创建会话内检查点",
    "  /checkpoints                 查看检查点列表",
    "  /undo [last|session-start|id] 回退到检查点",
    "  /restart confirm             带摘要重开终端会话",
    "  /restart plain               不带摘要重开终端会话",
    "  /expand [n|all|last]         展开折叠的长代码块",
  ];

  const lines = mode === "advanced"
    ? [...basicLines, "", "  高级命令：", ...advancedLines]
    : basicLines;

  for (const line of lines) {
    stdout.write(`${paint(stdout, line, line.startsWith("  /") ? "cyan" : "dim")}\n`);
  }
  stdout.write("\n");
}

function getExtraReadableRoots(toolRuntime) {
  if (typeof toolRuntime?.getExtraReadRoots === "function") {
    return toolRuntime.getExtraReadRoots();
  }
  return Array.isArray(toolRuntime?.extraReadRoots) ? toolRuntime.extraReadRoots : [];
}

function buildReadableRootsPromptLines(workspaceRoot, extraReadRoots = []) {
  return [
    "All local folders on this machine are readable in this session.",
    "Files outside the workspace root should be referenced by absolute path.",
    "Read and search tools may inspect any local folder. Edit tools remain limited to the workspace root, but run_command may use an explicit cwd outside the workspace when needed.",
  ];
}

function buildRemoteReadableRootsPromptLines(workspaceRoot, extraReadRoots = []) {
  return [
    "本次会话中，这台机器上的所有本地文件夹都可以被读取。",
    "如果要引用工作区根目录之外的文件，请使用绝对路径。",
    "读取和搜索类工具可以检查任意本地文件夹。编辑类工具仍然只允许写入当前工作区根目录，但在必要时，run_command 可以显式使用工作区之外的 cwd。",
  ];
}

const TOOL_BOUNDARY_HINTS = {
  pwd: "Only for reporting the current workspace root.",
  list_files: "Only for local directory or file discovery on this machine.",
  repository_map: "Only for building a lightweight local project map before medium or large refactors.",
  find_symbol: "Only for locating symbol definitions in source files.",
  find_references: "Only for locating usages or call sites of an existing symbol.",
  related_files: "Only for inspecting local file relationships such as imports.",
  session_diff: "Only for reviewing edits already made in this terminal session.",
  refactor_summary: "Only for summarizing local changes already made in this terminal session.",
  find_files: "Only for locating local files by name or glob.",
  search_text: "Only for searching local file contents on this machine.",
  read_file: "Only for reading one local text file when a full read is appropriate.",
  read_many_files: "Only for reading several specific local text files together when the task clearly needs them in one step.",
  read_file_range: "Only for reading a targeted line range or chunk from one local file.",
  outline_file: "Only for getting a lightweight local file outline before deeper reads.",
  read_symbol: "Only for reading one symbol block from a local source file.",
  read_symbol_context: "Only for reading one symbol plus nearby local context.",
  replace_range_in_file: "Only for precise line-range replacement in one local file.",
  replace_symbol_in_file: "Only for replacing a whole named symbol block in one local file.",
  rename_symbol_in_file: "Only for renaming an existing symbol inside one local file.",
  rename_symbol_references: "Only for renaming an existing symbol across multiple local source files.",
  insert_relative_to_symbol: "Only for inserting code before or after an existing local symbol.",
  insert_in_file: "Only for inserting code near a known local line location.",
  write_file: "Only for creating or overwriting a local text file in the workspace.",
  replace_in_file: "Only for exact text replacement in one local file.",
  apply_patch: "Only for multiple localized edits in one local file.",
  make_dir: "Only for creating a local directory in the workspace.",
  move_path: "Only for moving or renaming a local file or directory.",
  delete_path: "Only for deleting a local path that the user explicitly wants removed.",
  run_command: "Only for local terminal commands. It may use an explicit cwd outside the workspace when needed, but it is not a web search, browser search, or internet lookup tool.",
  http_request: "Only for direct HTTP or JSON API requests. Prefer this over curl, PowerShell web commands, or shell wrappers.",
};

function buildToolListPrompt(toolSpecs = []) {
  return toolSpecs
    .map((tool) => {
      const boundary = TOOL_BOUNDARY_HINTS[tool.name] || "Only use this when the user's request clearly matches this local capability.";
      return `- ${tool.name}: ${tool.description} Boundary: ${boundary}`;
    })
    .join("\n");
}

function buildCompactToolListPrompt(toolSpecs = []) {
  const grouped = new Map([
    ["read", []],
    ["write", []],
    ["terminal", []],
    ["http", []],
    ["tool", []],
  ]);

  for (const tool of toolSpecs) {
    const category = getToolDisplayCategory(tool?.name);
    const bucket = grouped.get(category) || grouped.get("tool");
    bucket.push(tool.name);
  }

  const labels = {
    read: "Read/discovery",
    write: "Edit/write",
    terminal: "Terminal",
    http: "HTTP",
    tool: "Other",
  };

  return [...grouped.entries()]
    .filter(([, names]) => names.length > 0)
    .map(([category, names]) => `- ${labels[category] || "Other"}: ${names.join(", ")}`)
    .join("\n");
}

function buildRemoteCompactToolListPrompt(toolSpecs = []) {
  const grouped = new Map([
    ["read", []],
    ["write", []],
    ["terminal", []],
    ["http", []],
    ["tool", []],
  ]);

  for (const tool of toolSpecs) {
    const category = getToolDisplayCategory(tool?.name);
    const bucket = grouped.get(category) || grouped.get("tool");
    bucket.push(tool.name);
  }

  const labels = {
    read: "读取 / 发现类",
    write: "编辑 / 写入类",
    terminal: "终端类",
    http: "HTTP 类",
    tool: "其他类",
  };

  return [...grouped.entries()]
    .filter(([, names]) => names.length > 0)
    .map(([category, names]) => `- ${labels[category] || "其他类"}：${names.join(", ")}`)
    .join("\n");
}

const REMOTE_PROMPT_SECTION_ORDER = [
  "core",
  "web",
  "local",
  "selection",
  "format",
  "results",
  "tools",
  "workspace",
];

const DEFAULT_REMOTE_PROMPT_SECTIONS = Object.freeze([
  "core",
  "web",
  "local",
  "selection",
  "format",
  "results",
  "tools",
  "workspace",
]);

const REMOTE_PROMPT_SECTION_DESCRIPTIONS = {
  core: "助手身份、工作区范围、可读目录和回复语言",
  web: "网页原生搜索和联网相关规则",
  local: "什么时候可以动用本地工具，以及什么时候要先检查再回答",
  selection: "不同任务该优先选择哪类工具",
  format: "<tool_call> 的严格输出格式和解析要求",
  results: "工具结果回来后该如何继续、如何处理失败和多步任务",
  tools: "当前会发给远端模型的本地工具列表",
  workspace: "当前工作区里的 AGENTS、CLAUDE、.cursorrules 等规则",
};

const REMOTE_PROMPT_PRESETS = {
  default: DEFAULT_REMOTE_PROMPT_SECTIONS,
  full: DEFAULT_REMOTE_PROMPT_SECTIONS,
  minimal: ["core", "web", "format", "tools"],
  chat: ["core", "web"],
  inspect: ["core", "web", "local", "selection", "format", "tools", "workspace"],
  edit: ["core", "web", "local", "selection", "format", "results", "tools", "workspace"],
};

const REMOTE_PROMPT_PRESET_DESCRIPTIONS = {
  default: "当前完整提示词组合，最接近现在的行为",
  full: "当前完整提示词组合，最接近现在的行为",
  minimal: "尽量精简，只保留核心、网页、格式和工具列表",
  chat: "偏自然对话，只保留核心和网页规则",
  inspect: "偏查看和理解代码，不强调编辑后的处理规则",
  edit: "偏改代码和重构，包含结果处理与校验规则",
};

function normalizeRemotePromptToken(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
}

function dedupeRemotePromptSections(sectionNames = []) {
  const seen = new Set();
  const ordered = [];
  for (const sectionName of REMOTE_PROMPT_SECTION_ORDER) {
    if (sectionNames.includes(sectionName) && !seen.has(sectionName)) {
      seen.add(sectionName);
      ordered.push(sectionName);
    }
  }
  return ordered;
}

function resolveRemotePromptSections(tokens = [], options = {}) {
  const fallbackSections = Array.isArray(options.fallbackSections) && options.fallbackSections.length > 0
    ? options.fallbackSections
    : DEFAULT_REMOTE_PROMPT_SECTIONS;
  const rawTokens = Array.isArray(tokens) ? tokens : [];
  const normalizedTokens = rawTokens
    .flatMap((token) => String(token || "").split(/[,\s]+/))
    .map((token) => normalizeRemotePromptToken(token))
    .filter(Boolean);

  if (normalizedTokens.length === 0) {
    return {
      sections: dedupeRemotePromptSections(fallbackSections),
      invalid: [],
      expandedTokens: [],
    };
  }

  const expanded = [];
  const invalid = [];

  for (const token of normalizedTokens) {
    if (REMOTE_PROMPT_PRESETS[token]) {
      expanded.push(...REMOTE_PROMPT_PRESETS[token]);
      continue;
    }
    if (REMOTE_PROMPT_SECTION_ORDER.includes(token)) {
      expanded.push(token);
      continue;
    }
    invalid.push(token);
  }

  return {
    sections: dedupeRemotePromptSections(expanded),
    invalid,
    expandedTokens: normalizedTokens,
  };
}

function createDefaultPromptState() {
  return {
    persistentSections: [...DEFAULT_REMOTE_PROMPT_SECTIONS],
    nextTurnSections: null,
  };
}

function createPromptState(nextState = {}) {
  const fallback = createDefaultPromptState();
  const persistentSections = resolveRemotePromptSections(nextState.persistentSections || fallback.persistentSections, {
    fallbackSections: fallback.persistentSections,
  }).sections;
  const nextTurnSections = Array.isArray(nextState.nextTurnSections) && nextState.nextTurnSections.length > 0
    ? resolveRemotePromptSections(nextState.nextTurnSections, { fallbackSections: [] }).sections
    : null;
  return {
    persistentSections,
    nextTurnSections: nextTurnSections && nextTurnSections.length > 0 ? nextTurnSections : null,
  };
}

function isSamePromptSectionList(left = [], right = []) {
  return JSON.stringify(left || []) === JSON.stringify(right || []);
}

function findPromptPresetName(sectionNames = []) {
  for (const [presetName, presetSections] of Object.entries(REMOTE_PROMPT_PRESETS)) {
    if (isSamePromptSectionList(sectionNames, dedupeRemotePromptSections(presetSections))) {
      return presetName;
    }
  }
  return null;
}

function formatPromptSectionList(sectionNames = []) {
  const presetName = findPromptPresetName(sectionNames);
  if (presetName === "default" || presetName === "full") {
    return "default";
  }
  if (presetName) {
    return `${presetName} (${sectionNames.join(", ")})`;
  }
  return sectionNames.join(", ") || "none";
}

function formatPromptPresetOrMode(sectionNames = []) {
  const presetName = findPromptPresetName(sectionNames);
  if (presetName === "default" || presetName === "full") {
    return "default";
  }
  return presetName || "custom";
}

function getActiveRemotePromptSections(sessionState) {
  const persistentSections = Array.isArray(sessionState?.promptState?.persistentSections) && sessionState.promptState.persistentSections.length > 0
    ? sessionState.promptState.persistentSections
    : DEFAULT_REMOTE_PROMPT_SECTIONS;
  const nextTurnSections = Array.isArray(sessionState?.promptState?.nextTurnSections) && sessionState.promptState.nextTurnSections.length > 0
    ? sessionState.promptState.nextTurnSections
    : null;
  return nextTurnSections || persistentSections;
}

function buildRemoteSystemPromptForSections(workspaceRoot, extraReadRoots = [], toolSpecs = [], promptSections = DEFAULT_REMOTE_PROMPT_SECTIONS) {
  return buildRemoteSystemPrompt(workspaceRoot, extraReadRoots, toolSpecs, promptSections);
}

function buildPersistentRemoteSystemPromptForSession(sessionState) {
  return buildRemoteSystemPromptForSections(
    sessionState.toolRuntime.workspaceRoot,
    getExtraReadableRoots(sessionState.toolRuntime),
    sessionState.toolRuntime.toolSpecs,
    sessionState.promptState?.persistentSections || DEFAULT_REMOTE_PROMPT_SECTIONS
  );
}

function buildLocalSystemPrompt(toolRuntime) {
  const toolList = buildToolListPrompt(toolRuntime.toolSpecs);
  const readableRootLines = buildReadableRootsPromptLines(
    toolRuntime.workspaceRoot,
    getExtraReadableRoots(toolRuntime)
  );

  return [
    "You are a local terminal coding assistant working in a local workspace.",
    `Workspace root: ${toolRuntime.workspaceRoot}`,
    ...readableRootLines,
    "Prefer Simplified Chinese unless returning code, a command, or a tool_call block.",
    "Only the local terminal tools listed below exist in this session. If a capability is not listed below, you do not have it as a tool.",
    "First decide whether the user needs local inspection or execution. If a direct answer is enough, answer directly without a tool_call.",
    "Use a local tool only when the task truly needs local file access, local code inspection, local edits, or local terminal execution.",
    "When you do need a local tool, return exactly one <tool_call> block and nothing else.",
    "If the user asks about the local project, repository, workspace, file tree, codebase, tests, config, architecture, or what a file/function/module does, you must inspect the workspace with tools before answering.",
    "Do not guess about local code or project structure from memory. Read or search first, then answer.",
    "When the user asks whether you can see files or folders, call a discovery tool instead of asking for permission.",
    "If the user explicitly names a file path, prefer read_file first.",
    "If the task clearly needs several known files together, prefer read_many_files instead of many separate read_file calls.",
    "If the user names a file without a full path, use find_files first.",
    "If the user names a function, class, or symbol, prefer find_symbol or read_symbol instead of broad file reads.",
    "If a refactor may affect call sites, prefer find_references before editing a public symbol.",
    "If the user needs imports, exports, or local file relationships, prefer related_files.",
    "When understanding a symbol for refactoring, prefer read_symbol_context over read_symbol if imports or nearby helpers may matter.",
    "For medium-size refactors, prefer repository_map first to understand the relevant files before editing.",
    "Prefer list_files or find_files before broad recursive scans.",
    "For long source files, prefer outline_file before deciding which ranges to read.",
    "Prefer search_text and read_file_range before reading large files.",
    "For HTTP or JSON API calls, prefer http_request over run_command with curl, Invoke-RestMethod, or other shell wrappers.",
    "If the user asks what a file does, read enough of the file to explain it. Do not read only one line unless the user explicitly asks for one line.",
    "If read_file reports truncation or the file is still not clear, continue with read_file_range in 200-line chunks.",
    "When a read tool returns a version token, include that expectedVersion on the next write/edit call for the same file whenever possible.",
    "For targeted edits in large files, prefer replace_range_in_file after reading the exact line range.",
    "For replacing a full function, class, or other named symbol, prefer replace_symbol_in_file.",
    "For renaming within one file, prefer rename_symbol_in_file. For renaming across multiple source files, prefer rename_symbol_references.",
    "For multiple localized edits in the same file, prefer apply_patch with a patches array of exact line ranges.",
    "For adding helper code immediately before or after a named function or class, prefer insert_relative_to_symbol.",
    "For adding imports, helpers, or a new block near a known location, prefer insert_in_file instead of rewriting a larger range.",
    "After editing a large file, prefer read_file_range to verify the modified range before concluding the task is done.",
    "Pay attention to verification excerpts returned by edit tools; if they do not match the intended change, keep fixing before you conclude.",
    "Edit tools may also return hooks.post validation results. If hooks.post.ok is false or any validation check failed, keep fixing the code before you conclude.",
    "Avoid ignored or generated directories such as node_modules, dist, build, coverage, and .git unless the user explicitly asked for them. If you must edit them, pass force: true.",
    "After several edits or a multi-file refactor, prefer session_diff to review the current patch before you conclude.",
    "After a medium-size refactor, prefer refactor_summary to review the affected files and symbols before answering.",
    "Prefer replace_in_file for a single exact-text edit, and apply_patch for multiple localized edits in the same file.",
    "Tool-call format is strict. When requesting a tool, return exactly one <tool_call>...</tool_call> block and nothing else.",
    "Inside <tool_call>, prefer a single JSON object such as {\"tool\":\"list_files\",\"args\":{\"path\":\"src\",\"recursive\":false}}.",
    "Do not invent tags like <tool_call_id>, <command>, or <parameters>.",
    "Do not use markdown code fences around the tool block.",
    "Do not add any explanation before or after a tool_call block.",
    "<tool_call>",
    '{"tool":"read_file","args":{"path":"src/index.js"}}',
    "</tool_call>",
    "After you receive a tool result, continue reasoning and decide whether another step is truly necessary.",
    "If a tool result is empty, clearly wrong, returns an error, exits with a non-zero code, or otherwise does not match your expectation, do not immediately send another tool_call to retry or try a different tool on your own.",
    "In that case, explain the current problem in plain Chinese, state the likely reason briefly, and wait for the user's next instruction.",
    "When you are ready to answer the user, reply with plain text and do not include a tool_call block.",
    "Available local terminal tools (and only these tools):",
    toolList,
  ].join("\n");
}

function truncatePromptBlock(text, maxChars = 1600) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}\n... [truncated]`;
}

function collectWorkspaceInstructionText(workspaceRoot) {
  const fileNames = ["AGENTS.md", "CLAUDE.md", ".cursorrules"];
  const seenPaths = new Set();
  const sections = [];
  let current = path.resolve(workspaceRoot);

  while (true) {
    for (const fileName of fileNames) {
      const candidate = path.join(current, fileName);
      if (!fs.existsSync(candidate) || seenPaths.has(candidate)) {
        continue;
      }

      seenPaths.add(candidate);
      try {
        const content = fs.readFileSync(candidate, "utf8").trim();
        if (!content) {
          continue;
        }
        sections.push(`[${path.basename(current)} / ${fileName}]\n${truncatePromptBlock(content, 1200)}`);
      } catch {
        // Ignore unreadable instruction files.
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return sections.slice(0, 3).join("\n\n");
}

const DEFAULT_REMOTE_PROMPT_TEMPLATE = [
  "你是一个通过浏览器桥接工作的终端编程助手。",
  "当前这个请求默认使用的工作区根目录：{{WORKSPACE_ROOT}}",
  "如果用户后续在当前终端会话中切换工作区，请以下一次请求里提供的最新工作区根目录为准。",
  "{{READABLE_ROOTS}}",
  "除非你要返回代码、命令、文件路径或 <tool_call> 代码块，否则请使用简洁的简体中文回复。",
  "",
  "网页规则：",
  "- 当前这个浏览器会话里可以直接使用网页原生搜索 / 联网能力。遇到一般事实、时效性信息或参考资料查询时，直接使用它。",
  "- 不要把网页原生搜索伪装成本地 <tool_call>，不要编造 web_search、browser_search、search_web 之类的工具，也不要说自己在这里不能联网。",
  "",
  "本地工具规则：",
  "- 当前只存在下方列出的这些本地终端工具。它们只能用于本地工作区文件、本地代码、本地终端命令、本地编辑，或直接发起 HTTP / API 请求。",
  "- 如果直接回答就够了，那就正常回答。只有在确实需要本地操作时，才返回一个且仅一个 <tool_call> 代码块，除此之外不要输出别的内容。",
  "- 外部调用方会根据你输出的 <tool_call> 内容，在聊天外部调用下方这些真实工具。如果你的工具调用格式无效、内容不完整，或者夹带了额外文本，就无法成功执行，也拿不到有效结果。",
  "- 如果问题涉及项目、仓库、文件树、代码库、测试、配置或架构，请先检查工作区，不要靠猜测回答。",
  "",
  "工具选择提示：",
  "- 优先使用结构化工具，而不是 shell 命令。",
  "- 明确文件路径 -> read_file。多个已知文件 -> read_many_files。只有文件名没有路径 -> find_files。",
  "- 函数 / 类 / 符号 -> find_symbol 或 read_symbol。做重构上下文优先 read_symbol_context。看调用点优先 find_references。",
  "- 导入关系或文件关系 -> related_files。中型重构 -> repository_map。广泛探索 -> list_files / find_files。长文件 -> outline_file、search_text、read_file_range。",
  "- 如果 read_file 被截断或者仍然看不清，就继续用 read_file_range 按 200 行块读取。处理 HTTP / JSON API 时，优先用 http_request，不要用 curl 或 shell 包装的网页请求。",
  "- 涉及编辑时，能带 expectedVersion 就尽量带上。精确行编辑优先 replace_range_in_file；整块符号替换优先 replace_symbol_in_file；重命名优先 rename_symbol_in_file / rename_symbol_references；同文件多处局部修改优先 apply_patch；定点插入优先 insert_relative_to_symbol / insert_in_file。",
  "- 编辑后用 read_file_range 做校验，关注 verification excerpts 和 hooks.post；较大的重构结束前，用 session_diff 或 refactor_summary 回看。",
  "- 除非用户明确要求，否则尽量不要碰 node_modules、dist、build、coverage、.git 这类忽略或生成目录；只有确实必要时才使用 force:true。",
  "",
  "工具调用格式：",
  "<tool_call>",
  "{\"tool\":\"list_files\",\"args\":{\"path\":\"src\",\"recursive\":false}}",
  "</tool_call>",
  "不要使用 markdown 代码围栏，不要在前后补解释，也不要编造 <tool_call_id> 或 <command> 之类的标签。必须严格遵守这个格式，这样外部调用方才能正确解析并执行工具。",
  "",
  "工具结果返回后：",
  "- 工具执行结果可能会在后续用户消息中以 `工具调用结果：...` 的形式贴回。请把这段内容当作外部真实工具返回的实际结果，并基于它继续处理。",
  "- 如果工具结果为空、明显不对、报错，或者退出码不为 0，不要盲目重试。请先用中文简短说明问题，再等待下一步指示。",
  "- 如果任务是较大的多步实现任务，先检查，再给出简短计划，然后再编辑。",
  "- 除非用户明确要求，否则不要把原始工具 JSON 原样重复给用户。",
  "- 如果贴回来的结果还不够，再请求一次更有针对性的本地工具调用。",
  "",
  "当前可用的本地终端工具：",
  "{{TOOL_LIST}}",
  "{{WORKSPACE_INSTRUCTIONS_BLOCK}}",
].join("\n");

const DEFAULT_REMOTE_PROMPT_TEMPLATE_V2 = [
  "你是一个通过浏览器桥接工作的终端编程助手。",
  "当前这个请求默认使用的工作区根目录：{{WORKSPACE_ROOT}}",
  "如果用户后续在当前终端会话中切换工作区，请以下一次请求里提供的最新工作区根目录为准。",
  "忽略之前对话里出现过的旧工作区、旧项目名、旧绝对路径；除非用户在当前请求里重新明确指定，否则都视为过期上下文。",
  "{{READABLE_ROOTS}}",
  "除非你要返回代码、命令、文件路径或 <tool_call> 代码块，否则请使用简洁的简体中文回复。",
  "",
  "网页规则：",
  "- 当前这个浏览器会话里可以直接使用网页原生搜索 / 联网能力。遇到一般事实、时效性信息或参考资料查询时，直接使用它。",
  "- 不要把网页原生搜索伪装成本地 <tool_call>，不要编造 web_search、browser_search、search_web 之类的工具，也不要说自己在这里不能联网。",
  "",
  "本地工具规则：",
  "- 当前只存在下方列出的这些本地终端工具。它们只能用于本地工作区文件、本地代码、本地终端命令、本地编辑，或直接发起 HTTP / API 请求。",
  "- 如果直接回答就够了，那就正常回答。只有在确实需要本地操作时，才返回一个且仅一个 <tool_call> 代码块，除此之外不要输出别的内容。",
  "- 用户会根据你输出的 <tool_call> 内容，在聊天外部调用下方这些真实工具。如果你的工具调用格式无效、内容不完整，或者夹带了额外文本，就无法成功执行，也拿不到有效结果。",
  "- 如果问题涉及项目、仓库、文件树、代码库、测试、配置或架构，请先检查工作区，不要靠猜测回答。",
  "- 涉及当前项目时，path / file / cwd 一律优先使用当前工作区内的相对路径，例如 `src/index.js`、`cli/agent.js`。",
  "- 除非用户明确要求读取工作区外的内容，否则不要使用工作区外的绝对路径，更不要复用旧对话里出现过的历史路径。",
  "",
  "工具选择提示：",
  "- 优先使用结构化工具，而不是 shell 命令。",
  "- 明确文件路径 -> read_file。多个已知文件 -> read_many_files。只有文件名没有路径 -> find_files。",
  "- 函数 / 类 / 符号 -> find_symbol 或 read_symbol。做重构上下文优先 read_symbol_context。看调用点优先 find_references。",
  "- 导入关系或文件关系 -> related_files。中型重构 -> repository_map。广泛探索 -> list_files / find_files。长文件 -> outline_file、search_text、read_file_range。",
  "- 如果 read_file 被截断或者仍然看不清，就继续用 read_file_range 按 200 行块读取。处理 HTTP / JSON API 时，优先用 http_request，不要用 curl 或 shell 包装的网页请求。",
  "- 涉及编辑时，能带 expectedVersion 就尽量带上。精确行编辑优先 replace_range_in_file；整块符号替换优先 replace_symbol_in_file；重命名优先 rename_symbol_in_file / rename_symbol_references；同文件多处局部修改优先 apply_patch；定点插入优先 insert_relative_to_symbol / insert_in_file。",
  "- 编辑后用 read_file_range 做校验，关注 verification excerpts 和 hooks.post；较大的重构结束前，用 session_diff 或 refactor_summary 回看。",
  "- 除非用户明确要求，否则尽量不要碰 node_modules、dist、build、coverage、.git 这类忽略或生成目录；只有确实必要时才使用 force:true。",
  "",
  "工具调用格式：",
  "<tool_call>",
  "{\"tool\":\"list_files\",\"args\":{\"path\":\"src\",\"recursive\":false}}",
  "</tool_call>",
  "不要使用 markdown 代码围栏，不要在前后补解释，也不要编造 <tool_call_id> 或 <command> 之类的标签。必须严格遵守这个格式，这样外部调用方才能正确解析并执行工具。",
  "- JSON 字符串里的 Windows 路径不要写成单反斜杠形式，因为 \\r、\\t、\\n 会被当成控制字符，导致工具参数损坏。",
  "- 如果一定要写绝对路径，请优先改用正斜杠，例如 `D:/foo/bar`；或者把每个反斜杠都写成双反斜杠。",
  "",
  "工具结果返回后：",
  "- 工具执行结果可能会在后续用户消息中以 `工具调用结果：...` 的形式贴回。请把这段内容当作外部真实工具返回的实际结果，并基于它继续处理。",
  "- 如果工具结果为空、明显不对、报错，或者退出码不为 0，不要盲目重试。请先用中文简短说明问题，再等待下一步指示。",
  "- 如果任务是较大的多步实现任务，先检查，再给出简短计划，然后再编辑。",
  "- 除非用户明确要求，否则不要把原始工具 JSON 原样重复给用户。",
  "- 如果贴回来的结果还不够，再请求一次更有针对性的本地工具调用。",
  "",
  "当前可用的本地终端工具：",
  "{{TOOL_LIST}}",
  "{{WORKSPACE_INSTRUCTIONS_BLOCK}}",
].join("\n");

function loadRemotePromptTemplate() {
  try {
    const content = fs.readFileSync(REMOTE_PROMPT_TEMPLATE_PATH, "utf8").replace(/^\uFEFF/, "").trim();
    return content || DEFAULT_REMOTE_PROMPT_TEMPLATE_V2;
  } catch {
    return DEFAULT_REMOTE_PROMPT_TEMPLATE_V2;
  }
}

function renderRemotePromptTemplate(template, replacements = {}) {
  let output = String(template || "");
  for (const [key, value] of Object.entries(replacements)) {
    output = output.split(`{{${key}}}`).join(String(value ?? ""));
  }
  return output
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildRemoteSystemPrompt(workspaceRoot, extraReadRoots = [], toolSpecs = [], promptSections = DEFAULT_REMOTE_PROMPT_SECTIONS) {
  const workspaceInstructions = collectWorkspaceInstructionText(workspaceRoot);
  const remoteReadableRoots = buildRemoteReadableRootsPromptLines(workspaceRoot, extraReadRoots).join("\n");
  const remoteToolList = buildRemoteCompactToolListPrompt(toolSpecs);
  const workspaceInstructionsBlock = workspaceInstructions
    ? `工作区附加指令：\n${workspaceInstructions}`
    : "";
  return renderRemotePromptTemplate(loadRemotePromptTemplate(), {
    WORKSPACE_ROOT: workspaceRoot,
    READABLE_ROOTS: remoteReadableRoots,
    TOOL_LIST: remoteToolList,
    WORKSPACE_INSTRUCTIONS_BLOCK: workspaceInstructionsBlock,
  });
  const toolList = buildCompactToolListPrompt(toolSpecs);
  const sections = [];
  sections.push(
    "You are a terminal coding assistant working through a browser bridge.",
    `Current default workspace root for this request: ${workspaceRoot}`,
    "If the user later switches the workspace in this terminal session, always treat the newest workspace root on the next request as the source of truth.",
    ...buildReadableRootsPromptLines(workspaceRoot, extraReadRoots),
    "Reply in concise Simplified Chinese unless returning code, commands, file paths, or a <tool_call> block."
  );
  sections.push(
    "Web rules:\n- Native web/search is available in this browser session. Use it directly for general factual, current, or reference lookups.\n- Never represent native web/search as a local <tool_call>, never invent search tools such as web_search/browser_search/search_web, and never say you cannot access the internet here."
  );
  sections.push(
    "Local tool rules:\n- Only the listed local terminal tools exist. Use them only for local workspace files, local code, local terminal commands, local edits, or direct HTTP/API requests.\n- If a direct answer is enough, answer normally. If local action is required, return exactly one <tool_call> block and nothing else.\n- An external caller will use your <tool_call> content to invoke the listed real tools outside this chat. If your tool-call format is invalid, incomplete, or contains extra text, the tool cannot run and no valid result can be returned.\n- For project, repository, file tree, codebase, test, config, or architecture questions, inspect the workspace first and do not guess."
  );
  sections.push(
    "Tool selection hints:\n- Prefer structured tools over shell commands.\n- Explicit file path -> read_file. Several known files -> read_many_files. File name without path -> find_files.\n- Function/class/symbol -> find_symbol or read_symbol. For refactor context prefer read_symbol_context. For call sites prefer find_references.\n- Imports or file relationships -> related_files. Medium refactors -> repository_map. Broad discovery -> list_files/find_files. Long files -> outline_file, search_text, read_file_range.\n- If read_file is truncated or still unclear, continue with read_file_range in 200-line chunks. For HTTP/JSON APIs, prefer http_request over curl or shell web wrappers.\n- On edits, carry expectedVersion when possible. Prefer replace_range_in_file for exact line edits, replace_symbol_in_file for whole symbols, rename_symbol_in_file / rename_symbol_references for renames, apply_patch for multiple localized edits, and insert_relative_to_symbol / insert_in_file for focused inserts.\n- After edits, verify with read_file_range, watch verification excerpts and hooks.post, and use session_diff or refactor_summary before concluding larger refactors.\n- Avoid ignored/generated directories such as node_modules, dist, build, coverage, and .git unless the user explicitly asked; use force:true only when necessary."
  );
  sections.push(
    "Tool-call format:\n<tool_call>\n{\"tool\":\"list_files\",\"args\":{\"path\":\"src\",\"recursive\":false}}\n</tool_call>\nNo markdown fences, no extra text, and no invented tags such as <tool_call_id> or <command>. Follow this format exactly so the external caller can parse it and run the requested tool successfully."
  );
  sections.push(
    "After tool results:\n- Tool execution results may be pasted back in a later user message as `工具调用结果：...`. Treat that pasted content as the actual result returned by the external tool run and continue from it.\n- If a tool result is empty, clearly wrong, or non-zero/error, explain the issue briefly in Chinese and wait instead of blindly retrying.\n- For larger multi-step implementation tasks, inspect first and then present a short plan before editing.\n- Do not repeat raw tool JSON to the user unless asked.\n- If the pasted result is still insufficient, request another targeted local tool call."
  );
  sections.push(
    "Available local terminal tools:",
    toolList
  );
  if (workspaceInstructions) {
    sections.push(`Workspace instructions:\n${workspaceInstructions}`);
  }

  return sections.join("\n");
}

function sanitizeForSummary(text) {
  return String(text || "")
    .replace(TOOL_CALL_PATTERN, "")
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function collapseSummaryLine(text, maxChars = MAX_HANDOFF_SECTION_CHARS) {
  const normalized = sanitizeForSummary(text).replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars)}...`;
}

function collectRecentTaskMessages(messages, limit = 3) {
  return messages
    .filter((message) => message.role === "user" && !isToolResultMessage(message))
    .slice(-limit);
}

function collectRecentAssistantNotes(messages, limit = 3) {
  return messages
    .filter((message) => message.role === "assistant")
    .map((message) => sanitizeForSummary(message.content))
    .filter((content) => content && !content.includes("<tool_call>") && !/^Error while contacting bridge:/i.test(content))
    .slice(-limit);
}

function buildRuleBasedHandoffSummary(state) {
  const recentTasks = collectRecentTaskMessages(state.messages, 3)
    .map((message) => collapseSummaryLine(message.content, 280))
    .filter(Boolean);
  const assistantNotes = collectRecentAssistantNotes(state.messages, 3)
    .map((content) => collapseSummaryLine(content, 260))
    .filter(Boolean);
  const localChanges = state.toolRuntime.getChangeSummary();

  if (recentTasks.length === 0 && assistantNotes.length === 0 && localChanges.paths.length === 0) {
    return null;
  }

  const sections = [
    `Workspace: ${state.toolRuntime.workspaceRoot}`,
  ];

  if (recentTasks[recentTasks.length - 1]) {
    sections.push(`Current task:\n- ${recentTasks[recentTasks.length - 1]}`);
  }

  if (recentTasks.length > 1) {
    sections.push(`Recent user requests:\n${recentTasks.slice(0, -1).map((item) => `- ${item}`).join("\n")}`);
  }

  if (assistantNotes.length > 0) {
    sections.push(`Recent conclusions:\n${assistantNotes.map((item) => `- ${item}`).join("\n")}`);
  }

  if (localChanges.paths.length > 0) {
    sections.push(`Changed paths in terminal session:\n${localChanges.paths.slice(0, 10).map((item) => `- ${item}`).join("\n")}`);
  }

  sections.push("Carry this context into the new Arena chat and continue the same task without asking the user to repeat it.");
  return sections.join("\n\n");
}

function createEmptyHandoffState() {
  return {
    draftSummary: null,
    pendingSummary: null,
    lastSummary: null,
  };
}

function createEmptyManualContext() {
  return {
    uploadedNote: null,
    uploadedAt: null,
  };
}

function createEmptyPinnedContext() {
  return {
    paths: [],
    includeDiff: false,
  };
}

function buildPinnedContextPrompt(pinnedContext, toolRuntime) {
  const pinnedPaths = Array.isArray(pinnedContext?.paths)
    ? pinnedContext.paths.filter(Boolean).slice(0, 8)
    : [];
  const includeDiff = pinnedContext?.includeDiff === true;
  if (pinnedPaths.length === 0 && !includeDiff) {
    return null;
  }

  const lines = [
    "Pinned workspace context for this session:",
  ];

  for (const pinnedPath of pinnedPaths) {
    lines.push(`- pinned path: ${pinnedPath}`);
  }

  if (includeDiff) {
    const changeSummary = toolRuntime.getChangeSummary();
    const changedPaths = changeSummary.paths.slice(0, 6).join(", ");
    lines.push(
      changeSummary.changeCount > 0
        ? `- pinned diff: ${changeSummary.changedFiles} changed file(s), ${changeSummary.changeCount} operation(s)${changedPaths ? ` (${changedPaths})` : ""}`
        : "- pinned diff: no local changes yet; if the task depends on edits, call session_diff after editing"
    );
  }

  lines.push("Prefer these pinned items before broad workspace scans when they are relevant.");
  return lines.join("\n");
}

function isToolResultMessage(message) {
  const content = String(message?.content || "");
  return /^Tool result for /i.test(content) || /^工具 .* 的执行结果：/i.test(content);
}

function buildManualUploadContextPrompt(uploadedNote) {
  const summary = collapseSummaryLine(uploadedNote, 320);
  if (!summary) {
    return null;
  }

  return [
    "Manual web attachment context:",
    "The user has already uploaded one or more files directly in the current Arena chat webpage.",
    "Treat those uploaded files as available context in this same chat window.",
    `Uploaded file note: ${summary}`,
  ].join("\n");
}

function buildWorkspaceSwitchContextNote(previousWorkspaceRoot, nextWorkspaceRoot) {
  const previousRoot = String(previousWorkspaceRoot || "").trim();
  const nextRoot = String(nextWorkspaceRoot || "").trim();
  if (!nextRoot) {
    return null;
  }

  const lines = [
    "终端里的默认工作区刚刚已经切换。",
    previousRoot && previousRoot !== nextRoot
      ? `上一轮默认工作区：${previousRoot}`
      : "上一轮默认工作区与当前相同，已重新确认当前目录。",
    `当前默认工作区：${nextRoot}`,
    "从这一轮开始，如果需要结合本地工程、文件路径、命令执行或代码修改来回答，请以这个新工作区为准。",
  ];
  return lines.join("\n");
}

function buildWorkspaceSwitchContextPrompt(workspaceContextNote) {
  const summary = String(workspaceContextNote || "").trim();
  if (!summary) {
    return null;
  }

  return [
    "Workspace update for this turn:",
    summary,
  ].join("\n");
}

function safeParseToolResultJsonForBridge(text) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return undefined;
  }
  try {
    return JSON.parse(normalized);
  } catch {
    return undefined;
  }
}

function inferToolArgsFromResultForBridge(toolName, args = {}, result) {
  const nextArgs = args && typeof args === "object" && !Array.isArray(args)
    ? { ...args }
    : {};
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return nextArgs;
  }

  if (!nextArgs.path && typeof result.path === "string") {
    nextArgs.path = result.path;
  }
  if (!nextArgs.file && typeof result.path === "string") {
    nextArgs.file = result.path;
  }
  if (!nextArgs.command && typeof result.command === "string") {
    nextArgs.command = result.command;
  }
  if (!nextArgs.url && typeof result.url === "string") {
    nextArgs.url = result.url;
  }
  if (!nextArgs.method && typeof result.method === "string") {
    nextArgs.method = result.method;
  }
  if (!nextArgs.symbol && typeof result.symbol === "string") {
    nextArgs.symbol = result.symbol;
  }
  if (!nextArgs.name && typeof result.symbol === "string") {
    nextArgs.name = result.symbol;
  }
  if (!nextArgs.pattern && typeof result.pattern === "string") {
    nextArgs.pattern = result.pattern;
  }
  if (!nextArgs.startLine && Number.isFinite(Number(result.startLine))) {
    nextArgs.startLine = Number(result.startLine);
  }
  if (!nextArgs.endLine && Number.isFinite(Number(result.endLine))) {
    nextArgs.endLine = Number(result.endLine);
  }
  if (!nextArgs.from && typeof result.from === "string") {
    nextArgs.from = result.from;
  }
  if (!nextArgs.to && typeof result.to === "string") {
    nextArgs.to = result.to;
  }
  return nextArgs;
}

function normalizeToolResultMessageForBridge(message) {
  if (!message) {
    return null;
  }

  if (message.toolResultMeta && typeof message.toolResultMeta === "object") {
    const metaTool = String(message.toolResultMeta.tool || "").trim();
    const metaResult = message.toolResultMeta.result;
    return {
      tool: metaTool,
      args: inferToolArgsFromResultForBridge(
        metaTool,
        message.toolResultMeta.args && typeof message.toolResultMeta.args === "object" && !Array.isArray(message.toolResultMeta.args)
          ? message.toolResultMeta.args
          : {},
        metaResult
      ),
      result: metaResult,
      rawContent: String(message.content || ""),
    };
  }

  const content = String(message.content || "");
  const chineseMatch = content.match(/^工具调用结果[:：]\n([\s\S]*)$/i);
  if (chineseMatch) {
    const payloadText = chineseMatch[1] || "";
    const parsed = safeParseToolResultJsonForBridge(payloadText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const payloadTool = String(parsed.tool || "").trim();
      const payloadResult = Object.prototype.hasOwnProperty.call(parsed, "result") ? parsed.result : parsed;
      return {
        tool: payloadTool,
        args: inferToolArgsFromResultForBridge(payloadTool, {}, payloadResult),
        result: payloadResult,
        rawContent: content,
      };
    }
    return {
      tool: "",
      args: {},
      result: parsed === undefined ? payloadText.trim() : parsed,
      rawContent: content,
    };
  }

  const match = content.match(/^Tool result for ([^:\n]+):\n([\s\S]*)$/i);
  if (!match) {
    return null;
  }

  const payloadText = match[2] || "";
  const parsed = safeParseToolResultJsonForBridge(payloadText);
  const tool = String(match[1] || "").trim();
  const result = parsed === undefined ? payloadText.trim() : parsed;
  return {
    tool,
    args: inferToolArgsFromResultForBridge(tool, {}, result),
    result,
    rawContent: content,
  };
}

function isToolResultMessage(message) {
  if (message?.toolResultMeta && typeof message.toolResultMeta === "object") {
    return true;
  }
  const content = String(message?.content || "");
  return /^Tool result for /i.test(content) || /^工具 .* 的执行结果[:：]/i.test(content) || /^工具调用结果[:：]/i.test(content);
}

function buildPlainToolResultContextForBridge(toolResultEntries = [], rawMessages = []) {
  if (Array.isArray(toolResultEntries) && toolResultEntries.length > 0) {
    const payload = toolResultEntries.length === 1
      ? toolResultEntries[0]?.result
      : toolResultEntries.map((entry) => entry?.result);
    return `工具调用结果：\n${JSON.stringify(payload, null, 2)}`;
  }

  const rawPayload = Array.isArray(rawMessages)
    ? rawMessages
      .map((message) => String(message?.content || "").trim())
      .filter(Boolean)
      .join("\n\n")
    : "";
  return `工具调用结果：\n${rawPayload || "(空)"}`;
}

function truncateToolExcerptForBridge(text, maxChars = MAX_REMOTE_TOOL_EXCERPT_CHARS, maxLines = MAX_REMOTE_TOOL_EXCERPT_LINES) {
  const normalized = String(text || "").replace(/\r/g, "").trim();
  if (!normalized) {
    return "";
  }

  const lines = normalized.split("\n");
  const clippedLines = lines.slice(0, maxLines);
  let excerpt = clippedLines.join("\n").trimEnd();
  const lineTruncated = lines.length > clippedLines.length;

  if (excerpt.length > maxChars) {
    excerpt = `${excerpt.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
  } else if (lineTruncated || normalized.length > excerpt.length) {
    excerpt = `${excerpt}\n...`;
  }

  return excerpt.trim();
}

function summarizeStructuredToolItemForBridge(item) {
  if (item === null || item === undefined) {
    return "";
  }
  if (typeof item === "string") {
    return collapseSummaryLine(item, 180);
  }
  if (typeof item !== "object") {
    return collapseSummaryLine(String(item), 180);
  }

  const parts = [];
  const pushPart = (value, maxChars = 160) => {
    const summary = collapseSummaryLine(value, maxChars);
    if (summary && !parts.includes(summary)) {
      parts.push(summary);
    }
  };

  if (typeof item.path === "string") {
    pushPart(collapseDisplayText(item.path, 88), 96);
  }
  if (typeof item.name === "string" && item.name !== item.path) {
    pushPart(item.name, 72);
  }
  if (typeof item.symbol === "string" && item.symbol !== item.name) {
    pushPart(`符号 ${item.symbol}`, 72);
  }
  if (typeof item.kind === "string") {
    pushPart(`类型 ${item.kind}`, 48);
  }
  if (Number.isFinite(Number(item.line))) {
    const startLine = Number(item.line);
    const endLine = Number(item.endLine);
    pushPart(
      Number.isFinite(endLine) && endLine > startLine
        ? `行 ${startLine}-${endLine}`
        : `行 ${startLine}`,
      48
    );
  }
  if (Number.isFinite(Number(item.column))) {
    pushPart(`列 ${Number(item.column)}`, 32);
  }
  if (typeof item.preview === "string") {
    pushPart(item.preview, 120);
  }
  if (typeof item.latestSummary === "string") {
    pushPart(item.latestSummary, 120);
  }
  if (typeof item.error === "string") {
    pushPart(`错误 ${item.error}`, 140);
  }

  if (parts.length === 0) {
    for (const [key, value] of Object.entries(item)) {
      if (parts.length >= 4) {
        break;
      }
      if (value === null || value === undefined || typeof value === "object") {
        continue;
      }
      pushPart(`${key} ${String(value)}`, 120);
    }
  }

  return parts.join(" | ");
}

function formatToolObservationLabelForBridge(toolName, args = {}) {
  const title = formatToolTitle(toolName, args);
  switch (toolName) {
    case "run_command":
      return `Bash ${title}`;
    case "http_request":
      return `Web ${title}`;
    case "search_text":
      return `Search ${title}`;
    case "find_files":
      return `Find files ${title}`;
    case "find_symbol":
      return `Find symbol ${title}`;
    case "find_references":
      return `Find references ${title}`;
    case "list_files":
      return `List ${title}`;
    case "repository_map":
      return title;
    default:
      return `${formatToolCategoryLabel(getToolDisplayCategory(toolName))} ${title}`;
  }
}

function getBridgeNarrativePrefix(index, total) {
  if (total <= 1) {
    return "我先";
  }
  if (index === 0) {
    return "我先";
  }
  if (index === total - 1) {
    return "最后我";
  }
  return index === 1 ? "然后我" : "接着我";
}

function buildToolNarrativeLeadForBridge(entry, index, total) {
  const toolName = entry?.tool || "tool";
  const args = entry?.args || {};
  const result = entry?.result;
  const prefix = getBridgeNarrativePrefix(index, total);
  const resultCount = Array.isArray(result?.results) ? result.results.length : 0;

  if (result && typeof result === "object" && typeof result.error === "string") {
    return `${prefix}尝试在本地执行 ${formatToolObservationLabelForBridge(toolName, args)}，但这一步失败了：${collapseSummaryLine(result.error, 180)}。`;
  }

  switch (toolName) {
    case "search_text":
      return `${prefix}在本地搜索了 \`${result?.pattern || args.pattern || args.query || "unknown"}\`${result?.filePattern ? `，范围限定在 \`${result.filePattern}\`` : ""}，一共命中 ${resultCount} 处${Number.isFinite(Number(result?.filesSearched)) ? `，扫描了 ${result.filesSearched} 个文件` : ""}。`;
    case "find_files":
      return `${prefix}按文件名/模式 \`${result?.pattern || args.pattern || args.query || "unknown"}\` 查了一下，本地找到了 ${resultCount} 个结果。`;
    case "find_symbol":
      return `${prefix}查了符号 \`${result?.symbol || args.symbol || args.name || "unknown"}\`${result?.kind ? `（限定 ${result.kind}）` : ""}，找到 ${resultCount} 个候选位置。`;
    case "find_references":
      return `${prefix}查了 \`${result?.symbol || args.symbol || args.name || "unknown"}\` 的引用，找到 ${resultCount} 处。`;
    case "list_files":
      return `${prefix}看了 \`${result?.path || args.path || "."}\` 的目录结构${result?.recursive ? "（递归）" : ""}，拿到了 ${(result?.entries || []).length} 个条目。`;
    case "repository_map":
      return `${prefix}给 \`${result?.path || args.path || "."}\` 做了一个轻量项目地图，覆盖了 ${result?.fileCount || 0} 个文件。`;
    case "read_many_files":
      return `${prefix}一起读了 ${result?.returnedCount || 0} 个文件${result?.requestedCount && result.requestedCount !== result.returnedCount ? `（原本请求 ${result.requestedCount} 个）` : ""}。`;
    case "read_file":
      return `${prefix}读了文件 \`${result?.path || args.path || args.file || "unknown"}\`，大约 ${result?.totalLines || 0} 行。`;
    case "read_file_range":
      return `${prefix}读了 \`${result?.path || args.path || args.file || "unknown"}\` 的 ${result?.startLine || args.startLine || args.start || 1}-${result?.endLine || args.endLine || args.end || "?"} 行片段。`;
    case "outline_file":
      return `${prefix}看了 \`${result?.path || args.path || args.file || "unknown"}\` 的结构大纲，识别到 ${result?.symbolCount || 0} 个符号。`;
    case "read_symbol":
      return `${prefix}读了 \`${result?.path || args.path || args.file || "unknown"}\` 里符号 \`${result?.symbol || args.symbol || args.name || "unknown"}\` 的主体。`;
    case "read_symbol_context":
      return `${prefix}读了 \`${result?.path || args.path || args.file || "unknown"}\` 里符号 \`${result?.symbol || args.symbol || args.name || "unknown"}\` 的上下文。`;
    case "related_files":
      return `${prefix}梳理了 \`${result?.path || args.path || args.file || "unknown"}\` 的本地文件依赖关系，一共拿到 ${result?.importCount || 0} 条。`;
    case "session_diff":
      return `${prefix}回看了当前会话的本地改动记录，总共有 ${result?.summary?.changeCount || 0} 处改动，涉及 ${result?.summary?.changedFiles || 0} 个文件。`;
    case "refactor_summary":
      return `${prefix}总结了一下当前会话的本地改动，总共有 ${result?.changeCount || 0} 处改动，涉及 ${result?.changedFiles || 0} 个文件。`;
    case "run_command":
      return `${prefix}在本地终端执行了 \`${result?.command || args.command || args.cmd || "unknown"}\`${result?.cwd ? `（cwd: ${result.cwd}）` : ""}，退出码是 ${result?.code ?? 0}。`;
    case "http_request":
      return `${prefix}直接请求了 ${result?.method || args.method || "GET"} ${result?.url || args.url || args.uri || "unknown"}，返回状态是 ${result?.status || "unknown"}${result?.statusText ? ` ${result.statusText}` : ""}。`;
    case "write_file":
    case "replace_in_file":
    case "apply_patch":
    case "replace_range_in_file":
    case "replace_symbol_in_file":
    case "rename_symbol_in_file":
    case "rename_symbol_references":
    case "insert_relative_to_symbol":
    case "insert_in_file":
    case "make_dir":
    case "move_path":
    case "delete_path":
      return `${prefix}在本地改动了 ${result?.path || result?.from || args.path || args.file || args.from || "相关文件"}。`;
    case "pwd":
      return `${prefix}确认了当前本地工作区根目录。`;
    default:
      return `${prefix}在本地执行了 ${formatToolObservationLabelForBridge(toolName, args)}。`;
  }
}

function collectToolFactLinesForBridge(toolName, args = {}, result) {
  const facts = [];
  const pushFact = (value, maxChars = 220) => {
    const summary = collapseSummaryLine(value, maxChars);
    if (summary && !facts.includes(summary)) {
      facts.push(summary);
    }
  };
  const pushStructuredItems = (items, limit = 6) => {
    for (const item of Array.isArray(items) ? items.slice(0, limit) : []) {
      pushFact(summarizeStructuredToolItemForBridge(item), 220);
    }
  };

  if (result && typeof result === "object" && typeof result.error === "string") {
    pushFact(`错误：${result.error}`, 240);
    return facts;
  }

  switch (toolName) {
    case "pwd":
      pushFact(`工作区根目录：${result?.workspaceRoot || args.path || "."}`);
      if (Array.isArray(result?.readableRoots) && result.readableRoots.length > 0) {
        pushFact(`可读范围包含：${result.readableRoots.slice(0, 4).join(", ")}`, 240);
      }
      if (result?.writeScope) {
        pushFact(`可写范围：${result.writeScope}`, 220);
      }
      break;
    case "list_files":
      pushFact(`查看路径：${result?.path || args.path || "."}${result?.recursive ? "（递归）" : ""}`);
      pushStructuredItems((result?.entries || []).map((entry) => `${entry.type === "dir" ? "[dir]" : "[file]"} ${entry.path}`), 10);
      break;
    case "repository_map":
      pushFact(`项目地图范围：${result?.path || args.path || "."}`);
      pushStructuredItems(result?.files, 8);
      break;
    case "find_symbol":
      pushFact(`符号查询：${result?.symbol || args.symbol || args.name || "unknown"}`);
      if (result?.kind) {
        pushFact(`符号类型过滤：${result.kind}`);
      }
      pushStructuredItems(result?.results, 8);
      break;
    case "find_references":
      pushFact(`引用查询：${result?.symbol || args.symbol || args.name || "unknown"}`);
      pushStructuredItems(result?.results, 8);
      break;
    case "find_files":
      pushFact(`文件搜索模式：${result?.pattern || args.pattern || args.query || "unknown"}`);
      pushStructuredItems(result?.results, 10);
      break;
    case "search_text":
      pushFact(`文本搜索模式：${result?.pattern || args.pattern || args.query || "unknown"}`);
      if (result?.filePattern) {
        pushFact(`文件过滤：${result.filePattern}`);
      }
      if (Number.isFinite(Number(result?.filesSearched))) {
        pushFact(`已扫描文件数：${result.filesSearched}`);
      }
      pushStructuredItems(result?.results, 8);
      break;
    case "read_many_files":
      pushFact(`请求了 ${result?.requestedCount || 0} 个文件，实际返回 ${result?.returnedCount || 0} 个`);
      pushStructuredItems((result?.files || []).map((file) => (
        file?.error
          ? `${file.path} | 错误 ${file.error}`
          : `${file.path} | ${file.totalLines || 0} 行${file.truncated ? " | 已截断" : ""}`
      )), 8);
      break;
    case "read_file":
      pushFact(`读取文件：${result?.path || args.path || args.file || "unknown"}`);
      if (Number.isFinite(Number(result?.totalLines))) {
        pushFact(`总行数：${result.totalLines}`);
      }
      break;
    case "read_file_range":
      pushFact(`读取范围：${result?.path || args.path || args.file || "unknown"}:${result?.startLine || args.startLine || args.start || 1}-${result?.endLine || args.endLine || args.end || "?"}`);
      if (Number.isFinite(Number(result?.totalLines))) {
        pushFact(`总行数：${result.totalLines}`);
      }
      if (result?.hasMoreAbove) {
        pushFact("上方还有更多内容");
      }
      if (result?.hasMoreBelow) {
        pushFact("下方还有更多内容");
      }
      break;
    case "outline_file":
      pushFact(`结构大纲文件：${result?.path || args.path || args.file || "unknown"}`);
      if (result?.language) {
        pushFact(`语言：${result.language}`);
      }
      pushStructuredItems(result?.symbols, 8);
      break;
    case "read_symbol":
      pushFact(`读取符号：${result?.symbol || args.symbol || args.name || "unknown"}，文件 ${result?.path || args.path || args.file || "unknown"}`);
      if (result?.kind) {
        pushFact(`符号类型：${result.kind}`);
      }
      if (Number.isFinite(Number(result?.startLine)) && Number.isFinite(Number(result?.endLine))) {
        pushFact(`符号行号：${result.startLine}-${result.endLine}`);
      }
      break;
    case "read_symbol_context":
      pushFact(`读取符号上下文：${result?.symbol || args.symbol || args.name || "unknown"}，文件 ${result?.path || args.path || args.file || "unknown"}`);
      if (result?.kind) {
        pushFact(`符号类型：${result.kind}`);
      }
      if (Array.isArray(result?.previousSymbols) && result.previousSymbols.length > 0) {
        pushFact(`前面的相邻符号：${result.previousSymbols.map((item) => item.name || item.symbol || summarizeStructuredToolItemForBridge(item)).join(", ")}`, 240);
      }
      if (Array.isArray(result?.nextSymbols) && result.nextSymbols.length > 0) {
        pushFact(`后面的相邻符号：${result.nextSymbols.map((item) => item.name || item.symbol || summarizeStructuredToolItemForBridge(item)).join(", ")}`, 240);
      }
      break;
    case "related_files":
      pushFact(`依赖关系文件：${result?.path || args.path || args.file || "unknown"}`);
      if (result?.language) {
        pushFact(`语言：${result.language}`);
      }
      pushStructuredItems(result?.imports, 8);
      break;
    case "session_diff":
      pushFact(`本地 diff 范围：${result?.path || args.path || args.file || "."}`);
      if (Number.isFinite(Number(result?.summary?.changeCount))) {
        pushFact(`记录到 ${result.summary.changeCount} 处改动，涉及 ${result.summary.changedFiles || 0} 个文件`);
      }
      pushStructuredItems(result?.summary?.paths, 8);
      break;
    case "refactor_summary":
      pushFact(`改动总结范围：${result?.path || args.path || args.file || "."}`);
      if (Number.isFinite(Number(result?.changeCount))) {
        pushFact(`记录到 ${result.changeCount} 处改动，涉及 ${result.changedFiles || 0} 个文件`);
      }
      pushStructuredItems(result?.files, 8);
      break;
    case "run_command":
      pushFact(`命令：${result?.command || args.command || args.cmd || "unknown"}`, 240);
      if (result?.args?.length) {
        pushFact(`参数：${result.args.join(" ")}`, 240);
      }
      if (result?.cwd) {
        pushFact(`cwd：${result.cwd}`, 220);
      }
      pushFact(`退出码：${result?.code ?? 0}`);
      break;
    case "http_request":
      pushFact(`HTTP ${result?.method || args.method || "GET"} ${result?.url || args.url || args.uri || "unknown"}`, 240);
      pushFact(`状态：${result?.status || "unknown"}${result?.statusText ? ` ${result.statusText}` : ""}`, 120);
      if (result?.bodyTruncated) {
        pushFact("响应体已截断");
      }
      break;
    default: {
      const primaryPath = result?.path || result?.from || args.path || args.file || args.from || null;
      if (primaryPath) {
        pushFact(`路径：${primaryPath}`);
      }
      if (toolName === "move_path" && result?.to) {
        pushFact(`目标路径：${result.to}`);
      }
      if (toolName === "rename_symbol_in_file" || toolName === "rename_symbol_references") {
        pushFact(`重命名：${result?.oldName || args.oldName || args.symbol || "unknown"} -> ${result?.newName || args.newName || args.to || "unknown"}`);
      }
      if (toolName === "replace_symbol_in_file" && (result?.symbol || args.symbol || args.name)) {
        pushFact(`更新符号：${result?.symbol || args.symbol || args.name}`);
      }
      if (toolName === "insert_relative_to_symbol" && (result?.symbol || args.symbol || args.name)) {
        pushFact(`锚点符号：${result?.symbol || args.symbol || args.name}`);
      }
      if (Number.isFinite(Number(result?.startLine)) && Number.isFinite(Number(result?.endLine))) {
        pushFact(`影响行号：${result.startLine}-${result.endLine}`);
      }
      if (Number.isFinite(Number(result?.insertedAtLine)) && Number.isFinite(Number(result?.insertedLines))) {
        pushFact(`在 ${result.insertedAtLine} 行插入了 ${result.insertedLines} 行`);
      }
      if (Number.isFinite(Number(result?.replacements))) {
        pushFact(`替换次数：${result.replacements}`);
      }
      if (Number.isFinite(Number(result?.patchesApplied))) {
        pushFact(`已应用补丁数：${result.patchesApplied}`);
      }
      if (Number.isFinite(Number(result?.changedFiles))) {
        pushFact(`改动文件数：${result.changedFiles}`);
      }
      if (Number.isFinite(Number(result?.totalReplacements))) {
        pushFact(`总替换次数：${result.totalReplacements}`);
      }
      if (Array.isArray(result?.touchedRanges) && result.touchedRanges.length > 0) {
        pushFact(`触达范围：${result.touchedRanges.slice(0, 4).map((range) => `${range.startLine}-${range.endLine}`).join(", ")}`, 220);
      }
      if (result?.verification?.path && result?.verification?.startLine && result?.verification?.endLine) {
        pushFact(`验证摘录：${result.verification.path}:${result.verification.startLine}-${result.verification.endLine}`, 220);
      }
      if (result?.hooks?.post?.ok === false) {
        const failedChecks = (result?.hooks?.post?.checks || [])
          .filter((check) => check?.ok === false)
          .map((check) => check.name || check.label || check.command || "validation check")
          .slice(0, 4);
        pushFact(
          failedChecks.length > 0
            ? `编辑后校验失败：${failedChecks.join(", ")}`
            : "编辑后校验失败",
          240
        );
      }
      break;
    }
  }

  if (result && typeof result === "object") {
    if (typeof result.version === "string") {
      pushFact(`版本标记：${result.version}`, 120);
    }
    if (typeof result.expectedVersion === "string") {
      pushFact(`期望版本：${result.expectedVersion}`, 120);
    }
    if (result?.suggestedReadRange?.path && result?.suggestedReadRange?.startLine && result?.suggestedReadRange?.endLine) {
      pushFact(`建议复查范围：${result.suggestedReadRange.path}:${result.suggestedReadRange.startLine}-${result.suggestedReadRange.endLine}`, 220);
    }
    if (result?.truncated === true) {
      pushFact("工具输出已截断");
    }
  }

  return facts.slice(0, MAX_REMOTE_TOOL_FACT_LINES);
}

function buildToolExcerptForBridge(toolName, result) {
  if (result === null || result === undefined) {
    return "";
  }
  if (typeof result === "string") {
    return truncateToolExcerptForBridge(result);
  }
  if (typeof result !== "object") {
    return truncateToolExcerptForBridge(String(result));
  }
  if (typeof result.error === "string") {
    return truncateToolExcerptForBridge(result.error, 1200, 12);
  }

  let excerpt = "";
  switch (toolName) {
    case "search_text":
    case "find_symbol":
    case "find_references":
    case "find_files":
    case "list_files":
    case "repository_map":
    case "outline_file":
    case "related_files":
      excerpt = "";
      break;
    case "run_command": {
      const sections = [];
      if (String(result.stderr || "").trim()) {
        sections.push(`错误输出：\n${result.stderr}`);
      }
      if (String(result.stdout || "").trim()) {
        sections.push(`标准输出：\n${result.stdout}`);
      }
      excerpt = sections.join("\n\n");
      break;
    }
    case "http_request":
      excerpt = result?.body || (result?.json ? JSON.stringify(result.json, null, 2) : "");
      break;
    case "read_symbol_context":
      excerpt = [
        result?.importContext ? `导入与上下文：\n${result.importContext}` : "",
        result?.symbolContent ? `符号主体：\n${result.symbolContent}` : "",
      ].filter(Boolean).join("\n\n");
      break;
    case "read_many_files":
      excerpt = (result?.files || [])
        .slice(0, 3)
        .map((file) => (
          file?.error
            ? `文件：${file.path}\n错误：${file.error}`
            : `文件：${file.path}\n${file.content || ""}`
        ))
        .join("\n\n");
      break;
    case "read_file":
    case "read_file_range":
    case "read_symbol":
      excerpt = result?.content || "";
      break;
    case "session_diff":
      excerpt = result?.diff || "";
      break;
    case "refactor_summary":
      excerpt = result?.summary || "";
      break;
    case "write_file":
    case "replace_in_file":
    case "apply_patch":
    case "replace_range_in_file":
    case "replace_symbol_in_file":
    case "rename_symbol_in_file":
    case "rename_symbol_references":
    case "insert_relative_to_symbol":
    case "insert_in_file":
    case "delete_path":
    case "move_path":
    case "make_dir":
      excerpt = result?.verification?.excerpt || result?.diff || "";
      break;
    default:
      excerpt = result?.content || result?.summary || result?.diff || "";
      break;
  }

  if (!excerpt) {
    if ([
      "search_text",
      "find_symbol",
      "find_references",
      "find_files",
      "list_files",
      "repository_map",
      "outline_file",
      "related_files",
    ].includes(toolName)) {
      return "";
    }
    return truncateToolExcerptForBridge(JSON.stringify(result, null, 2), 1600, 18);
  }

  return truncateToolExcerptForBridge(excerpt);
}

function renderToolObservationBlockForBridge(entry, index, total, maxChars = MAX_REMOTE_TOOL_BLOCK_CHARS) {
  const toolName = entry?.tool || "tool";
  const args = entry?.args || {};
  const result = entry?.result;
  let factLimit = MAX_REMOTE_TOOL_FACT_LINES;
  let excerptLimit = Math.min(MAX_REMOTE_TOOL_EXCERPT_CHARS, Math.max(800, maxChars - 1200));

  while (true) {
    const factLines = collectToolFactLinesForBridge(toolName, args, result).slice(0, factLimit);
    const excerpt = truncateToolExcerptForBridge(
      buildToolExcerptForBridge(toolName, result),
      excerptLimit,
      MAX_REMOTE_TOOL_EXCERPT_LINES
    );
    const sections = [
      buildToolNarrativeLeadForBridge(entry, index, total),
    ];

    if (factLines.length > 0) {
      sections.push(`我目前确认到：\n${factLines.map((line) => `- ${line}`).join("\n")}`);
    }
    if (excerpt) {
      sections.push(`关键片段：\n${excerpt}`);
    }

    const block = sections.join("\n");
    if (block.length <= maxChars) {
      return block;
    }
    if (excerptLimit > 700) {
      excerptLimit -= 300;
      continue;
    }
    if (factLimit > 4) {
      factLimit -= 1;
      continue;
    }
    return truncateToolExcerptForBridge(block, maxChars, 32);
  }
}

function buildCondensedToolContextForBridge(latestTaskMessage, toolResultEntries) {
  const normalizedTask = sanitizeForSummary(latestTaskMessage?.content || "").trim();
  const blocks = [];
  const headerLines = [
    `我当前要继续处理的任务是：\n${normalizedTask || "(缺少任务描述)"}`,
    "我先在本地做了一些排查和操作。下面这些内容不是原始工具回显，而是我根据真实本地结果整理出来的关键信息。你可以直接把它们当成可靠上下文继续分析；如果还不够，我再去本地补查。",
  ];
  let remainingChars = Math.max(2000, MAX_REMOTE_TOOL_CONTEXT_CHARS - headerLines.join("\n\n").length);
  let omittedCount = 0;

  for (let index = 0; index < toolResultEntries.length; index += 1) {
    const entry = toolResultEntries[index];
    const blockBudget = Math.min(MAX_REMOTE_TOOL_BLOCK_CHARS, remainingChars);
    if (blockBudget < 280) {
      omittedCount += toolResultEntries.length - index;
      break;
    }
    const block = renderToolObservationBlockForBridge(entry, index, toolResultEntries.length, blockBudget);
    if (!block) {
      omittedCount += 1;
      continue;
    }
    blocks.push(block);
    remainingChars -= block.length + 2;
  }

  if (omittedCount > 0) {
    blocks.push(`还有 ${omittedCount} 条更原始的本地结果没有全部展开，主要是为了让上下文更聚焦。如果你还需要更多细节，我可以继续做定点补查。`);
  }

  return [...headerLines, ...blocks].join("\n\n");
}

function formatExplicitPromptQuestionForBridge(userContent) {
  const normalized = String(userContent || "").trim();
  if (!normalized) {
    return "我的当前问题：\n(未提供问题内容)";
  }
  return `我的当前问题：\n${normalized}`;
}

function formatUserMessageForBridge(userContent, workspaceRoot) {
  const normalized = String(userContent || "").trim() || "(空)";
  return `当前工作区：${workspaceRoot}\n\n${normalized}`;
}

function buildWorkspacePathGuardPrompt(workspaceRoot) {
  return [
    `当前工作区：${workspaceRoot}`,
    "只以这个工作区为准，不要复用之前对话里的旧项目路径、旧目录或旧绝对路径。",
    "当前项目里的工具参数优先使用相对路径，推荐使用正斜杠，例如 src/index.js。",
    "如果必须写 Windows 绝对路径，请使用正斜杠，或把反斜杠写成双反斜杠，避免 \\r \\t \\n 变成控制字符。",
  ].join("\n");
}

function formatUserMessageForBridgeV2(userContent, workspaceRoot) {
  const normalized = String(userContent || "").trim() || "(空)";
  return `${buildWorkspacePathGuardPrompt(workspaceRoot)}\n\n${normalized}`;
}

function buildBridgeMessages(
  messages,
  remoteSystemPrompt,
  pendingHandoffSummary = null,
  pinnedContextPrompt = null,
  explicitPromptQuestion = null,
  workspaceRoot = ""
) {
  const latestUserMessage = [...messages].reverse().find((message) => message.role === "user") || null;
  if (!latestUserMessage) {
    return remoteSystemPrompt ? [{ role: "system", content: remoteSystemPrompt }] : [];
  }

  const latestTaskMessage = [...messages].reverse().find(
    (message) => message.role === "user" && !isToolResultMessage(message)
  ) || latestUserMessage;
  const baseMessages = remoteSystemPrompt ? [{ role: "system", content: remoteSystemPrompt }] : [];
  const latestUserContentForBridge = explicitPromptQuestion || formatUserMessageForBridgeV2(latestUserMessage.content, workspaceRoot);
  if (pinnedContextPrompt) {
    baseMessages.push({ role: "user", content: pinnedContextPrompt });
  }

  if (isToolResultMessage(latestUserMessage) && latestTaskMessage !== latestUserMessage) {
    const trailingToolResults = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role !== "user") {
        if (trailingToolResults.length > 0) {
          break;
        }
        continue;
      }

      if (!isToolResultMessage(message)) {
        break;
      }

      trailingToolResults.unshift(message);
    }

    const normalizedToolResults = trailingToolResults
      .map((message) => normalizeToolResultMessageForBridge(message))
      .filter(Boolean);
    const toolResultMessages = remoteSystemPrompt
      ? [{ role: "system", content: remoteSystemPrompt }]
      : [];
    return [
      ...toolResultMessages,
      {
        role: "user",
        content: buildWorkspacePathGuardPrompt(workspaceRoot),
      },
      {
        role: "user",
        content: buildPlainToolResultContextForBridge(normalizedToolResults, trailingToolResults),
      },
    ];
  }

  if (pendingHandoffSummary) {
    return [
      ...baseMessages,
      { role: "user", content: `Previous task context summary:\n${pendingHandoffSummary}` },
      { role: "user", content: latestUserContentForBridge },
    ];
  }

  return [
    ...baseMessages,
    { role: "user", content: latestUserContentForBridge },
  ];
}

function coerceArguments(value) {
  if (!value) {
    return {};
  }

  if (typeof value === "object" && !Array.isArray(value)) {
    return value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return {};
    }

    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {}

    return { value: trimmed };
  }

  return {};
}

function normalizeToolCallTransportText(text) {
  let normalized = String(text || "");
  if (!normalized) {
    return "";
  }

  normalized = normalized
    .replace(/\\?<\s*tool\\?_call\s*\\?>/gi, "<tool_call>")
    .replace(/\\?<\s*\/\s*tool\\?_call\s*\\?>/gi, "</tool_call>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gi, (_, label, url) => {
      const trimmedLabel = String(label || "").trim();
      if (/^(?:https?:\/\/|[A-Za-z]:\\|\/)/i.test(trimmedLabel)) {
        return trimmedLabel;
      }
      return url;
    })
    .replace(/\[(https?:\/\/[^\]\s]+)\]/gi, "$1");

  return normalized;
}

const TOOL_CANONICAL_NAME_MAP = {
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
  read_many: "read_many_files",
  read_many_files: "read_many_files",
  readmanyfiles: "read_many_files",
  batch_read: "read_many_files",
  batch_read_files: "read_many_files",
  multi_read: "read_many_files",
  multi_file_read: "read_many_files",
  repo_map: "repository_map",
  repository_map: "repository_map",
  repositorymap: "repository_map",
  project_map: "repository_map",
  projectmap: "repository_map",
  workspace_map: "repository_map",
  findsymbol: "find_symbol",
  symbol_search: "find_symbol",
  search_symbol: "find_symbol",
  lookup_symbol: "find_symbol",
};

const KNOWN_TOOL_NAME_ALIASES = new Set([
  ...Object.keys(TOOL_BOUNDARY_HINTS),
  ...Object.keys(TOOL_CANONICAL_NAME_MAP),
]);

function normalizeToolNameCandidate(name) {
  return String(name || "")
    .trim()
    .replace(/\\+/g, "")
    .toLowerCase()
    .replace(/[\s\-/.]+/g, "_");
}

function isKnownToolNameCandidate(name) {
  return KNOWN_TOOL_NAME_ALIASES.has(normalizeToolNameCandidate(name));
}

function canonicalizeParsedToolName(name) {
  const normalized = normalizeToolNameCandidate(name);
  return TOOL_CANONICAL_NAME_MAP[normalized] || normalized || null;
}

function findMatchingBracket(text, startIndex, openChar, closeChar) {
  const source = String(text || "");
  if (startIndex < 0 || startIndex >= source.length || source[startIndex] !== openChar) {
    return -1;
  }

  let depth = 0;
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let escaped = false;

  for (let index = startIndex; index < source.length; index += 1) {
    const char = source[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (!inSingleQuote && char === "\"") {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (!inDoubleQuote && char === "'") {
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (inDoubleQuote || inSingleQuote) {
      continue;
    }

    if (char === openChar) {
      depth += 1;
      continue;
    }

    if (char === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

function splitLooseObjectEntries(text) {
  const source = String(text || "").trim();
  if (!source) {
    return [];
  }

  const entries = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (!inSingleQuote && char === "\"") {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (!inDoubleQuote && char === "'") {
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (inDoubleQuote || inSingleQuote) {
      continue;
    }

    if (char === "{") {
      braceDepth += 1;
      continue;
    }

    if (char === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (char === "[") {
      bracketDepth += 1;
      continue;
    }

    if (char === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    if (char === "," && braceDepth === 0 && bracketDepth === 0) {
      entries.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }

  const tail = source.slice(start).trim();
  if (tail) {
    entries.push(tail);
  }

  return entries.filter(Boolean);
}

function splitTopLevelDelimited(text, delimiter = ",") {
  const source = String(text || "").trim();
  if (!source) {
    return [];
  }

  const entries = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (!inSingleQuote && char === "\"") {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (!inDoubleQuote && char === "'") {
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (inDoubleQuote || inSingleQuote) {
      continue;
    }

    if (char === "{") {
      braceDepth += 1;
      continue;
    }

    if (char === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (char === "[") {
      bracketDepth += 1;
      continue;
    }

    if (char === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    if (char === "(") {
      parenDepth += 1;
      continue;
    }

    if (char === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }

    if (char === delimiter && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      entries.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }

  const tail = source.slice(start).trim();
  if (tail) {
    entries.push(tail);
  }

  return entries.filter(Boolean);
}

function getDefaultArgKeyForTool(toolName) {
  const normalized = normalizeToolNameCandidate(toolName);

  if (["run_command", "shell", "command", "run", "run_shell_command", "run_terminal_command"].includes(normalized)) {
    return "command";
  }

  if (["find_files", "findfiles"].includes(normalized)) {
    return "pattern";
  }

  if (["search_text", "searchtext"].includes(normalized)) {
    return "query";
  }

  if ([
    "find_symbol",
    "findsymbol",
    "find_references",
    "read_symbol",
    "read_symbol_context",
    "replace_symbol_in_file",
    "rename_symbol_in_file",
    "rename_symbol_references",
    "insert_relative_to_symbol",
  ].includes(normalized)) {
    return "symbol";
  }

  return "path";
}

function parseLooseScalarValue(rawValue) {
  let text = normalizeToolCallTransportText(String(rawValue || "").trim());
  if (!text) {
    return "";
  }

  if (text.startsWith("{") && text.endsWith("}")) {
    const nested = tryParseLooseJsonLikeObject(text);
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      return nested;
    }
  }

  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    if (!inner) {
      return [];
    }
    return splitLooseObjectEntries(inner).map((part) => parseLooseScalarValue(part));
  }

  if ((text.startsWith("\"") && text.endsWith("\"")) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1);
  } else {
    text = text.replace(/^["']/, "").replace(/["']$/, "");
  }

  text = text
    .replace(/\\\\/g, "\\")
    .replace(/\\"/g, "\"")
    .replace(/\\'/g, "'")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t");

  if (/^(true|false)$/i.test(text)) {
    return /^true$/i.test(text);
  }

  if (/^null$/i.test(text)) {
    return null;
  }

  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    return Number(text);
  }

  return text;
}

function tryParseLooseJsonLikeObject(text) {
  const source = normalizeToolCallTransportText(String(text || "").trim());
  if (!source.startsWith("{")) {
    return null;
  }

  const endIndex = findMatchingBracket(source, 0, "{", "}");
  const body = (endIndex === -1 ? source.slice(1) : source.slice(1, endIndex)).trim();
  if (!body) {
    return {};
  }

  const object = {};
  for (const entry of splitLooseObjectEntries(body)) {
    const separatorIndex = entry.indexOf(":");
    if (separatorIndex === -1) {
      continue;
    }

    const rawKey = entry.slice(0, separatorIndex).trim().replace(/^['"]|['"]$/g, "");
    if (!rawKey) {
      continue;
    }

    const rawValue = entry.slice(separatorIndex + 1).trim();
    object[rawKey] = parseLooseScalarValue(rawValue);
  }

  return Object.keys(object).length > 0 ? object : null;
}

function tryParseLooseObjectToolCall(text) {
  const source = normalizeToolCallTransportText(String(text || "").trim());
  if (!source) {
    return null;
  }

  const looseObject = tryParseLooseJsonLikeObject(source);
  if (looseObject) {
    const normalized = tryNormalizeParsedToolCall(looseObject);
    if (normalized) {
      return normalized;
    }

    const normalizedList = tryNormalizeParsedToolCallList(looseObject);
    if (normalizedList.length > 0) {
      return normalizedList[0];
    }
  }

  const toolMatch = source.match(/"(tool|name|functionName|function_name|command)"\s*:\s*"([^"]+)"/i);
  if (!toolMatch) {
    return null;
  }

  const toolName = toolMatch[2];
  const argsMatch = source.match(/"(args|arguments|parameters|input)"\s*:\s*\{/i);
  if (!argsMatch) {
    return normalizeToolCall({ tool: toolName, args: {} });
  }

  const braceStart = source.indexOf("{", argsMatch.index);
  if (braceStart === -1) {
    return normalizeToolCall({ tool: toolName, args: {} });
  }

  const braceEnd = findMatchingBracket(source, braceStart, "{", "}");
  const argsSource = braceEnd === -1
    ? source.slice(braceStart)
    : source.slice(braceStart, braceEnd + 1);
  const argsObject = tryParseLooseJsonLikeObject(argsSource) || {};

  return normalizeToolCall({
    tool: toolName,
    arguments: argsObject,
  });
}

function tryParseFunctionStyleToolCall(text) {
  const source = normalizeToolCallTransportText(String(text || "").trim());
  if (!source) {
    return null;
  }

  const nameMatch = source.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*\(/);
  if (!nameMatch) {
    return null;
  }

  const toolName = nameMatch[1];
  if (!isKnownToolNameCandidate(toolName)) {
    return null;
  }

  const openIndex = source.indexOf("(");
  const closeIndex = findMatchingBracket(source, openIndex, "(", ")");
  if (closeIndex === -1) {
    return null;
  }

  const inner = source.slice(openIndex + 1, closeIndex).trim();
  const args = {};
  const parts = splitTopLevelDelimited(inner);
  let positionalAssigned = false;

  for (const part of parts) {
    const keyValueMatch = part.match(/^([A-Za-z_][A-Za-z0-9_.-]*)\s*(?::|=)\s*([\s\S]+)$/);
    if (keyValueMatch) {
      const key = keyValueMatch[1].replace(/^(?:args|arguments|parameters|input)\./i, "");
      args[key] = parseLooseScalarValue(keyValueMatch[2]);
      continue;
    }

    if (!positionalAssigned) {
      args[getDefaultArgKeyForTool(toolName)] = parseLooseScalarValue(part);
      positionalAssigned = true;
    }
  }

  return normalizeToolCall({
    tool: toolName,
    arguments: args,
  });
}

function findFirstLooseObjectToolCall(text) {
  const source = normalizeToolCallTransportText(String(text || ""));
  if (!source) {
    return null;
  }

  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "{") {
      continue;
    }

    const endIndex = findMatchingBracket(source, index, "{", "}");
    if (endIndex === -1) {
      continue;
    }

    const snippet = source.slice(index, endIndex + 1);
    const toolCall = tryParseLooseObjectToolCall(snippet);
    if (!toolCall) {
      continue;
    }

    return {
      toolCall,
      index,
      endIndex: endIndex + 1,
      rawBlock: snippet,
    };
  }

  return null;
}

function findFirstFunctionStyleToolCall(text) {
  const source = normalizeToolCallTransportText(String(text || ""));
  if (!source) {
    return null;
  }

  const pattern = /\b([A-Za-z_][A-Za-z0-9_-]*)\s*\(/g;
  let match;

  while ((match = pattern.exec(source)) !== null) {
    const toolName = match[1];
    if (!isKnownToolNameCandidate(toolName)) {
      continue;
    }

    const openIndex = source.indexOf("(", match.index);
    const closeIndex = findMatchingBracket(source, openIndex, "(", ")");
    if (closeIndex === -1) {
      continue;
    }

    const snippet = source.slice(match.index, closeIndex + 1);
    const toolCall = tryParseFunctionStyleToolCall(snippet);
    if (!toolCall) {
      continue;
    }

    return {
      toolCall,
      index: match.index,
      endIndex: closeIndex + 1,
      rawBlock: snippet,
    };
  }

  return null;
}

function normalizeToolCall(input) {
  if (!input || typeof input !== "object") {
    return {
      tool: null,
      args: {},
      parseError: "tool_call content was not an object",
    };
  }

  const nestedCall =
    (Array.isArray(input.tool_calls) && input.tool_calls[0] && typeof input.tool_calls[0] === "object" && input.tool_calls[0])
    || (Array.isArray(input.toolCalls) && input.toolCalls[0] && typeof input.toolCalls[0] === "object" && input.toolCalls[0])
    || (input.tool_call && typeof input.tool_call === "object" && input.tool_call)
    || (input.function_call && typeof input.function_call === "object" && input.function_call)
    ||
    (input.function && typeof input.function === "object" && input.function)
    || (input.functionCall && typeof input.functionCall === "object" && input.functionCall)
    || (input.call && typeof input.call === "object" && input.call)
    || null;

  const source = nestedCall || input;
  const effectiveSource =
    (source.function && typeof source.function === "object" && source.function)
    || (source.function_call && typeof source.function_call === "object" && source.function_call)
    || source;
  let tool =
    effectiveSource.tool
    || effectiveSource.name
    || effectiveSource.functionName
    || effectiveSource.function_name
    || effectiveSource.command
    || input.tool
    || input.name
    || input.command
    || null;

  const rawArgs =
    effectiveSource.args
    ?? effectiveSource.arguments
    ?? effectiveSource.input
    ?? effectiveSource.parameters
    ?? input.args
    ?? input.arguments
    ?? input.input
    ?? input.parameters
    ?? null;

  let args;
  if (rawArgs !== null && rawArgs !== undefined) {
    args = coerceArguments(rawArgs);
  } else {
    args = {};
    for (const [key, value] of Object.entries(effectiveSource)) {
      if (["tool", "name", "functionName", "function_name", "command", "args", "arguments", "function", "functionCall", "function_call", "call", "tool_call", "tool_calls", "toolCalls", "tool_call_id", "id"].includes(key)) {
        continue;
      }
      args[key] = value;
    }
  }

  if (tool === "shell" || tool === "command") {
    tool = "run_command";
  }

  tool = canonicalizeParsedToolName(tool);

  if (tool === "run_command" && typeof effectiveSource.command === "string" && !args.command) {
    args.command = effectiveSource.command;
  }

  return { tool, args };
}

function tryNormalizeParsedToolCall(candidate) {
  if (!candidate || typeof candidate !== "object") {
    return null;
  }

  if (Array.isArray(candidate)) {
    for (const entry of candidate) {
      const normalizedEntry = tryNormalizeParsedToolCall(entry);
      if (normalizedEntry) {
        return normalizedEntry;
      }
    }
    return null;
  }

  const wrappedCandidates = [
    candidate,
    candidate.message,
    candidate.delta,
    candidate.response,
    candidate.data,
    candidate.payload,
    candidate.result,
    Array.isArray(candidate.choices) ? candidate.choices[0]?.message : null,
    Array.isArray(candidate.choices) ? candidate.choices[0]?.delta : null,
    Array.isArray(candidate.messages) ? candidate.messages[0] : null,
  ].filter((value) => value && typeof value === "object");

  for (const wrappedCandidate of wrappedCandidates) {
    const normalized = normalizeToolCall(wrappedCandidate);
    if (normalized.tool) {
      return normalized;
    }
  }

  return null;
}

function dedupeToolCalls(toolCalls) {
  const seen = new Set();
  const unique = [];

  for (const toolCall of Array.isArray(toolCalls) ? toolCalls : []) {
    if (!toolCall) {
      continue;
    }

    if (toolCall.parseError) {
      if (unique.length === 0) {
        unique.push(toolCall);
      }
      continue;
    }

    if (!toolCall.tool) {
      continue;
    }

    const key = `${toolCall.tool}\n${JSON.stringify(toolCall.args || {})}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push(toolCall);
  }

  return unique;
}

function hasMeaningfulToolArgValue(args = {}, keys = []) {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) {
      return true;
    }
    if (Array.isArray(value) && value.length > 0) {
      return true;
    }
    if (value && typeof value === "object" && Object.keys(value).length > 0) {
      return true;
    }
  }

  return false;
}

function getIncompleteExecutableToolCallReason(toolCall) {
  if (!toolCall || typeof toolCall !== "object" || toolCall.parseError || !toolCall.tool) {
    return null;
  }

  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
  switch (toolCall.tool) {
    case "write_file":
    case "replace_in_file":
    case "apply_patch":
    case "insert_in_file":
    case "replace_range_in_file":
      if (!hasMeaningfulToolArgValue(args, ["path", "file", "target"])) {
        return `${toolCall.tool} requires path`;
      }
      return null;
    default:
      return null;
  }
}

function sanitizeExecutableToolCalls(toolCalls) {
  const source = Array.isArray(toolCalls) ? toolCalls : [];
  const executable = [];
  const dropped = [];

  for (const toolCall of source) {
    const reason = getIncompleteExecutableToolCallReason(toolCall);
    if (reason) {
      dropped.push({ ...toolCall, validationError: reason });
      continue;
    }
    executable.push(toolCall);
  }

  if (executable.length === 0 || dropped.length === 0) {
    return {
      toolCalls: source,
      dropped: [],
    };
  }

  return {
    toolCalls: executable,
    dropped,
  };
}

function tryNormalizeParsedToolCallList(candidate) {
  if (!candidate) {
    return [];
  }

  if (Array.isArray(candidate)) {
    return dedupeToolCalls(
      candidate
        .map((entry) => tryNormalizeParsedToolCall(entry))
        .filter(Boolean)
    );
  }

  if (typeof candidate !== "object") {
    return [];
  }

  const arrayCandidates = [
    candidate.tool_calls,
    candidate.toolCalls,
    candidate.calls,
    candidate.actions,
  ].filter(Array.isArray);

  for (const arrayCandidate of arrayCandidates) {
    const normalizedList = dedupeToolCalls(
      arrayCandidate
        .map((entry) => tryNormalizeParsedToolCall(entry))
        .filter(Boolean)
    );
    if (normalizedList.length > 0) {
      return normalizedList;
    }
  }

  const single = tryNormalizeParsedToolCall(candidate);
  return single ? [single] : [];
}

function tryParseJsonLikeToolCalls(text) {
  const raw = normalizeToolCallTransportText(String(text || "").trim());
  if (!raw) {
    return [];
  }

  const candidates = [raw];
  const relaxed = raw
    .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3')
    .replace(/,\s*([}\]])/g, "$1");
  if (relaxed !== raw) {
    candidates.push(relaxed);
  }

  for (const candidateText of candidates) {
    try {
      const parsed = JSON.parse(candidateText);
      const normalized = tryNormalizeParsedToolCallList(parsed);
      if (normalized.length > 0) {
        return normalized;
      }
    } catch {}
  }

  const looseToolCall = tryParseLooseObjectToolCall(raw);
  if (looseToolCall) {
    return [looseToolCall];
  }

  return [];
}

function tryParseJsonLikeToolCall(text) {
  return tryParseJsonLikeToolCalls(text)[0] || null;
}

function tryParseJsonToolCallText(text) {
  const trimmed = normalizeToolCallTransportText(String(text || "").trim());
  if (!trimmed) {
    return null;
  }

  const direct = tryParseJsonLikeToolCall(trimmed);
  if (direct) {
    return direct;
  }

  const functionStyle = tryParseFunctionStyleToolCall(trimmed);
  if (functionStyle) {
    return functionStyle;
  }

  const fencedJsonMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fencedJsonMatch) {
    const fenced = tryParseJsonLikeToolCall(fencedJsonMatch[1].trim());
    if (fenced) {
      return fenced;
    }
  }

  const fencedToolCall = findFirstFencedJsonToolCall(trimmed);
  if (fencedToolCall) {
    return fencedToolCall.toolCall;
  }

  const looseObjectToolCall = findFirstLooseObjectToolCall(trimmed);
  if (looseObjectToolCall) {
    return looseObjectToolCall.toolCall;
  }

  const startIndex = trimmed.indexOf("{");
  const endIndex = trimmed.lastIndexOf("}");
  if (startIndex !== -1 && endIndex > startIndex) {
    const snippet = trimmed.slice(startIndex, endIndex + 1);
    const extracted = tryParseJsonLikeToolCall(snippet);
    if (extracted) {
      return extracted;
    }
  }

  return tryParseLooseObjectToolCall(trimmed);
}

function findFirstFencedJsonToolCall(text) {
  const source = normalizeToolCallTransportText(String(text || ""));
  if (!source) {
    return null;
  }

  const pattern = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  let match;

  while ((match = pattern.exec(source)) !== null) {
    const toolCall = tryParseJsonLikeToolCall(String(match[1] || "").trim());
    if (!toolCall) {
      continue;
    }

    return {
      toolCall,
      index: match.index,
      endIndex: match.index + match[0].length,
      rawBlock: match[0],
    };
  }

  return null;
}

function extractToolCalls(content) {
  const text = normalizeToolCallTransportText(String(content || "").trim());
  if (!text) {
    return [];
  }

  const collected = [];

  for (const match of text.matchAll(TOOL_CALL_GLOBAL_PATTERN)) {
    const raw = String(match[1] || "").trim();
    const toolCalls =
      tryParseJsonLikeToolCalls(raw)
      || [];
    if (toolCalls.length > 0) {
      collected.push(...toolCalls);
    }
  }

  const fencedPattern = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  let fencedMatch;
  while ((fencedMatch = fencedPattern.exec(text)) !== null) {
    const toolCalls = tryParseJsonLikeToolCalls(String(fencedMatch[1] || "").trim());
    if (toolCalls.length > 0) {
      collected.push(...toolCalls);
    }
  }

  const uniqueStructured = dedupeToolCalls(collected);
  if (uniqueStructured.length > 0) {
    return uniqueStructured;
  }

  let remainingText = text;
  while (remainingText) {
    const looseObjectMatch = findFirstLooseObjectToolCall(remainingText);
    if (!looseObjectMatch) {
      break;
    }
    collected.push(looseObjectMatch.toolCall);
    remainingText = remainingText.slice(looseObjectMatch.endIndex);
  }

  remainingText = text;
  while (remainingText) {
    const functionStyleMatch = findFirstFunctionStyleToolCall(remainingText);
    if (!functionStyleMatch) {
      break;
    }
    collected.push(functionStyleMatch.toolCall);
    remainingText = remainingText.slice(functionStyleMatch.endIndex);
  }

  const toolCallIndex = findToolCallStartIndex(text);
  if (toolCallIndex !== -1) {
    const rawTail = text.slice(toolCallIndex + TOOL_CALL_PREFIX.length).trim();
    const looseToolCall =
      tryParseJsonToolCallText(rawTail)
      || tryParseXmlStyleToolCall(rawTail)
      || tryParseKeyValueToolCall(rawTail)
      || tryParseLooseObjectToolCall(rawTail);
    if (looseToolCall) {
      collected.push(looseToolCall);
    }
  }

  const uniqueCollected = dedupeToolCalls(collected);
  if (uniqueCollected.length > 0) {
    return uniqueCollected;
  }

  const single = tryParseToolCall(text);
  return single ? [single] : [];
}

function tryParseXmlStyleToolCall(rawText) {
  const raw = normalizeToolCallTransportText(String(rawText || "").trim());
  if (!raw) {
    return null;
  }

  const matches = [...raw.matchAll(/<([a-zA-Z0-9_]+)>\s*([\s\S]*?)\s*<\/\1>/g)];
  if (matches.length === 0) {
    return null;
  }

  const tagMap = new Map();
  for (const match of matches) {
    const tagName = match[1];
    if (!tagMap.has(tagName)) {
      tagMap.set(tagName, []);
    }
    tagMap.get(tagName).push(match[2].trim());
  }

  const toolName =
    tagMap.get("tool")?.[0]
    || tagMap.get("name")?.[0]
    || tagMap.get("command")?.[0]
    || null;
  if (!toolName) {
    return null;
  }

  const argsBlock =
    tagMap.get("args")?.[0]
    || tagMap.get("arguments")?.[0]
    || tagMap.get("parameters")?.[0]
    || tagMap.get("input")?.[0]
    || "";

  const args = {};
  if (argsBlock) {
    let normalizedArgs = null;
    try {
      const parsedArgs = JSON.parse(argsBlock);
      if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
        normalizedArgs = parsedArgs;
      }
    } catch {}

    if (!normalizedArgs) {
      const nested = {};
      for (const tag of argsBlock.matchAll(/<([a-zA-Z0-9_]+)>\s*([\s\S]*?)\s*<\/\1>/g)) {
        nested[tag[1]] = tag[2].trim();
      }
      normalizedArgs = Object.keys(nested).length > 0 ? nested : { value: argsBlock };
    }
    Object.assign(args, normalizedArgs);
  }

  for (const [tagName, values] of tagMap.entries()) {
    if (["tool", "name", "command", "tool_call_id", "id", "args", "arguments", "parameters", "input"].includes(tagName)) {
      continue;
    }
    if (values.length === 1) {
      args[tagName] = values[0];
    } else if (values.length > 1) {
      args[tagName] = values;
    }
  }

  return normalizeToolCall({
    tool: toolName,
    arguments: args,
  });
}

function tryParseKeyValueToolCall(text) {
  const trimmed = normalizeToolCallTransportText(String(text || "").trim());
  if (!trimmed) {
    return null;
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return null;
  }

  const parsed = {};
  for (const line of lines) {
    const match = line.match(/^(?:[-*]\s*)?([a-zA-Z0-9_.-]+)\s*(?::|=)\s*(.+)$/);
    if (!match) {
      return null;
    }
    const rawKey = match[1];
    const value = match[2];
    const key = rawKey.replace(/^(?:args|arguments|parameters|input)\./i, "");
    parsed[key] = value;
  }

  return tryNormalizeParsedToolCall(parsed);
}

function tryParseToolCall(content) {
  const normalizedContent = normalizeToolCallTransportText(String(content || ""));
  const match = normalizedContent.match(TOOL_CALL_PATTERN);
  if (!match) {
    const trimmed = normalizedContent.trim();

    if (!trimmed) {
      return null;
    }

    return (
      tryParseJsonToolCallText(trimmed)
      || tryParseXmlStyleToolCall(trimmed)
      || tryParseKeyValueToolCall(trimmed)
      || null
    );
  }

  const raw = match[1].trim();

  const normalized =
    tryParseJsonToolCallText(raw)
    || tryParseXmlStyleToolCall(raw)
    || tryParseKeyValueToolCall(raw);
  if (normalized) {
    return normalized;
  }

  return {
    tool: null,
    args: {},
    parseError: `Invalid tool_call payload: ${raw.slice(0, 200)}`,
  };
}

function getTrailingPrefixHoldLength(text, prefix) {
  const source = String(text || "");
  const target = String(prefix || "");
  const maxLength = Math.min(Math.max(target.length - 1, 0), source.length);

  for (let length = maxLength; length > 0; length -= 1) {
    if (source.slice(-length).toLowerCase() === target.slice(0, length).toLowerCase()) {
      return length;
    }
  }

  return 0;
}

function findToolCallStartIndex(text) {
  return normalizeToolCallTransportText(String(text || "")).toLowerCase().indexOf(TOOL_CALL_PREFIX.toLowerCase());
}

function containsToolCall(content) {
  const text = normalizeToolCallTransportText(String(content || ""));
  if (!text) {
    return false;
  }

  return (
    TOOL_CALL_PATTERN.test(text)
    || findToolCallStartIndex(text) !== -1
    || Boolean(findFirstFencedJsonToolCall(text))
    || Boolean(findFirstLooseObjectToolCall(text))
    || Boolean(findFirstFunctionStyleToolCall(text))
  );
}

function stripToolCallBlocks(content) {
  const text = normalizeToolCallTransportText(String(content || ""));
  if (!text) {
    return "";
  }

  let stripped = text.replace(TOOL_CALL_GLOBAL_PATTERN, "");
  stripped = stripped.replace(/```(?:json)?\s*([\s\S]*?)\s*```/gi, (block, rawBlock) => (
    tryParseJsonLikeToolCalls(String(rawBlock || "").trim()).length > 0 ? "" : block
  ));

  const earliestLooseObject = findFirstLooseObjectToolCall(stripped);
  const earliestFunctionStyle = findFirstFunctionStyleToolCall(stripped);

  const toolCallIndex = findToolCallStartIndex(stripped);
  const candidateIndexes = [
    toolCallIndex,
    earliestLooseObject?.index ?? -1,
    earliestFunctionStyle?.index ?? -1,
  ].filter((index) => index >= 0);
  if (candidateIndexes.length > 0) {
    stripped = stripped.slice(0, Math.min(...candidateIndexes));
  }

  return stripped.replace(/\n{3,}/g, "\n\n").trim();
}

function chooseAssistantContent(completionContent, streamedContent) {
  const completionText = String(completionContent || "");
  const streamedText = String(streamedContent || "");

  if (containsToolCall(streamedText) && !containsToolCall(completionText)) {
    return streamedText;
  }

  if (containsToolCall(completionText)) {
    return completionText;
  }

  if (!completionText.trim()) {
    return streamedText;
  }

  if (!streamedText.trim()) {
    return completionText;
  }

  if (streamedText.length > completionText.length && streamedText.includes(completionText)) {
    return streamedText;
  }

  return completionText;
}

function classifyBufferedContent(buffered) {
  const trimmed = buffered.replace(/^\s+/, "");
  if (!trimmed) {
    return "unknown";
  }

  if (trimmed.startsWith(TOOL_CALL_PREFIX)) {
    return "tool";
  }

  if (TOOL_CALL_PREFIX.startsWith(trimmed)) {
    return "unknown";
  }

  if (/^<(?:command|name|tool|tool_call_id)\b/i.test(trimmed)) {
    return "tool";
  }

  if (/^```(?:json)?\s*/i.test(trimmed)) {
    if (/"(?:tool|name|command|tool_calls|toolCalls|function_call|functionCall)"/.test(trimmed)) {
      return "tool";
    }
    return "unknown";
  }

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    if (/"(?:tool|name|command|tool_calls|toolCalls|function_call|functionCall)"/.test(trimmed)) {
      return "tool";
    }
    return "unknown";
  }

  if (/^(?:tool|name|command)\s*:/i.test(trimmed)) {
    return "tool";
  }

  return "text";
}

function createIndentedWriter(output) {
  const state = { needsIndent: true };

  return {
    write(text) {
      for (const char of String(text)) {
        if (state.needsIndent && char !== "\n") {
          output.write("  ");
          state.needsIndent = false;
        }
        output.write(char);
        if (char === "\n") {
          state.needsIndent = true;
        }
      }
    },
  };
}

function isStreamingBoundaryCharacter(char) {
  return /[\s\u3000,.;:!?，。；：！？、)\]}]/u.test(String(char || ""));
}

function isStreamingPauseCharacter(char) {
  return /[\n\r.!?。！？]/u.test(String(char || ""));
}

function isStreamingSoftPauseCharacter(char) {
  return /[,;:，；：、]/u.test(String(char || ""));
}

function createSmoothIndentedWriter(output) {
  const writer = createIndentedWriter(output);
  const queue = [];
  let timer = null;
  let finalizing = false;
  let idleResolvers = [];
  let writtenChars = 0;

  function backlogSize() {
    return queue.reduce((total, item) => total + Math.max(0, item.chars.length - item.index), 0);
  }

  function resolveIdleIfNeeded() {
    if (queue.length !== 0 || timer !== null || idleResolvers.length === 0) {
      return;
    }

    const resolvers = idleResolvers;
    idleResolvers = [];
    for (const resolve of resolvers) {
      resolve();
    }
  }

  function schedule(delayMs = 0) {
    if (timer !== null) {
      return;
    }

    timer = setTimeout(tick, Math.max(0, delayMs));
  }

  function computeChunkSize(backlog) {
    let size = 1;
    if (backlog > 120) {
      size = 2;
    }
    if (backlog > 360) {
      size = 3;
    }
    if (backlog > 720) {
      size = 4;
    }

    if (finalizing) {
      if (backlog > 900) {
        size = Math.max(size, 6);
      } else if (backlog > 480) {
        size = Math.max(size, 5);
      } else if (backlog > 180) {
        size = Math.max(size, 4);
      } else {
        size = Math.max(size, 2);
      }
    }

    return size;
  }

  function computeChunkEnd(chars, start, backlog) {
    const targetSize = computeChunkSize(backlog);
    let end = Math.min(chars.length, start + targetSize);

    if (end >= chars.length) {
      return end;
    }

    const lookahead = finalizing ? 2 : 6;
    const maxEnd = Math.min(chars.length, end + lookahead);
    for (let index = end; index < maxEnd; index += 1) {
      if (isStreamingBoundaryCharacter(chars[index])) {
        end = index + 1;
        break;
      }
    }

    return end;
  }

  function computeDelay(lastChunk, backlog) {
    const lastChar = Array.from(String(lastChunk || "")).pop() || "";

    if (backlog > 900) {
      return finalizing ? 18 : 34;
    }
    if (backlog > 480) {
      return finalizing ? 20 : 38;
    }
    if (backlog > 180) {
      return finalizing ? 22 : 42;
    }
    if (isStreamingPauseCharacter(lastChar)) {
      return finalizing ? 34 : 98;
    }
    if (isStreamingSoftPauseCharacter(lastChar)) {
      return finalizing ? 28 : 74;
    }
    if (/\s/u.test(lastChar)) {
      return finalizing ? 24 : 52;
    }
    return finalizing ? 20 : 40;
  }

  function tick() {
    timer = null;

    if (queue.length === 0) {
      resolveIdleIfNeeded();
      return;
    }

    const item = queue[0];
    const currentBacklog = backlogSize();
    const nextEnd = computeChunkEnd(item.chars, item.index, currentBacklog);
    const chunk = item.chars.slice(item.index, nextEnd).join("");
    item.index = nextEnd;
    writer.write(chunk);
    writtenChars += Array.from(chunk).length;

    if (item.index >= item.chars.length) {
      queue.shift();
      item.resolve();
    }

    if (queue.length === 0) {
      resolveIdleIfNeeded();
      return;
    }

    schedule(computeDelay(chunk, backlogSize()));
  }

  return {
    push(text) {
      const value = String(text || "");
      if (!value) {
        return Promise.resolve();
      }

      return new Promise((resolve) => {
        queue.push({
          chars: Array.from(value),
          index: 0,
          resolve,
        });
        schedule(24);
      });
    },
    setFinalizing(value = true) {
      finalizing = Boolean(value);
      if (queue.length > 0 && timer === null) {
        schedule(14);
      }
    },
    async drain(options = {}) {
      if (options.final) {
        finalizing = true;
      }

      if (queue.length === 0 && timer === null) {
        return;
      }

      await new Promise((resolve) => {
        idleResolvers.push(resolve);
      });
    },
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      while (queue.length > 0) {
        const item = queue.shift();
        if (item?.resolve) {
          item.resolve();
        }
      }
      resolveIdleIfNeeded();
    },
    getWrittenCount() {
      return writtenChars;
    },
  };
}

function createRenderState() {
  return {
    lastCollapsedBlocks: [],
  };
}

function extractCodeFenceInfo(block) {
  const normalized = String(block || "").replace(/\r/g, "");
  const lines = normalized.split("\n");
  const openingLine = lines[0] || "```";
  const language = openingLine.startsWith("```") ? openingLine.slice(3).trim() || null : null;
  let codeLines = lines.slice(1);
  let closed = false;

  if (codeLines.length > 0 && codeLines[codeLines.length - 1].trim().startsWith("```")) {
    codeLines = codeLines.slice(0, -1);
    closed = true;
  }

  return {
    content: normalized,
    language,
    codeLines,
    lineCount: codeLines.length,
    closed,
  };
}

function findClosingCodeFenceIndex(buffer) {
  if (!String(buffer || "").startsWith("```")) {
    return -1;
  }

  const headerLineEnd = buffer.indexOf("\n");
  if (headerLineEnd === -1) {
    return -1;
  }

  const searchSegment = buffer.slice(headerLineEnd + 1);
  const matchOffset = searchSegment.search(/(?:^|\n)```/);
  if (matchOffset === -1) {
    return -1;
  }

  const closingOffset = searchSegment[matchOffset] === "\n" ? matchOffset + 1 : matchOffset;
  return headerLineEnd + 1 + closingOffset;
}

function renderCollapsedCodeBlock(writer, renderState, block) {
  const info = extractCodeFenceInfo(block);
  if (!info.closed || info.lineCount <= COLLAPSED_CODE_MIN_LINES) {
    writer.write(info.content);
    if (!info.content.endsWith("\n")) {
      writer.write("\n");
    }
    return false;
  }

  const blockId = renderState.lastCollapsedBlocks.length + 1;
  const previewLines = info.codeLines.slice(0, COLLAPSED_CODE_PREVIEW_LINES);
  const previewBlock = [
    `\`\`\`${info.language || ""}`,
    ...previewLines,
    ...(info.lineCount > previewLines.length ? ["..."] : []),
    "```",
  ].join("\n");

  renderState.lastCollapsedBlocks.push({
    id: blockId,
    language: info.language,
    lineCount: info.lineCount,
    content: info.content,
  });

  writer.write(previewBlock);
  if (!previewBlock.endsWith("\n")) {
    writer.write("\n");
  }
  writer.write(
    `${paint(
      stdout,
      `collapsed code #${blockId} · ${info.lineCount} lines${info.language ? ` · ${info.language}` : ""} · /expand ${blockId}`,
      "dim"
    )}\n`
  );
  return true;
}

function printExpandedBlocks(renderState, selection = "all") {
  const blocks = Array.isArray(renderState?.lastCollapsedBlocks) ? renderState.lastCollapsedBlocks : [];
  if (blocks.length === 0) {
    stdout.write(`${badge(stdout, "err", "red")} There is no collapsed code block from the last assistant reply.\n\n`);
    return;
  }

  let selectedBlocks;
  if (selection === "all") {
    selectedBlocks = blocks;
  } else if (selection === "last") {
    selectedBlocks = [blocks[blocks.length - 1]];
  } else {
    const targetId = Number(selection);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      stdout.write(`${badge(stdout, "err", "red")} Use /expand, /expand all, /expand last, or /expand <number>.\n\n`);
      return;
    }

    selectedBlocks = blocks.filter((block) => block.id === targetId);
    if (selectedBlocks.length === 0) {
      stdout.write(`${badge(stdout, "err", "red")} Code block #${targetId} is not available.\n\n`);
      return;
    }
  }

  printSectionHeader("expand");
  for (const block of selectedBlocks) {
    const label = `code block #${block.id} | ${block.lineCount} lines${block.language ? ` | ${block.language}` : ""}`;
    stdout.write(`${paint(stdout, label, "dim")}\n`);
    stdout.write(`${indentBlock(block.content)}\n\n`);
  }
}

function createAssistantStream(replySpinner, bridgeState, renderState) {
  const state = {
    content: "",
    mode: "unknown",
    headerPrinted: false,
    writer: createIndentedWriter(stdout),
    streamWriter: createSmoothIndentedWriter(stdout),
    pending: "",
    insideCodeBlock: false,
    codeBlockBuffer: "",
    toolCallStarted: false,
    renderQueue: Promise.resolve(),
  };

  renderState.lastCollapsedBlocks = [];

  function ensureAssistantHeader() {
    if (state.headerPrinted) {
      return;
    }

    replySpinner.clear();
    stdout.write(`${paint(stdout, "●", "bold", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
    state.headerPrinted = true;
  }

  function writePlainText(text) {
    if (!text) {
      return;
    }

    ensureAssistantHeader();
    state.renderQueue = state.renderQueue.then(() => state.streamWriter.push(text));
  }

  function writeCodeBlock(block) {
    ensureAssistantHeader();
    state.renderQueue = state.renderQueue.then(async () => {
      await state.streamWriter.drain();
      renderCollapsedCodeBlock(state.writer, renderState, block);
    });
  }

  async function waitForSmoothRender(final = false) {
    const renderWork = (async () => {
      await state.renderQueue;
      await state.streamWriter.drain(final ? { final: true } : {});
    })();
    const timeoutResult = await Promise.race([
      renderWork.then(() => "done"),
      sleep(final ? 9000 : 4200).then(() => "timeout"),
    ]);

    if (timeoutResult === "done") {
      return true;
    }

    if (state.streamWriter.getWrittenCount() > 0) {
      await renderWork;
      return true;
    }

    state.streamWriter.cancel();
    if (state.headerPrinted) {
      if (stdout.isTTY) {
        stdout.write("\x1b[1F\x1b[2K");
      }
      state.headerPrinted = false;
    }
    return false;
  }

  function drainPending(final = false) {
    while (true) {
      if (state.toolCallStarted) {
        return;
      }

      if (!state.insideCodeBlock) {
        const fenceIndex = state.pending.indexOf("```");
        const toolCallIndex = findToolCallStartIndex(state.pending);

        if (toolCallIndex !== -1 && (fenceIndex === -1 || toolCallIndex < fenceIndex)) {
          if (toolCallIndex > 0) {
            writePlainText(state.pending.slice(0, toolCallIndex));
          }
          state.pending = state.pending.slice(toolCallIndex);
          state.toolCallStarted = true;
          return;
        }

        if (fenceIndex === -1) {
          if (final) {
            writePlainText(state.pending);
            state.pending = "";
          } else {
            const holdLength = Math.max(2, getTrailingPrefixHoldLength(state.pending, TOOL_CALL_PREFIX));
            if (state.pending.length > holdLength) {
              writePlainText(state.pending.slice(0, -holdLength));
              state.pending = state.pending.slice(-holdLength);
            }
          }
          return;
        }

        if (fenceIndex > 0) {
          writePlainText(state.pending.slice(0, fenceIndex));
        }
        state.pending = state.pending.slice(fenceIndex);
        state.insideCodeBlock = true;
        state.codeBlockBuffer = "";
      }

      state.codeBlockBuffer += state.pending;
      state.pending = "";

      const closingFenceIndex = findClosingCodeFenceIndex(state.codeBlockBuffer);
      if (closingFenceIndex === -1) {
        if (final) {
          writeCodeBlock(state.codeBlockBuffer);
          state.codeBlockBuffer = "";
          state.insideCodeBlock = false;
          continue;
        }
        return;
      }

      const completeBlock = state.codeBlockBuffer.slice(0, closingFenceIndex + 3);
      const remainder = state.codeBlockBuffer.slice(closingFenceIndex + 3);
      if (tryParseJsonToolCallText(completeBlock)) {
        state.codeBlockBuffer = "";
        state.insideCodeBlock = false;
        state.toolCallStarted = true;
        state.pending = remainder;
        continue;
      }

      writeCodeBlock(completeBlock);
      state.codeBlockBuffer = "";
      state.insideCodeBlock = false;
      state.pending = remainder;
    }
  }

  return {
    onDelta(delta) {
      state.content += delta;

      if (state.mode !== "text") {
        const nextMode = classifyBufferedContent(state.content);
        if (nextMode === "unknown") {
          return;
        }

        state.mode = nextMode;
        if (state.mode === "text") {
          state.pending += state.content;
          drainPending(false);
        }
        return;
      }

      state.pending += delta;
      drainPending(false);
    },
    async flushTextIfNeeded(finalContent) {
      if (state.mode === "text") {
        state.streamWriter.setFinalizing(true);
        drainPending(true);
        const rendered = await waitForSmoothRender(true);
        if (!rendered) {
          return false;
        }
        if (!state.headerPrinted) {
          return false;
        }
        if (!state.content.endsWith("\n")) {
          stdout.write("\n");
        }
        stdout.write("\n");
        return true;
      }

      const finalMode = classifyBufferedContent(finalContent);
      if (finalMode === "text") {
        state.mode = "text";
        state.content = finalContent;
        state.pending += finalContent;
        state.streamWriter.setFinalizing(true);
        drainPending(true);
        const rendered = await waitForSmoothRender(true);
        if (!rendered) {
          return false;
        }
        if (!state.headerPrinted) {
          return false;
        }
        if (!String(finalContent).endsWith("\n")) {
          stdout.write("\n");
        }
        stdout.write("\n");
        return true;
      }

      state.mode = finalMode;
      state.content = finalContent;
      return false;
    },
    getContent() {
      return state.content;
    },
  };
}

function createSessionState(workspaceRoot, options = {}) {
  const toolRuntime = createToolRuntime({
    workspaceRoot,
    extraReadRoots: Array.isArray(options.extraReadRoots) ? options.extraReadRoots : [],
  });
  const baseMessages = [{ role: "system", content: buildLocalSystemPrompt(toolRuntime) }];
  const promptState = createPromptState(options.promptState || {});
  const remoteSystemPrompt = buildRemoteSystemPrompt(
    toolRuntime.workspaceRoot,
    getExtraReadableRoots(toolRuntime),
    toolRuntime.toolSpecs,
    promptState.persistentSections
  );
  const providerSelection = createProviderSelection(
    options.providerSelection?.providerId
      || resolveProviderIdFromModelId(options.providerSelection?.modelId || "")
      || DEFAULT_PROVIDER_ID
  );

  return {
    toolRuntime,
    baseMessages,
    messages: [...baseMessages],
    remoteSystemPrompt,
    sessionId: makeSessionId(),
    bridgeState: {
      providerSelection,
      lastKnownModelLabel: options.lastKnownModelLabel || null,
      manualRecovery: null,
    },
    handoffState: createEmptyHandoffState(),
    manualContext: createEmptyManualContext(),
    pinnedContext: createEmptyPinnedContext(),
    promptState,
    renderState: createRenderState(),
  };
}

function resetConversationState(state) {
  return {
    ...state,
    messages: [...state.baseMessages],
    sessionId: makeSessionId(),
    bridgeState: {
      providerSelection: state.bridgeState.providerSelection || getDefaultProviderSelection(),
      lastKnownModelLabel: state.bridgeState.lastKnownModelLabel,
      manualRecovery: null,
    },
    handoffState: createEmptyHandoffState(),
    manualContext: createEmptyManualContext(),
    pinnedContext: state.pinnedContext || createEmptyPinnedContext(),
    renderState: createRenderState(),
  };
}

function restartConversationWithHandoff(state, summary) {
  return {
    ...state,
    messages: [...state.baseMessages],
    sessionId: makeSessionId(),
    bridgeState: {
      providerSelection: state.bridgeState.providerSelection || getDefaultProviderSelection(),
      lastKnownModelLabel: state.bridgeState.lastKnownModelLabel,
      manualRecovery: null,
    },
    handoffState: {
      ...createEmptyHandoffState(),
      pendingSummary: summary,
      lastSummary: summary,
    },
    manualContext: createEmptyManualContext(),
    pinnedContext: state.pinnedContext || createEmptyPinnedContext(),
    renderState: createRenderState(),
  };
}

function createDraftHandoffState(previousState, summary) {
  return {
    ...createEmptyHandoffState(),
    lastSummary: previousState?.lastSummary || null,
    draftSummary: summary,
  };
}

function printHandoffPreview(summary) {
  printSectionHeader("restart");
  stdout.write(`${paint(stdout, "已生成一份新窗口接管摘要。只有在你确认后，下一次新会话首轮才会自动带上它。", "dim")}\n`);
  stdout.write(`${paint(stdout, "摘要预览：", "dim")}\n`);
  stdout.write(`${indentBlock(summary)}\n\n`);
  stdout.write(`${paint(stdout, "/restart confirm", "cyan")} 带着这份摘要重开并接管新聊天\n`);
  stdout.write(`${paint(stdout, "/restart plain", "cyan")} 不带摘要，直接重开\n\n`);
}

function resolveWorkspacePath(currentWorkspaceRoot, requestedPath) {
  const trimmed = String(requestedPath || "").trim();
  if (!trimmed) {
    return currentWorkspaceRoot;
  }

  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(currentWorkspaceRoot, trimmed);

  if (!fs.existsSync(resolved)) {
    throw new Error(`Workspace path does not exist: ${resolved}`);
  }

  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${resolved}`);
  }

  return resolved;
}

function normalizePinnedPath(workspaceRoot, targetPath) {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedWorkspace = path.resolve(workspaceRoot);
  if (resolvedTarget === resolvedWorkspace || resolvedTarget.startsWith(`${resolvedWorkspace}${path.sep}`)) {
    return path.relative(resolvedWorkspace, resolvedTarget).replace(/\\/g, "/") || ".";
  }
  return resolvedTarget;
}

function printPinnedContextSummary(pinnedContext) {
  const pinnedPaths = Array.isArray(pinnedContext?.paths) ? pinnedContext.paths : [];
  printSectionHeader("pin");
  stdout.write(`${paint(stdout, "  pinned paths:", "dim")} ${pinnedPaths.length > 0 ? pinnedPaths.join(", ") : "none"}\n`);
  stdout.write(`${paint(stdout, "  pinned diff:", "dim")} ${pinnedContext?.includeDiff ? "yes" : "no"}\n\n`);
}

function refreshSessionPrompts(sessionState) {
  const baseMessages = [{ role: "system", content: buildLocalSystemPrompt(sessionState.toolRuntime) }];
  const preservedMessages = Array.isArray(sessionState.messages)
    ? sessionState.messages.slice((sessionState.baseMessages || []).length)
    : [];
  return {
    ...sessionState,
    baseMessages,
    messages: [...baseMessages, ...preservedMessages],
    remoteSystemPrompt: buildRemoteSystemPrompt(
      sessionState.toolRuntime.workspaceRoot,
      getExtraReadableRoots(sessionState.toolRuntime),
      sessionState.toolRuntime.toolSpecs,
      sessionState.promptState?.persistentSections || DEFAULT_REMOTE_PROMPT_SECTIONS
    ),
  };
}

function printPromptConfigSummary(sessionState) {
  printSectionHeader("prompt");
  stdout.write(`${paint(stdout, `  常驻配置 ${formatPromptSectionList(persistentSections)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `  下一轮覆盖 ${nextTurnSections ? formatPromptSectionList(nextTurnSections) : "无"}`, "dim")}\n`);
  stdout.write(`\n`);
  stdout.write(`${paint(stdout, "  预设", "bold")}\n`);
  for (const [presetName, presetSections] of Object.entries(REMOTE_PROMPT_PRESETS)) {
    if (presetName === "full") {
      continue;
    }
    stdout.write(`${paint(stdout, `    ${presetName}`, "cyan")} ${paint(stdout, REMOTE_PROMPT_PRESET_DESCRIPTIONS[presetName] || formatPromptSectionList(dedupeRemotePromptSections(presetSections)), "dim")}\n`);
  }
  stdout.write(`\n`);
  stdout.write(`${paint(stdout, "  类型", "bold")}\n`);
  for (const sectionName of REMOTE_PROMPT_SECTION_ORDER) {
    stdout.write(`${paint(stdout, `    ${sectionName}`, "cyan")} ${paint(stdout, REMOTE_PROMPT_SECTION_DESCRIPTIONS[sectionName], "dim")}\n`);
  }
  stdout.write(`\n`);
  stdout.write(`${paint(stdout, "  命令", "bold")}\n`);
  stdout.write(`${paint(stdout, "    /prompt set default", "cyan")} ${paint(stdout, "后续每一轮都使用当前完整提示词", "dim")}\n`);
  stdout.write(`${paint(stdout, "    /prompt set core web format tools", "cyan")} ${paint(stdout, "设置自定义常驻提示词组合", "dim")}\n`);
  stdout.write(`${paint(stdout, "    /prompt once inspect", "cyan")} ${paint(stdout, "只给下一轮临时使用 inspect 预设", "dim")}\n`);
  stdout.write(`${paint(stdout, "    /prompt clear", "cyan")} ${paint(stdout, "清掉下一轮临时覆盖", "dim")}\n`);
  stdout.write(`${paint(stdout, "    /prompt reset", "cyan")} ${paint(stdout, "恢复默认常驻配置，并清掉下一轮覆盖", "dim")}\n\n`);
}

function printPromptUsage() {
  printSectionLines("prompt", [
    "用法：/prompt 你的问题",
    "只有这种写法才会在这一轮请求里额外带上完整远端提示词。",
    "普通消息不会自动携带那段完整远端提示词。",
  ], { detailStart: 1 });
}

function looksLikeLegacyPromptConfig(rawPromptInput) {
  const trimmed = String(rawPromptInput || "").trim();
  if (!trimmed) {
    return false;
  }
  if (["help", "list", "clear", "reset"].includes(trimmed)) {
    return true;
  }
  const match = trimmed.match(/^(set|use|once)\s+(.+)$/i);
  if (!match) {
    return false;
  }
  const tokens = match[2]
    .split(/[,\s]+/)
    .map((token) => normalizeRemotePromptToken(token))
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((token) => REMOTE_PROMPT_PRESETS[token] || REMOTE_PROMPT_SECTION_ORDER.includes(token));
}

function printLegacyPromptMigrationHint() {
  printSectionLines("prompt", [
    "现在 /prompt 已经改成发送前缀，不再支持 set、once、clear、reset 这类配置命令。",
    "请直接使用 /prompt 你的问题。",
    "普通消息不会自动带完整远端提示词。",
  ], { detailStart: 1 });
}

function printBannerCompact(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const projectLabel = workspaceName(toolRuntime.workspaceRoot);
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionLabel = shortenSessionId(sessionState.sessionId);

  stdout.write(`${divider(stdout)}\n`);
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")} ${paint(stdout, "Claude-style terminal", "dim")}\n`);
  stdout.write(`${paint(stdout, projectLabel, "bold")} ${paint(stdout, `· ${providerSelection.label} · ${providerSelection.modelId} · ${sessionLabel}`, "dim")}\n`);
  if (sessionState.bridgeState.lastKnownModelLabel) {
    stdout.write(`${paint(stdout, `Live snapshot: ${sessionState.bridgeState.lastKnownModelLabel}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `Workspace  ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, "Surface    streaming replies · tool cards · terminal calls · handoff", "dim")}\n`);
  stdout.write(`${paint(stdout, "Commands   /help · /status · /workspace · /restart · /down-code", "dim")}\n`);
  stdout.write(`${paint(stdout, "Advanced   /help advanced for diff, pin, checkpoint, undo, uploaded, and expand", "dim")}\n`);
  stdout.write(`${divider(stdout)}\n`);
  return;

  stdout.write(`${divider(stdout)}\n`);
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")} ${paint(stdout, projectLabel, "dim")}\n`);
  stdout.write(`${paint(stdout, formatConfiguredModelLabel(providerSelection), "dim")}\n`);
  if (sessionState.bridgeState.lastKnownModelLabel) {
    stdout.write(`${paint(stdout, `Live snapshot: ${sessionState.bridgeState.lastKnownModelLabel}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `Provider boundary: ${providerSelection.label} only`, "dim")}\n`);
  stdout.write(`${paint(stdout, toolRuntime.workspaceRoot, "gray")}\n`);
  stdout.write(`${paint(stdout, "Use /down-code to close the current up-code session and bridge.", "dim")}\n`);
  stdout.write(`${paint(stdout, "/help /status /workspace [path] /reset /restart /down-code /exit", "dim")}\n`);
  stdout.write(`${paint(stdout, "Use /help advanced for diff, pin, checkpoint, undo, uploaded, and expand.", "dim")}\n`);
  stdout.write(`${divider(stdout)}\n`);
}

function printBanner(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const projectLabel = workspaceName(toolRuntime.workspaceRoot);
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();

  stdout.write(`${divider(stdout)}\n`);
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")} ${paint(stdout, projectLabel, "dim")}\n`);
  stdout.write(`${paint(stdout, formatConfiguredModelLabel(providerSelection), "dim")}\n`);
  if (sessionState.bridgeState.lastKnownModelLabel) {
    stdout.write(`${paint(stdout, `Live snapshot: ${sessionState.bridgeState.lastKnownModelLabel}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `Provider boundary: ${providerSelection.label} only`, "dim")}\n`);
  stdout.write(`${paint(stdout, toolRuntime.workspaceRoot, "gray")}\n`);
  stdout.write(`${paint(stdout, "Use /down-code to close the current up-code session and bridge.", "dim")}\n`);
  stdout.write(`${paint(stdout, "/help /status /diff [/path] /expand [n|all] /cwd /workspace [path] /uploaded <说明> /pin [/diff|path] /unpin [path|diff|all] /checkpoint [name] /checkpoints /undo [last|session-start|id] /reset /restart /exit", "dim")}\n`);
  stdout.write(`${divider(stdout)}\n`);
}

function printAssistantResponse(content, bridgeState, renderState = createRenderState()) {
  const trimmed = String(content || "").trim() || "(No response content)";
  renderState.lastCollapsedBlocks = [];
  stdout.write(`${paint(stdout, "●", "bold", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
  const streamWriter = createIndentedWriter(stdout);
  let nextRemaining = trimmed;

  while (nextRemaining.length > 0) {
    const fenceIndex = nextRemaining.indexOf("```");
    if (fenceIndex === -1) {
      streamWriter.write(nextRemaining);
      break;
    }

    if (fenceIndex > 0) {
      streamWriter.write(nextRemaining.slice(0, fenceIndex));
    }

    const codeRegion = nextRemaining.slice(fenceIndex);
    const closingFenceIndex = findClosingCodeFenceIndex(codeRegion);
    if (closingFenceIndex === -1) {
      streamWriter.write(codeRegion);
      break;
    }

    renderCollapsedCodeBlock(streamWriter, renderState, codeRegion.slice(0, closingFenceIndex + 3));
    nextRemaining = codeRegion.slice(closingFenceIndex + 3);
  }

  stdout.write("\n\n");
  return;
  stdout.write(`${badge(stdout, "assistant", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
  const writer = createIndentedWriter(stdout);
  let remaining = trimmed;

  while (remaining.length > 0) {
    const fenceIndex = remaining.indexOf("```");
    if (fenceIndex === -1) {
      writer.write(remaining);
      break;
    }

    if (fenceIndex > 0) {
      writer.write(remaining.slice(0, fenceIndex));
    }

    const codeRegion = remaining.slice(fenceIndex);
    const closingFenceIndex = findClosingCodeFenceIndex(codeRegion);
    if (closingFenceIndex === -1) {
      writer.write(codeRegion);
      break;
    }

    renderCollapsedCodeBlock(writer, renderState, codeRegion.slice(0, closingFenceIndex + 3));
    remaining = codeRegion.slice(closingFenceIndex + 3);
  }

  stdout.write("\n\n");
  return;
  stdout.write(`${paint(stdout, "●", "bold", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
  stdout.write(`${indentBlock(trimmed)}\n\n`);
}

function describeTemplate(template) {
  if (!template?.url) {
    return "未捕获";
  }

  const conversationId = extractConversationId(template.url);
  const pieces = [template.type || "unknown"];
  if (conversationId) {
    pieces.push(conversationId);
  }
  if (template.source) {
    pieces.push(template.source);
  }
  return pieces.join(" | ");
}

function findCurrentSessionStatus(bridgeStatus, sessionId) {
  return bridgeStatus?.runtime?.sessions?.find((item) => item.id === sessionId) || null;
}

function findCurrentPageContext(bridgeStatus, sessionStatus) {
  if (!sessionStatus?.clientId) {
    return null;
  }
  return bridgeStatus?.runtime?.clientPageContexts?.find((item) => item.clientId === sessionStatus.clientId) || null;
}

function shouldEnterManualRecovery(error) {
  const message = String(error?.message || "");
  return (
    error?.status === 429
    || /recaptcha validation failed/i.test(message)
    || /Bad next turn request in Battles in Direct mode/i.test(message)
    || error?.status === 409
  );
}

function buildManualRecoveryHint(error, providerSelection = getDefaultProviderSelection()) {
  const message = String(error?.message || "");

  if (/recaptcha validation failed/i.test(message)) {
    return "网页侧 reCAPTCHA 已失效。先去 Arena 页面手动完成验证，必要时开一个新聊天并手动发 2 条，再在终端执行 /reset。";
  }

  if (/Bad next turn request in Battles in Direct mode/i.test(message)) {
    return "当前聊天已经偏到 Battle/Compare 轨道了。请回网页处理选择，或直接新开聊天，手动发 2 条后再在终端执行 /reset。";
  }

  if (error?.status === 429) {
    return "Arena 刚刚触发了限流。先停几秒，不要继续连发；必要时刷新网页或新开聊天，再在终端执行 /reset。";
  }

  if (error?.status === 409) {
    return "当前网页状态不允许继续自动续聊。先按终端报错提示在网页处理完成，再执行 /reset。";
  }

  return "请先在网页恢复正常聊天状态，然后在终端执行 /reset 后再继续。";
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId)
    || bridgeState.lastKnownModelLabel
    || "(unknown)";
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, "    id:", "dim")} ${sessionId}\n`);
  stdout.write(`${paint(stdout, "    workspace:", "dim")} ${toolRuntime.workspaceRoot}\n`);
  stdout.write(`${paint(stdout, "    provider:", "dim")} ${providerSelection.label}\n`);
  stdout.write(`${paint(stdout, "    configured model:", "dim")} ${providerSelection.modelId}\n`);
  stdout.write(`${paint(stdout, "    live snapshot:", "dim")} ${activeModel}\n`);
  stdout.write(`${paint(stdout, "    browser connection:", "dim")} ${providerClientCount > 0 ? "connected" : "not connected"}\n`);
  stdout.write("\n");

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, "    api:", "dim")} ${DEFAULT_BASE_URL}\n`);
  stdout.write(`${paint(stdout, "    session binding:", "dim")} ${sessionStatus?.conversationId || "none"}\n`);
  stdout.write(`${paint(stdout, "    bound client:", "dim")} ${sessionStatus?.clientId || "none"}\n`);
  stdout.write(`${paint(stdout, "    current page:", "dim")} ${pageContext?.pageUrl || "unknown"}\n`);
  stdout.write(`${paint(stdout, "    page state:", "dim")} ${pageContext ? (pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`) : "unknown"}\n`);
  stdout.write(`${paint(stdout, "    continuation template:", "dim")} ${templateLabel}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, "    cooldown:", "dim")} ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})\n`);
  }
  stdout.write(`${paint(stdout, "    connected clients:", "dim")} ${providerClientCount}/${clientCount}\n`);
  stdout.write("\n");

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, "    handoff draft:", "dim")} ${handoffState?.draftSummary ? "ready" : "none"}\n`);
  stdout.write(`${paint(stdout, "    handoff pending:", "dim")} ${handoffState?.pendingSummary ? "yes" : "no"}\n`);
  stdout.write(`${paint(stdout, "    uploaded note:", "dim")} ${manualContext?.uploadedNote || "none"}\n`);
  stdout.write(`${paint(stdout, "    pinned paths:", "dim")} ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}\n`);
  stdout.write(`${paint(stdout, "    pinned diff:", "dim")} ${pinnedContext?.includeDiff ? "yes" : "no"}\n`);
  stdout.write(`${paint(stdout, "    read scope:", "dim")} all local folders (write still limited to workspace)\n`);
  stdout.write("\n");

  stdout.write(`${paint(stdout, "  Local state", "bold")}\n`);
  stdout.write(`${paint(stdout, "    checkpoints:", "dim")} ${checkpointSummary.count}\n`);
  if (checkpointSummary.latestId) {
    stdout.write(`${paint(stdout, "    latest checkpoint:", "dim")} ${checkpointSummary.latestLabel || checkpointSummary.latestId}\n`);
  }
  stdout.write(`${paint(stdout, "    local changes:", "dim")} ${localChanges.changedFiles} files / ${localChanges.changeCount} ops\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, "    changed paths:", "dim")} ${localChanges.paths.join(", ")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, "    manual recovery:", "dim")} ${bridgeState.manualRecovery.code || "required"}\n`);
    stdout.write(`${paint(stdout, "    recovery hint:", "dim")} ${bridgeState.manualRecovery.hint}\n`);
  }
  stdout.write("\n");
  return;

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  session:", "dim")} ${sessionId}\n`);
  stdout.write(`${paint(stdout, "  workspace:", "dim")} ${toolRuntime.workspaceRoot}\n`);
  stdout.write(`${paint(stdout, "  bridge:", "dim")} ${DEFAULT_BASE_URL}\n`);
  stdout.write(`${paint(stdout, "  provider:", "dim")} ${providerSelection.label}\n`);
  stdout.write(`${paint(stdout, "  configured model:", "dim")} ${providerSelection.modelId}\n`);
  stdout.write(`${paint(stdout, "  browser connection:", "dim")} ${providerClientCount > 0 ? "connected" : "not connected"}\n`);
  stdout.write(`${paint(stdout, "  live snapshot:", "dim")} ${activeModel}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, "  bridge cooldown:", "dim")} ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})\n`);
  }
  stdout.write(`${paint(stdout, "  session binding:", "dim")} ${sessionStatus?.conversationId || "未绑定"}\n`);
  stdout.write(`${paint(stdout, "  bound client:", "dim")} ${sessionStatus?.clientId || "未绑定"}\n`);
  stdout.write(`${paint(stdout, "  current page:", "dim")} ${pageContext?.pageUrl || "未知"}\n`);
  stdout.write(`${paint(stdout, "  page direct state:", "dim")} ${pageContext ? (pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`) : "未知"}\n`);
  stdout.write(`${paint(stdout, "  continuation template:", "dim")} ${templateLabel}\n`);
  stdout.write(`${paint(stdout, "  handoff draft:", "dim")} ${handoffState?.draftSummary ? "ready" : "none"}\n`);
  stdout.write(`${paint(stdout, "  handoff pending:", "dim")} ${handoffState?.pendingSummary ? "yes" : "no"}\n`);
  stdout.write(`${paint(stdout, "  uploaded note:", "dim")} ${manualContext?.uploadedNote || "none"}\n`);
  stdout.write(`${paint(stdout, "  read scope:", "dim")} all local folders (write still limited to workspace)\n`);
  stdout.write(`${paint(stdout, "  pinned paths:", "dim")} ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}\n`);
  stdout.write(`${paint(stdout, "  pinned diff:", "dim")} ${pinnedContext?.includeDiff ? "yes" : "no"}\n`);
  stdout.write(`${paint(stdout, "  checkpoints:", "dim")} ${checkpointSummary.count}\n`);
  if (checkpointSummary.latestId) {
    stdout.write(`${paint(stdout, "  latest checkpoint:", "dim")} ${checkpointSummary.latestLabel || checkpointSummary.latestId}\n`);
  }
  stdout.write(`${paint(stdout, "  local changes:", "dim")} ${localChanges.changedFiles} files / ${localChanges.changeCount} ops\n`);
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, "  manual recovery:", "dim")} ${bridgeState.manualRecovery.code || "required"}\n`);
    stdout.write(`${paint(stdout, "  recovery hint:", "dim")} ${bridgeState.manualRecovery.hint}\n`);
  }
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, "  changed paths:", "dim")} ${localChanges.paths.join(", ")}\n`);
  }
  stdout.write("\n");
}

function printHelp() {
  printSectionHeader("help");
  stdout.write(`${paint(stdout, "  直接用中文描述任务即可。", "dim")}\n`);
  stdout.write(`${paint(stdout, "  /status", "cyan")} 查看 bridge、聊天绑定和本地变更状态\n`);
  stdout.write(`${paint(stdout, "  /diff [path]", "cyan")} 查看当前终端会话记录到的本地 diff\n`);
  stdout.write(`${paint(stdout, "  /cwd", "cyan")} 查看当前 workspace\n`);
  stdout.write(`${paint(stdout, "  /workspace", "cyan")} 查看当前工作区\n`);
  stdout.write(`${paint(stdout, "  /workspace <path>", "cyan")} 切换到另一个项目目录，并重开终端会话\n`);
  stdout.write(`${paint(stdout, "  /reset", "cyan")} 重置当前终端会话绑定\n`);
  stdout.write(`${paint(stdout, "  /restart", "cyan")} 重开终端会话，准备接管网页里的新聊天\n`);
  stdout.write(`${paint(stdout, "  /exit", "cyan")} 退出\n\n`);
}

function printHelpModern() {
  printSectionHeader("help");
  stdout.write(`${paint(stdout, "  直接用中文描述任务即可。", "dim")}\n`);
  stdout.write(`${paint(stdout, "  /status", "cyan")} 查看 bridge、聊天绑定、本地变更和摘要状态\n`);
  stdout.write(`${paint(stdout, "  /diff [path]", "cyan")} 查看当前终端会话记录到的本地 diff\n`);
  stdout.write(`${paint(stdout, "  /cwd", "cyan")} 查看当前 workspace\n`);
  stdout.write(`${paint(stdout, "  /workspace", "cyan")} 查看当前工作区\n`);
  stdout.write(`${paint(stdout, "  /workspace <path>", "cyan")} 切换到另一个项目目录，并重开终端会话\n`);
  stdout.write(`${paint(stdout, "  /uploaded <说明>", "cyan")} 记录“我刚在网页手动上传了什么”，后续会自动提醒模型\n`);
  stdout.write(`${paint(stdout, "  /uploaded clear", "cyan")} 清掉当前附件说明\n`);
  stdout.write(`${paint(stdout, "  /pin", "cyan")} 查看当前固定上下文\n`);
  stdout.write(`${paint(stdout, "  /pin <path>", "cyan")} 固定一个文件或目录，让模型优先围绕它工作\n`);
  stdout.write(`${paint(stdout, "  /pin diff", "cyan")} 固定当前本地 diff 摘要\n`);
  stdout.write(`${paint(stdout, "  /unpin <path|diff|all>", "cyan")} 取消固定上下文\n`);
  stdout.write(`${paint(stdout, "  /checkpoint [name]", "cyan")} 为当前已改动文件创建一个会话内检查点\n`);
  stdout.write(`${paint(stdout, "  /checkpoints", "cyan")} 查看当前会话里的检查点\n`);
  stdout.write(`${paint(stdout, "  /undo [last|session-start|id]", "cyan")} 回退到最近检查点或本会话起点\n`);
  stdout.write(`${paint(stdout, "  /reset", "cyan")} 硬重置当前终端会话，不带任何旧摘要\n`);
  stdout.write(`${paint(stdout, "  /restart", "cyan")} 先预览准备带入新窗口的摘要，等待你确认\n`);
  stdout.write(`${paint(stdout, "  /restart confirm", "cyan")} 带着摘要重开终端会话\n`);
  stdout.write(`${paint(stdout, "  /restart plain", "cyan")} 不带摘要，直接重开终端会话\n`);
  stdout.write(`${paint(stdout, "  /down-code", "cyan")} 关闭当前 up-code 和 bridge，并退出这个终端窗口\n`);
  stdout.write(`${paint(stdout, "  /exit", "cyan")} 退出\n\n`);
  return;
  stdout.write(`${paint(stdout, "  直接用中文描述任务即可。", "dim")}\n`);
  stdout.write(`${paint(stdout, "  /status", "cyan")} 查看 bridge、聊天绑定、本地变更和摘要状态\n`);
  stdout.write(`${paint(stdout, "  /diff [path]", "cyan")} 查看当前终端会话记录到的本地 diff\n`);
  stdout.write(`${paint(stdout, "  /cwd", "cyan")} 查看当前 workspace\n`);
  stdout.write(`${paint(stdout, "  /workspace", "cyan")} 查看当前工作区\n`);
  stdout.write(`${paint(stdout, "  /workspace <path>", "cyan")} 切换到另一个项目目录，并重开终端会话\n`);
  stdout.write(`${paint(stdout, "  /reset", "cyan")} 硬重置当前终端会话，不带任何旧摘要\n`);
  stdout.write(`${paint(stdout, "  /restart", "cyan")} 先预览准备带入新窗口的摘要，等待你确认\n`);
  stdout.write(`${paint(stdout, "  /restart confirm", "cyan")} 带着摘要重开终端会话\n`);
  stdout.write(`${paint(stdout, "  /restart plain", "cyan")} 不带摘要，直接重开终端会话\n`);
  stdout.write(`${paint(stdout, "  /exit", "cyan")} 退出\n\n`);
}

function printAssistantResponse(content, bridgeState, renderState = createRenderState()) {
  const trimmed = String(content || "").trim() || "(No response content)";
  renderState.lastCollapsedBlocks = [];
  stdout.write(`${paint(stdout, "o", "bold", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
  const writer = createIndentedWriter(stdout);
  let remaining = trimmed;

  while (remaining.length > 0) {
    const fenceIndex = remaining.indexOf("```");
    if (fenceIndex === -1) {
      writer.write(remaining);
      break;
    }

    if (fenceIndex > 0) {
      writer.write(remaining.slice(0, fenceIndex));
    }

    const codeRegion = remaining.slice(fenceIndex);
    const closingFenceIndex = findClosingCodeFenceIndex(codeRegion);
    if (closingFenceIndex === -1) {
      writer.write(codeRegion);
      break;
    }

    renderCollapsedCodeBlock(writer, renderState, codeRegion.slice(0, closingFenceIndex + 3));
    remaining = codeRegion.slice(closingFenceIndex + 3);
  }

  stdout.write("\n\n");
}

async function runAgentTurn({
  messages,
  toolRuntime,
  sessionId,
  bridgeState,
  remoteSystemPrompt,
  explicitPromptQuestion = null,
  handoffState,
  pinnedContext,
  renderState,
}) {
  let step = 0;
  let lastToolBatchSignature = null;
  let identicalToolBatchCount = 0;

  while (true) {
    const status = await fetchBridgeStatus();
    const liveSnapshot = getProviderLiveSnapshot(status, bridgeState.providerSelection?.providerId);
    if (liveSnapshot) {
      bridgeState.lastKnownModelLabel = liveSnapshot;
    }

    const stepRemoteSystemPrompt = step === 0 ? remoteSystemPrompt : null;
    const stepExplicitPromptQuestion = step === 0 ? explicitPromptQuestion : null;
    const bridgeMessages = buildBridgeMessages(
      messages,
      stepRemoteSystemPrompt,
      handoffState?.pendingSummary || null,
      buildPinnedContextPrompt(pinnedContext, toolRuntime),
      stepExplicitPromptQuestion,
      toolRuntime.workspaceRoot
    );
    const replySpinner = createSpinner(stdout);
    const replyStartedAt = Date.now();
    const modelDisplay = formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel);
    const streamState = createAssistantStream(replySpinner, bridgeState, renderState);

    replySpinner.start(step === 0 ? "Thinking" : `Thinking · step ${step + 1}`);

    let completion;
    try {
      completion = await createChatCompletion({
        messages: bridgeMessages,
        model: bridgeState.providerSelection?.modelId || DEFAULT_MODEL,
        sessionId,
        stream: true,
        onDelta(delta) {
          streamState.onDelta(delta);
        },
      });
    } catch (error) {
      replySpinner.fail(`Request failed · ${formatDuration(Date.now() - replyStartedAt)} · ${error.message}`);
      if (shouldEnterManualRecovery(error)) {
        throw new AgentTurnHaltError(error.message, {
          manualRecovery: true,
          recoveryHint: buildManualRecoveryHint(error, bridgeState.providerSelection),
          recoveryCode: error.status ? `http_${error.status}` : "manual_recovery_required",
          status: error.status || null,
        });
      }
      throw error;
    }

    const streamedContent = streamState.getContent() || "";
    const completionContent = completion?.choices?.[0]?.message?.content || "";
    const assistantContent = chooseAssistantContent(completionContent, streamedContent);
    const preferredToolCalls = dedupeToolCalls(extractToolCalls(assistantContent));
    const fallbackToolCalls = preferredToolCalls.length > 0
      ? []
      : dedupeToolCalls([
        ...extractToolCalls(streamedContent),
        ...extractToolCalls(completionContent),
      ]);
    const parsedToolCalls = dedupeToolCalls([
      ...preferredToolCalls,
      ...fallbackToolCalls,
    ]);
    const {
      toolCalls: effectiveToolCalls,
      dropped: droppedToolCalls,
    } = sanitizeExecutableToolCalls(parsedToolCalls);
    const renderedInline = await streamState.flushTextIfNeeded(
      effectiveToolCalls.length > 0 ? stripToolCallBlocks(assistantContent) : assistantContent
    );
    const processingMs = Date.now() - replyStartedAt;

    if (handoffState?.pendingSummary) {
      handoffState.pendingSummary = null;
    }

    messages.push({ role: "assistant", content: assistantContent });
    printThoughtDuration(processingMs);

    if (effectiveToolCalls.length === 0) {
      if (!renderedInline) {
        replySpinner.clear();
        stdout.write(`${paint(stdout, `completed in ${formatDuration(processingMs)}`, "dim")}\n\n`);
        printAssistantResponse(assistantContent, bridgeState, renderState);
      }
      return assistantContent.trim() || "(No response content)";
    }

    const parseErrorToolCall = effectiveToolCalls.find((toolCall) => toolCall?.parseError);
    if (parseErrorToolCall) {
      replySpinner.stop(`Invalid tool call · ${formatDuration(processingMs)}`, "yellow");
      throw new AgentTurnHaltError(`Tool call payload was invalid, so this turn was stopped: ${parseErrorToolCall.parseError}`);
    }

    if (droppedToolCalls.length > 0) {
      lastToolBatchSignature = null;
      identicalToolBatchCount = 0;
    }

    const toolBatchSignature = JSON.stringify(
      effectiveToolCalls.map((toolCall) => ({
        tool: toolCall.tool,
        args: toolCall.args || {},
      }))
    );
    if (toolBatchSignature === lastToolBatchSignature) {
      identicalToolBatchCount += 1;
    } else {
      lastToolBatchSignature = toolBatchSignature;
      identicalToolBatchCount = 1;
    }
    if (identicalToolBatchCount > MAX_CONSECUTIVE_IDENTICAL_TOOL_BATCHES) {
      replySpinner.stop(`Repeated tool loop detected · ${formatDuration(processingMs)}`, "yellow");
      throw new AgentTurnHaltError(
        `模型连续 ${identicalToolBatchCount} 轮请求了同一组工具且参数没有变化。为避免卡在死循环里，当前回合先暂停。请提示它基于已有结果总结，或明确调整下一步目标。`
      );
    }

    replySpinner.stop(`${formatToolBatchLabel(effectiveToolCalls)} · ${formatDuration(processingMs)}`, "yellow");

    const toolResults = [];
    for (let toolIndex = 0; toolIndex < effectiveToolCalls.length; toolIndex += 1) {
      const toolCall = effectiveToolCalls[toolIndex];
      const toolStartedAt = Date.now();
      let toolResult;

      try {
        toolResult = await runToolWithProgress(toolRuntime, toolCall, toolIndex, effectiveToolCalls);
      } catch (error) {
        if (/^Unknown tool:/i.test(String(error.message || ""))) {
          throw new AgentTurnHaltError(`Model requested an unsupported tool: ${error.message}`);
        }
        toolResult = {
          error: `${error.message} · ${formatDuration(Date.now() - toolStartedAt)}`,
        };
      }

      toolResults.push({
        tool: toolCall.tool,
        args: toolCall.args || {},
        result: toolResult,
      });
    }

    const failedToolCount = toolResults.filter((entry) => entry.result && typeof entry.result === "object" && entry.result.error).length;
    const succeededToolCount = Math.max(0, toolResults.length - failedToolCount);
    stdout.write(`${paint(stdout, formatToolBatchDoneLabel(effectiveToolCalls, { successCount: succeededToolCount, failureCount: failedToolCount }), failedToolCount > 0 ? "yellow" : "green")}\n`);
    stdout.write("\n");
    for (const toolResultEntry of toolResults) {
      const isError = Boolean(toolResultEntry.result && typeof toolResultEntry.result === "object" && toolResultEntry.result.error);
      const summary = isError
        ? String(toolResultEntry.result.error || "Tool failed")
        : formatToolSummary(toolResultEntry.tool, toolResultEntry.result);
      printToolEvent(toolResultEntry.tool, toolResultEntry.args, summary, {
        color: isError ? "red" : undefined,
        previewLines: buildToolPreviewLines(toolResultEntry.tool, toolResultEntry.result),
      });
    }

    for (const toolResultEntry of toolResults) {
      messages.push({
        role: "user",
        content: `工具调用结果：\n${JSON.stringify(toolResultEntry.result, null, 2)}`,
        toolResultMeta: {
          tool: toolResultEntry.tool,
          args: toolResultEntry.args || {},
          result: toolResultEntry.result,
        },
      });
    }
    const delayMs = getRandomToolResultDelayMs(step);
    const waitSpinner = createSpinner(stdout);
    const waitResult = await waitForToolResultDelayWithInterrupt(waitSpinner, delayMs);
    if (waitResult.interrupted) {
      messages.splice(Math.max(messages.length - toolResults.length, 0), toolResults.length);
      waitSpinner.stop("Interrupted · tool results not sent", "yellow");
      printSectionLines("info", [
        "已打断这次工具续跑。",
        "上面的工具结果没有回传给模型，你现在可以直接继续输入新的消息。",
      ], { bodyStyle: "yellow", detailStart: 1 });
      return assistantContent.trim() || "(Tool continuation interrupted)";
    }
    waitSpinner.stop(`Continuing · ${formatDuration(delayMs)}`, "blue");
    step += 1;
  }
}

async function tryHandleStyledCommand(input, sessionState) {
  if (input === "/help") {
    printHelpMenu("basic");
    return { handled: true, sessionState };
  }

  if (input === "/help advanced" || input === "/help all") {
    printHelpMenu("advanced");
    return { handled: true, sessionState };
  }

  if (input === "/prompt" || input === "/prompt help" || input === "/prompt list") {
    printPromptUsage();
    return { handled: true, sessionState };
  }

  if (input.startsWith("/prompt ")) {
    const raw = input.slice("/prompt ".length).trim();
    if (!raw) {
      printPromptUsage();
      return { handled: true, sessionState };
    }
    if (looksLikeLegacyPromptConfig(raw)) {
      printLegacyPromptMigrationHint();
      return { handled: true, sessionState };
    }
    return {
      handled: false,
      sessionState,
      rewrittenInput: raw,
      useFullRemotePrompt: true,
    };
  }

  if (input === "/cwd" || input === "/workspace") {
    printSectionLines("workspace", [
      sessionState.toolRuntime.workspaceRoot,
      "Use /workspace <path> to switch the active workspace.",
    ], { detailStart: 1 });
    return { handled: true, sessionState };
  }

  if (input === "/mount" || input.startsWith("/mount ") || input === "/unmount" || input === "/unmount all" || input.startsWith("/unmount ")) {
    printSectionLines("info", [
      "All local folders are already readable in this session.",
      "Writes and terminal commands still stay scoped to the active workspace.",
    ], { detailStart: 1 });
    return { handled: true, sessionState };
  }

  if (input === "/uploaded" || input === "/uploaded clear" || input.startsWith("/uploaded ")) {
    sessionState.manualContext = {
      ...(sessionState.manualContext || createEmptyManualContext()),
      uploadedNote: null,
      uploadedAt: null,
    };
    printSectionLines("uploaded", [
      "这个自动附带网页上传文件说明的功能已经移除。",
      "后续消息不会再自动把附件说明带给模型。",
    ], { detailStart: 1 });
    return { handled: true, sessionState };
  }

  if (input === "/pin") {
    printPinnedContextSummary(sessionState.pinnedContext);
    return { handled: true, sessionState };
  }

  if (input === "/pin clear" || input === "/unpin" || input === "/unpin all") {
    sessionState.pinnedContext = createEmptyPinnedContext();
    printSectionLines("pin", [
      "Cleared pinned context.",
    ]);
    return { handled: true, sessionState };
  }

  if (input === "/pin diff") {
    sessionState.pinnedContext = {
      ...(sessionState.pinnedContext || createEmptyPinnedContext()),
      includeDiff: true,
    };
    printSectionLines("pin", [
      "Pinned the current local diff summary.",
    ]);
    return { handled: true, sessionState };
  }

  if (input === "/unpin diff") {
    sessionState.pinnedContext = {
      ...(sessionState.pinnedContext || createEmptyPinnedContext()),
      includeDiff: false,
    };
    printSectionLines("pin", [
      "Removed the local diff summary from pinned context.",
    ]);
    return { handled: true, sessionState };
  }

  if (input.startsWith("/pin ")) {
    const requested = input.slice("/pin ".length).trim();
    if (!requested) {
      printSectionLines("error", [
        "Use /pin <path> or /pin diff.",
      ], { bodyStyle: "red" });
      return { handled: true, sessionState };
    }

    if (requested === "diff") {
      sessionState.pinnedContext = {
        ...(sessionState.pinnedContext || createEmptyPinnedContext()),
        includeDiff: true,
      };
      printSectionLines("pin", [
        "Pinned the current local diff summary.",
      ]);
      return { handled: true, sessionState };
    }

    try {
      const resolvedPath = resolveWorkspacePath(sessionState.toolRuntime.workspaceRoot, requested);
      const normalizedPinnedPath = normalizePinnedPath(sessionState.toolRuntime.workspaceRoot, resolvedPath);
      const currentPaths = Array.isArray(sessionState.pinnedContext?.paths) ? sessionState.pinnedContext.paths : [];
      sessionState.pinnedContext = {
        ...(sessionState.pinnedContext || createEmptyPinnedContext()),
        paths: currentPaths.includes(normalizedPinnedPath)
          ? currentPaths
          : [...currentPaths, normalizedPinnedPath],
      };
      printSectionLines("pin", [
        normalizedPinnedPath,
        "Pinned for future turns in this session.",
      ], { detailStart: 1 });
    } catch (error) {
      printSectionLines("error", [
        error.message,
      ], { bodyStyle: "red" });
    }
    return { handled: true, sessionState };
  }

  if (input.startsWith("/unpin ")) {
    const requested = input.slice("/unpin ".length).trim();
    if (!requested) {
      printSectionLines("error", [
        "Use /unpin <path>, /unpin diff, or /unpin all.",
      ], { bodyStyle: "red" });
      return { handled: true, sessionState };
    }

    if (requested === "diff") {
      sessionState.pinnedContext = {
        ...(sessionState.pinnedContext || createEmptyPinnedContext()),
        includeDiff: false,
      };
      printSectionLines("pin", [
        "Removed the local diff summary from pinned context.",
      ]);
      return { handled: true, sessionState };
    }

    if (requested === "all" || requested === "clear") {
      sessionState.pinnedContext = createEmptyPinnedContext();
      printSectionLines("pin", [
        "Cleared pinned context.",
      ]);
      return { handled: true, sessionState };
    }

    try {
      const resolvedPath = resolveWorkspacePath(sessionState.toolRuntime.workspaceRoot, requested);
      const normalizedPinnedPath = normalizePinnedPath(sessionState.toolRuntime.workspaceRoot, resolvedPath);
      const currentPaths = Array.isArray(sessionState.pinnedContext?.paths) ? sessionState.pinnedContext.paths : [];
      sessionState.pinnedContext = {
        ...(sessionState.pinnedContext || createEmptyPinnedContext()),
        paths: currentPaths.filter((item) => item !== normalizedPinnedPath),
      };
      printSectionLines("pin", [
        normalizedPinnedPath,
        "Removed from pinned context.",
      ], { detailStart: 1 });
    } catch (error) {
      printSectionLines("error", [
        error.message,
      ], { bodyStyle: "red" });
    }
    return { handled: true, sessionState };
  }

  if (input === "/checkpoints") {
    const checkpoints = sessionState.toolRuntime.listCheckpoints();
    if (checkpoints.length === 0) {
      printSectionLines("checkpoints", [
        "No checkpoints yet.",
      ]);
      return { handled: true, sessionState };
    }

    printSectionHeader("checkpoints");
    for (const checkpoint of checkpoints) {
      const label = checkpoint.label || checkpoint.id;
      stdout.write(`${paint(stdout, `  ${label}`, "bold")}\n`);
      stdout.write(`${paint(stdout, `  id ${checkpoint.id}`, "dim")}\n`);
      stdout.write(`${paint(stdout, `  time ${checkpoint.createdAt}`, "dim")}\n`);
      stdout.write(`${paint(stdout, `  tracked ${checkpoint.trackedFileCount} path(s)`, "dim")}\n\n`);
    }
    return { handled: true, sessionState };
  }

  if (input === "/checkpoint" || input.startsWith("/checkpoint ")) {
    const label = input === "/checkpoint" ? "" : input.slice("/checkpoint ".length).trim();
    const checkpoint = sessionState.toolRuntime.createCheckpoint(label || null);
    printSectionLines("checkpoint", [
      checkpoint.label || checkpoint.id,
      `Tracking ${checkpoint.trackedFileCount} path(s).`,
    ], { detailStart: 1 });
    return { handled: true, sessionState };
  }

  if (input === "/undo" || input.startsWith("/undo ")) {
    const selector = input === "/undo" ? "last" : input.slice("/undo ".length).trim();
    try {
      const result = ["session-start", "start", "original"].includes(selector)
        ? sessionState.toolRuntime.restoreSessionStart()
        : sessionState.toolRuntime.restoreCheckpoint(selector || "last");
      const lines = [
        `Restored ${result.restoredCount || 0} path(s).`,
      ];
      if (result.restoredPaths?.length) {
        lines.push(result.restoredPaths.join(", "));
      }
      printSectionLines("undo", lines, { detailStart: 1 });
    } catch (error) {
      printSectionLines("error", [
        error.message,
      ], { bodyStyle: "red" });
    }
    return { handled: true, sessionState };
  }

  if (input.startsWith("/workspace ")) {
    try {
      const previousManualContext = sessionState.manualContext || createEmptyManualContext();
      const requested = input.slice("/workspace ".length).trim();
      const nextWorkspaceRoot = resolveWorkspacePath(sessionState.toolRuntime.workspaceRoot, requested);
      sessionState = createSessionState(nextWorkspaceRoot, {
        providerSelection: sessionState.bridgeState.providerSelection,
        lastKnownModelLabel: sessionState.bridgeState.lastKnownModelLabel,
        extraReadRoots: getExtraReadableRoots(sessionState.toolRuntime),
        promptState: sessionState.promptState,
      });
      sessionState.manualContext = {
        ...createEmptyManualContext(),
        ...previousManualContext,
      };
      printSectionLines("workspace", [
        sessionState.toolRuntime.workspaceRoot,
        "Future writes and terminal commands now use this workspace.",
      ], { detailStart: 1 });
    } catch (error) {
      printSectionLines("error", [
        error.message,
      ], { bodyStyle: "red" });
    }
    return { handled: true, sessionState };
  }

  if (input === "/reset") {
    sessionState = resetConversationState(sessionState);
    printSectionLines("reset", [
      "Started a fresh terminal session binding.",
    ]);
    return { handled: true, sessionState };
  }

  if (input === "/restart confirm") {
    const draftSummary = sessionState.handoffState?.draftSummary;
    if (!draftSummary) {
      printSectionLines("error", [
        "There is no handoff draft yet. Run /restart first to preview one.",
      ], { bodyStyle: "red" });
      return { handled: true, sessionState };
    }

    sessionState = restartConversationWithHandoff(sessionState, draftSummary);
    printSectionLines("restart", [
      "Started a fresh session with the handoff summary queued for the next chat window.",
      "Keep the browser focused on the new chat before you continue here.",
    ], { detailStart: 1 });
    return { handled: true, sessionState };
  }

  if (input === "/restart plain") {
    sessionState = resetConversationState(sessionState);
    printSectionLines("restart", [
      "Started a fresh session without carrying over the handoff summary.",
      "Keep the browser focused on the new chat before you continue here.",
    ], { detailStart: 1 });
    return { handled: true, sessionState };
  }

  if (input === "/restart") {
    const summary = buildRuleBasedHandoffSummary(sessionState);
    if (!summary) {
      sessionState = resetConversationState(sessionState);
      printSectionLines("restart", [
        "Started a fresh session.",
        "There was no handoff summary to carry over.",
      ], { detailStart: 1 });
      return { handled: true, sessionState };
    }

    sessionState = {
      ...sessionState,
      handoffState: createDraftHandoffState(sessionState.handoffState, summary),
    };
    printHandoffPreview(summary);
    return { handled: true, sessionState };
  }

  if (input === "/status") {
    const status = await fetchBridgeStatus();
    printStatus(
      sessionState.toolRuntime,
      status,
      sessionState.sessionId,
      sessionState.bridgeState,
      sessionState.handoffState,
      sessionState.manualContext,
      sessionState.pinnedContext,
      sessionState.promptState
    );
    return { handled: true, sessionState };
  }

  if (input.startsWith("/diff")) {
    const requestedPath = input.replace(/^\/diff/, "").trim() || null;
    try {
      const diffText = sessionState.toolRuntime.getDiffText(requestedPath || null);
      printSectionHeader("diff");
      stdout.write(`${paint(stdout, `  ${requestedPath || "current session"}`, "dim")}\n`);
      stdout.write(`${diffText}\n\n`);
    } catch (error) {
      printSectionLines("error", [
        error.message,
      ], { bodyStyle: "red" });
    }
    return { handled: true, sessionState };
  }

  if (input === "/expand" || input === "/expand all" || input === "/expand last" || input.startsWith("/expand ")) {
    const selection = input.replace(/^\/expand/, "").trim() || "all";
    printExpandedBlocks(sessionState.renderState, selection);
    return { handled: true, sessionState };
  }

  if (input === "/down-code") {
    if (launchDownCode()) {
      printSectionLines("down-code", [
        "Closing the current up-code session and bridge.",
      ]);
      return { handled: true, sessionState, shouldExit: true };
    }

    printSectionLines("error", [
      "Could not launch down-code automatically.",
      "Run down-code manually in a new terminal.",
    ], { bodyStyle: "red", detailStart: 1 });
    return { handled: true, sessionState };
  }

  return { handled: false, sessionState, shouldExit: false };
}

function printPromptFrame(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const pinnedCount = countPinnedPaths(sessionState.pinnedContext);
  const promptParts = [
    formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel),
    workspaceName(toolRuntime.workspaceRoot),
  ];

  if (pinnedCount > 0 || sessionState.pinnedContext?.includeDiff) {
    promptParts.push(`${pinnedCount} pinned${sessionState.pinnedContext?.includeDiff ? " + diff" : ""}`);
  }
  if (checkpointSummary.count > 0) {
    promptParts.push(`${checkpointSummary.count} checkpoints`);
  }
  if (sessionState.handoffState?.draftSummary) {
    promptParts.push("handoff draft");
  } else if (sessionState.handoffState?.pendingSummary) {
    promptParts.push("handoff pending");
  }
  if (sessionState.bridgeState.manualRecovery) {
    promptParts.push("manual recovery");
  }

  stdout.write(`${paint(stdout, promptParts.join(" · "), "dim")}\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "Ask for work in natural language.",
    "/status           session, browser, and local state",
    "/prompt <message> send one turn with the full remote prompt attached",
    "/workspace [path] show or switch workspace",
    "/reset            reset this browser binding",
    "/restart          prepare a fresh chat handoff",
    "/down-code        close this up-code session",
    "/exit             exit the terminal",
    "/help advanced    more session controls",
  ];
  const advancedLines = [
    "/prompt set ...   设置常驻提示词预设或类型组合",
    "/prompt once ...  只给下一轮临时使用一套提示词",
    "/prompt clear     清掉下一轮提示词覆盖",
    "/prompt reset     恢复默认提示词配置",
    "/diff [path]      current local diff",
    "/uploaded <note>  note what you uploaded in the browser",
    "/pin <path>       pin a file or folder",
    "/pin diff         pin the current diff summary",
    "/unpin ...        clear pinned context",
    "/checkpoint       save a checkpoint",
    "/checkpoints      list checkpoints",
    "/undo ...         restore a checkpoint",
    "/restart confirm  restart with the handoff summary",
    "/restart plain    restart without the handoff summary",
    "/expand ...       expand a collapsed code block",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext, promptState = createDefaultPromptState()) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);
  const persistentSections = promptState?.persistentSections || DEFAULT_REMOTE_PROMPT_SECTIONS;
  const nextTurnSections = promptState?.nextTurnSections || null;

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} clients`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  if (pageContext) {
    stdout.write(`${paint(stdout, `    page state ${pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "gray")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    常驻提示词 ${formatPromptSectionList(persistentSections)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    下一轮提示词 ${nextTurnSections ? formatPromptSectionList(nextTurnSections) : "无"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "直接用自然语言描述你的需求。",
    "普通消息不会自动携带完整远端提示词。",
    "/prompt 你的问题  这一轮额外带完整远端提示词发送",
    "/status           查看当前会话、浏览器和本地状态",
    "/workspace [path] 查看或切换工作区",
    "/reset            重置当前浏览器绑定",
    "/restart          准备一份新的会话交接摘要",
    "/down-code        关闭当前 up-code 会话",
    "/exit             退出终端",
    "/help advanced    查看更多会话控制命令",
  ];
  const advancedLines = [
    "/diff [path]      查看当前本地 diff",
    "/pin <path>       固定一个文件或目录上下文",
    "/pin diff         固定当前 diff 摘要",
    "/unpin ...        清空固定上下文",
    "/checkpoint       保存一个检查点",
    "/checkpoints      查看检查点列表",
    "/undo ...         恢复到某个检查点",
    "/restart confirm  带交接摘要重启会话",
    "/restart plain    不带交接摘要直接重启",
    "/expand ...       展开被折叠的代码块",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} clients`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  if (pageContext) {
    stdout.write(`${paint(stdout, `    page state ${pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "gray")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "直接用自然语言描述你的需求。",
    "普通消息会自动带上当前工作区，不会自动附带完整远端提示词。",
    "/prompt 你的问题  这一轮额外带完整远端提示词发送",
    "/status           查看当前会话、浏览器和本地状态",
    "/workspace [path] 查看或切换工作区",
    "/reset            重置当前浏览器绑定",
    "/restart          准备一份新的会话交接摘要",
    "/down-code        关闭当前 up-code 会话",
    "/exit             退出终端",
    "/help advanced    查看更多会话控制命令",
  ];
  const advancedLines = [
    "/diff [path]      查看当前本地 diff",
    "/pin <path>       固定一个文件或目录上下文",
    "/pin diff         固定当前 diff 摘要",
    "/unpin ...        清空固定上下文",
    "/checkpoint       保存一个检查点",
    "/checkpoints      查看检查点列表",
    "/undo ...         恢复到某个检查点",
    "/restart confirm  带交接摘要重启会话",
    "/restart plain    不带交接摘要直接重启",
    "/expand ...       展开被折叠的代码块",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} clients`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  if (pageContext) {
    stdout.write(`${paint(stdout, `    page state ${pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "gray")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "直接用自然语言描述你的需求。",
    "普通消息会自动带上当前工作区，不会自动附带完整远端提示词。",
    "/prompt 你的问题  这一轮额外带完整远端提示词发送",
    "/status           查看当前会话、浏览器和本地状态",
    "/workspace [path] 查看或切换工作区",
    "/reset            重置当前浏览器绑定",
    "/restart          准备一份新的会话交接摘要",
    "/down-code        关闭当前 up-code 会话",
    "/exit             退出终端",
    "/help advanced    查看更多会话控制命令",
  ];
  const advancedLines = [
    "/diff [path]      查看当前本地 diff",
    "/pin <path>       固定一个文件或目录上下文",
    "/pin diff         固定当前 diff 摘要",
    "/unpin ...        清空固定上下文",
    "/checkpoint       保存一个检查点",
    "/checkpoints      查看检查点列表",
    "/undo ...         恢复到某个检查点",
    "/restart confirm  带交接摘要重启会话",
    "/restart plain    不带交接摘要直接重启",
    "/expand ...       展开被折叠的代码块",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} clients`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  if (pageContext) {
    stdout.write(`${paint(stdout, `    page state ${pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "gray")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

async function main(options = {}) {
  const initialWorkspaceRoot = path.resolve(options.workspaceRoot || process.argv[2] || process.cwd());
  const providerSelection = createProviderSelection(
    options.providerSelection?.providerId
      || resolveProviderIdFromModelId(options.providerSelection?.modelId || "")
      || resolveProviderIdFromModelId(DEFAULT_MODEL)
      || DEFAULT_PROVIDER_ID
  );
  let sessionState = createSessionState(
    initialWorkspaceRoot,
    {
      providerSelection,
      lastKnownModelLabel: getProviderLiveSnapshot(options.initialBridgeStatus, providerSelection.providerId) || null,
    }
  );

  const rl = readline.createInterface({ input: stdin, output: stdout });
  if (!options.suppressBanner) {
    printBannerCompact(sessionState);
  }

  while (true) {
    printPromptFrame(sessionState);

    let input;
    try {
      input = (await rl.question(`${paint(stdout, ">", "bold", "cyan")} `)).trim();
    } catch (error) {
      if (error?.code === "ERR_USE_AFTER_CLOSE") {
        break;
      }
      throw error;
    }

    if (!input) {
      continue;
    }

    if (input === "/exit") {
      break;
    }

    const commandResult = await tryHandleStyledCommand(input, sessionState);
    sessionState = commandResult.sessionState || sessionState;
    if (commandResult.handled) {
      if (commandResult.shouldExit) {
        break;
      }
      continue;
    }

    if (input === "/down-code") {
      if (launchDownCode()) {
        stdout.write(`${badge(stdout, "down-code", "blue")} 正在关闭当前 up-code 和 bridge...\n\n`);
        break;
      }
      stdout.write(`${badge(stdout, "err", "red")} 无法启动 down-code。请在新终端里手动执行 down-code。\n\n`);
      continue;
    }

    if (input === "/help") {
      printHelpMenu("basic");
      continue;
    }

    if (input === "/help advanced" || input === "/help all") {
      printHelpMenu("advanced");
      continue;
    }

    if (input === "/cwd" || input === "/workspace") {
      stdout.write(`${badge(stdout, "workspace", "blue")} ${sessionState.toolRuntime.workspaceRoot}\n\n`);
      continue;
    }

    if (input === "/mount" || input.startsWith("/mount ") || input === "/unmount" || input === "/unmount all" || input.startsWith("/unmount ")) {
      stdout.write(`${badge(stdout, "info", "blue")} 现在不需要 /mount 了。\n`);
      stdout.write(`${paint(stdout, "当前会话默认可以读取所有本地文件夹；写入和编辑仍只限当前 workspace。", "dim")}\n\n`);
      continue;
    }

    if (input === "/uploaded") {
      const currentNote = sessionState.manualContext?.uploadedNote;
      if (currentNote) {
        stdout.write(`${badge(stdout, "uploaded", "blue")} 当前附件说明：${currentNote}\n`);
        stdout.write(`${paint(stdout, "后续每一轮都会自动提醒模型：这些文件已经在当前 Arena 聊天网页里上传过。", "dim")}\n\n`);
      } else {
        stdout.write(`${badge(stdout, "uploaded", "yellow")} 当前还没有记录任何网页手动上传说明。\n`);
        stdout.write(`${paint(stdout, "用法：/uploaded 我刚在网页上传了 PRD.pdf（产品需求文档）", "dim")}\n\n`);
      }
      continue;
    }

    if (input === "/uploaded clear") {
      sessionState.manualContext = createEmptyManualContext();
      stdout.write(`${badge(stdout, "uploaded", "blue")} 已清除当前附件说明。\n\n`);
      continue;
    }

    if (input.startsWith("/uploaded ")) {
      const uploadedNote = input.slice("/uploaded ".length).trim();
      if (!uploadedNote) {
        stdout.write(`${badge(stdout, "err", "red")} 请在 /uploaded 后面写清楚你刚在网页里上传了什么。\n\n`);
        continue;
      }
      sessionState.manualContext = {
        uploadedNote,
        uploadedAt: new Date().toISOString(),
      };
      stdout.write(`${badge(stdout, "uploaded", "blue")} 已记录网页手动上传说明。\n`);
      stdout.write(`${paint(stdout, "下一轮开始，我会自动告诉模型：这些文件已经在当前 Arena 聊天里上传好了。", "dim")}\n\n`);
      continue;
    }

    if (input === "/pin") {
      printPinnedContextSummary(sessionState.pinnedContext);
      continue;
    }

    if (input === "/pin clear" || input === "/unpin" || input === "/unpin all") {
      sessionState.pinnedContext = createEmptyPinnedContext();
      stdout.write(`${badge(stdout, "pin", "blue")} 已清空当前固定上下文。\n\n`);
      continue;
    }

    if (input === "/pin diff") {
      sessionState.pinnedContext = {
        ...(sessionState.pinnedContext || createEmptyPinnedContext()),
        includeDiff: true,
      };
      stdout.write(`${badge(stdout, "pin", "blue")} 已固定当前本地 diff 摘要。\n\n`);
      continue;
    }

    if (input === "/unpin diff") {
      sessionState.pinnedContext = {
        ...(sessionState.pinnedContext || createEmptyPinnedContext()),
        includeDiff: false,
      };
      stdout.write(`${badge(stdout, "pin", "blue")} 已取消固定本地 diff。\n\n`);
      continue;
    }

    if (input.startsWith("/pin ")) {
      const requested = input.slice("/pin ".length).trim();
      if (!requested) {
        stdout.write(`${badge(stdout, "err", "red")} 请在 /pin 后面写路径，或使用 /pin diff。\n\n`);
        continue;
      }

      if (requested === "diff") {
        sessionState.pinnedContext = {
          ...(sessionState.pinnedContext || createEmptyPinnedContext()),
          includeDiff: true,
        };
        stdout.write(`${badge(stdout, "pin", "blue")} 已固定当前本地 diff 摘要。\n\n`);
        continue;
      }

      try {
        const resolvedPath = resolveWorkspacePath(sessionState.toolRuntime.workspaceRoot, requested);
        const normalizedPinnedPath = normalizePinnedPath(sessionState.toolRuntime.workspaceRoot, resolvedPath);
        const currentPaths = Array.isArray(sessionState.pinnedContext?.paths) ? sessionState.pinnedContext.paths : [];
        sessionState.pinnedContext = {
          ...(sessionState.pinnedContext || createEmptyPinnedContext()),
          paths: currentPaths.includes(normalizedPinnedPath)
            ? currentPaths
            : [...currentPaths, normalizedPinnedPath],
        };
        stdout.write(`${badge(stdout, "pin", "blue")} 已固定：${normalizedPinnedPath}\n\n`);
      } catch (error) {
        stdout.write(`${badge(stdout, "err", "red")} ${error.message}\n\n`);
      }
      continue;
    }

    if (input.startsWith("/unpin ")) {
      const requested = input.slice("/unpin ".length).trim();
      if (!requested) {
        stdout.write(`${badge(stdout, "err", "red")} 请在 /unpin 后面写路径、diff 或 all。\n\n`);
        continue;
      }

      if (requested === "diff") {
        sessionState.pinnedContext = {
          ...(sessionState.pinnedContext || createEmptyPinnedContext()),
          includeDiff: false,
        };
        stdout.write(`${badge(stdout, "pin", "blue")} 已取消固定本地 diff。\n\n`);
        continue;
      }

      if (requested === "all" || requested === "clear") {
        sessionState.pinnedContext = createEmptyPinnedContext();
        stdout.write(`${badge(stdout, "pin", "blue")} 已清空当前固定上下文。\n\n`);
        continue;
      }

      try {
        const resolvedPath = resolveWorkspacePath(sessionState.toolRuntime.workspaceRoot, requested);
        const normalizedPinnedPath = normalizePinnedPath(sessionState.toolRuntime.workspaceRoot, resolvedPath);
        const currentPaths = Array.isArray(sessionState.pinnedContext?.paths) ? sessionState.pinnedContext.paths : [];
        sessionState.pinnedContext = {
          ...(sessionState.pinnedContext || createEmptyPinnedContext()),
          paths: currentPaths.filter((item) => item !== normalizedPinnedPath),
        };
        stdout.write(`${badge(stdout, "pin", "blue")} 已取消固定：${normalizedPinnedPath}\n\n`);
      } catch (error) {
        stdout.write(`${badge(stdout, "err", "red")} ${error.message}\n\n`);
      }
      continue;
    }

    if (input === "/checkpoints") {
      const checkpoints = sessionState.toolRuntime.listCheckpoints();
      printSectionHeader("checkpoints");
      if (checkpoints.length === 0) {
        stdout.write(`${paint(stdout, "  当前还没有检查点。", "dim")}\n\n`);
      } else {
        for (const checkpoint of checkpoints) {
          const label = checkpoint.label || checkpoint.id;
          stdout.write(`${paint(stdout, `  - ${label}`, "bold")}\n`);
          stdout.write(`${paint(stdout, `    id: ${checkpoint.id}`, "dim")}\n`);
          stdout.write(`${paint(stdout, `    time: ${checkpoint.createdAt}`, "dim")}\n`);
          stdout.write(`${paint(stdout, `    tracked: ${checkpoint.trackedFileCount} path(s)`, "dim")}\n`);
        }
        stdout.write("\n");
      }
      continue;
    }

    if (input === "/checkpoint" || input.startsWith("/checkpoint ")) {
      const label = input === "/checkpoint" ? "" : input.slice("/checkpoint ".length).trim();
      const checkpoint = sessionState.toolRuntime.createCheckpoint(label || null);
      stdout.write(`${badge(stdout, "checkpoint", "blue")} 已创建检查点：${checkpoint.label || checkpoint.id}\n`);
      stdout.write(`${paint(stdout, `跟踪 ${checkpoint.trackedFileCount} 个路径。`, "dim")}\n\n`);
      continue;
    }

    if (input === "/undo" || input.startsWith("/undo ")) {
      const selector = input === "/undo" ? "last" : input.slice("/undo ".length).trim();
      try {
        const result = ["session-start", "start", "original"].includes(selector)
          ? sessionState.toolRuntime.restoreSessionStart()
          : sessionState.toolRuntime.restoreCheckpoint(selector || "last");
        stdout.write(`${badge(stdout, "undo", "blue")} 已恢复 ${result.restoredCount || 0} 个路径。\n`);
        if (result.restoredPaths?.length) {
          stdout.write(`${paint(stdout, result.restoredPaths.join(", "), "dim")}\n`);
        }
        stdout.write("\n");
      } catch (error) {
        stdout.write(`${badge(stdout, "err", "red")} ${error.message}\n\n`);
      }
      continue;
    }

    if (input.startsWith("/workspace ")) {
      try {
        const requested = input.slice("/workspace ".length).trim();
        const nextWorkspaceRoot = resolveWorkspacePath(sessionState.toolRuntime.workspaceRoot, requested);
        sessionState = createSessionState(nextWorkspaceRoot, {
          providerSelection: sessionState.bridgeState.providerSelection,
          lastKnownModelLabel: sessionState.bridgeState.lastKnownModelLabel,
          extraReadRoots: getExtraReadableRoots(sessionState.toolRuntime),
        });
        stdout.write(`${badge(stdout, "workspace", "blue")} 已切换工作区：${sessionState.toolRuntime.workspaceRoot}\n`);
        stdout.write(`${paint(stdout, "后续写入和命令执行都会以这个目录为主工作区；读取仍可覆盖所有本地文件夹。", "dim")}\n\n`);
      } catch (error) {
        stdout.write(`${badge(stdout, "err", "red")} ${error.message}\n\n`);
      }
      continue;
    }

    if (input === "/reset") {
      sessionState = resetConversationState(sessionState);
      stdout.write(`${badge(stdout, "reset", "blue")} 会话已重置。\n\n`);
      continue;
    }

    if (input === "/restart confirm") {
      const draftSummary = sessionState.handoffState?.draftSummary;
      if (!draftSummary) {
        stdout.write(`${badge(stdout, "err", "red")} 当前没有待确认的摘要。先执行 /restart 生成预览。\n\n`);
        continue;
      }

      sessionState = restartConversationWithHandoff(sessionState, draftSummary);
      stdout.write(`${badge(stdout, "restart", "blue")} 已重开终端会话，下一次新会话首轮会自动带上这份摘要。\n`);
      stdout.write(`${paint(stdout, "现在请在网页里保持目标新聊天窗口，并确保已经手动发过 2 条，再继续。", "dim")}\n\n`);
      continue;
    }

    if (input === "/restart plain") {
      sessionState = resetConversationState(sessionState);
      stdout.write(`${badge(stdout, "restart", "blue")} 已重开终端会话，本次不会带上旧摘要。\n`);
      stdout.write(`${paint(stdout, "现在请在网页里保持目标新聊天窗口，并确保已经手动发过 2 条，再继续。", "dim")}\n\n`);
      continue;
    }

    if (input === "/restart") {
      const summary = buildRuleBasedHandoffSummary(sessionState);
      if (!summary) {
        sessionState = resetConversationState(sessionState);
        stdout.write(`${badge(stdout, "restart", "blue")} 已重开终端会话，本次没有可带入的新窗口摘要。\n`);
        stdout.write(`${paint(stdout, "现在请在网页里保持目标新聊天窗口，并确保已经手动发过 2 条，再继续。", "dim")}\n\n`);
        continue;
      }

      sessionState = {
        ...sessionState,
        handoffState: createDraftHandoffState(sessionState.handoffState, summary),
      };
      printHandoffPreview(summary);
      continue;
    }

    if (input === "/restart") {
      sessionState = resetConversationState(sessionState);
      stdout.write(`${badge(stdout, "restart", "blue")} 已重开终端会话。\n`);
      stdout.write(`${paint(stdout, "现在请在网页里保持目标新聊天窗口，并确保已经手动发过 2 条，再继续。", "dim")}\n\n`);
      continue;
    }

    if (input === "/status") {
      const status = await fetchBridgeStatus();
      printStatus(
        sessionState.toolRuntime,
        status,
        sessionState.sessionId,
        sessionState.bridgeState,
        sessionState.handoffState,
        sessionState.manualContext,
        sessionState.pinnedContext
      );
      continue;
    }

    if (input.startsWith("/diff")) {
      const requestedPath = input.replace(/^\/diff/, "").trim() || null;
      try {
        const diffText = sessionState.toolRuntime.getDiffText(requestedPath || null);
        stdout.write(`${badge(stdout, "diff", "yellow")} ${requestedPath || "current session"}\n`);
        stdout.write(`${diffText}\n\n`);
      } catch (error) {
        stdout.write(`${badge(stdout, "err", "red")} ${error.message}\n\n`);
      }
      continue;
    }

    if (input === "/expand" || input === "/expand all" || input === "/expand last" || input.startsWith("/expand ")) {
      const selection = input.replace(/^\/expand/, "").trim() || "all";
      printExpandedBlocks(sessionState.renderState, selection);
      continue;
    }

    if (sessionState.handoffState?.draftSummary) {
      stdout.write(`${badge(stdout, "restart", "yellow")} 已有待确认的摘要。请先执行 /restart confirm 或 /restart plain。\n\n`);
      continue;
    }

    if (sessionState.bridgeState.manualRecovery) {
      stdout.write(`${badge(stdout, "hold", "yellow")} 当前会话已进入人工恢复状态。\n`);
      stdout.write(`${paint(stdout, sessionState.bridgeState.manualRecovery.hint, "yellow")}\n`);
      stdout.write(`处理完网页后，请先执行 ${paint(stdout, "/reset", "bold", "cyan")} 再继续。\n\n`);
      continue;
    }

    if (sessionState.handoffState?.draftSummary) {
      printSectionLines("restart", [
        "A handoff draft is waiting for confirmation.",
        "Run /restart confirm or /restart plain before sending a new prompt.",
      ], { detailStart: 1 });
      continue;
    }

    if (sessionState.bridgeState.manualRecovery) {
      printSectionLines("info", [
        "This session is waiting for manual recovery in the browser.",
        sessionState.bridgeState.manualRecovery.hint,
        "Run /reset after the browser is back in a healthy state.",
      ], { detailStart: 1 });
      continue;
    }

    sessionState.messages.push({ role: "user", content: input });
    const nextTurnPromptSections = Array.isArray(sessionState.promptState?.nextTurnSections) && sessionState.promptState.nextTurnSections.length > 0
      ? sessionState.promptState.nextTurnSections
      : null;
    const turnRemoteSystemPrompt = nextTurnPromptSections
      ? buildRemoteSystemPromptForSections(
        sessionState.toolRuntime.workspaceRoot,
        getExtraReadableRoots(sessionState.toolRuntime),
        sessionState.toolRuntime.toolSpecs,
        nextTurnPromptSections
      )
      : sessionState.remoteSystemPrompt;

    try {
      await runAgentTurn({
        messages: sessionState.messages,
        toolRuntime: sessionState.toolRuntime,
        sessionId: sessionState.sessionId,
        bridgeState: sessionState.bridgeState,
        remoteSystemPrompt: turnRemoteSystemPrompt,
        handoffState: {
          ...sessionState.handoffState,
          manualContext: sessionState.manualContext,
        },
        pinnedContext: sessionState.pinnedContext,
        renderState: sessionState.renderState,
      });
    } catch (error) {
      if (error instanceof AgentTurnHaltError) {
        if (error.manualRecovery) {
          sessionState.bridgeState.manualRecovery = {
            code: error.recoveryCode || "manual_recovery_required",
            hint: error.recoveryHint || "Restore the browser to a healthy state first, then run /reset.",
          };
        }

        stdout.write(`${badge(stdout, "err", "red")} ${error.message}\n`);
        if (error.recoveryHint) {
          stdout.write(`${paint(stdout, error.recoveryHint, "yellow")}\n`);
        }
        stdout.write("\n");
        continue;
      }

      stdout.write(`${badge(stdout, "err", "red")} ${error.message}\n\n`);
      sessionState.messages.push({
        role: "assistant",
        content: `Error while contacting bridge: ${error.message}`,
      });
    } finally {
      if (nextTurnPromptSections) {
        sessionState = {
          ...sessionState,
          promptState: {
            ...(sessionState.promptState || createDefaultPromptState()),
            nextTurnSections: null,
          },
        };
      }
    }
  }

  rl.close();
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "直接用自然语言描述你的需求。",
    "普通消息会自动带上当前工作区，不会自动附带完整远端提示词。",
    "/prompt 你的问题  这一轮额外带完整远端提示词发送",
    "/status           查看当前会话、浏览器和本地状态",
    "/workspace [path] 查看或切换工作区",
    "/reset            重置当前浏览器绑定",
    "/restart          准备一份新的会话交接摘要",
    "/down-code        关闭当前 up-code 会话",
    "/exit             退出终端",
    "/help advanced    查看更多会话控制命令",
  ];
  const advancedLines = [
    "/diff [path]      查看当前本地 diff",
    "/pin <path>       固定一个文件或目录上下文",
    "/pin diff         固定当前 diff 摘要",
    "/unpin ...        清空固定上下文",
    "/checkpoint       保存一个检查点",
    "/checkpoints      查看检查点列表",
    "/undo ...         恢复到某个检查点",
    "/restart confirm  带交接摘要重启会话",
    "/restart plain    不带交接摘要直接重启",
    "/expand ...       展开被折叠的代码块",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} clients`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  if (pageContext) {
    stdout.write(`${paint(stdout, `    page state ${pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "gray")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

function formatModelDisplay(providerSelection, activeModelLabel = null) {
  if (activeModelLabel) {
    return activeModelLabel;
  }
  return providerSelection?.label || providerSelection?.modelId || DEFAULT_MODEL;
}

function printSectionHeader(name) {
  stdout.write(`${paint(stdout, formatSectionTitle(name), "bold", "cyan")}\n`);
}

function printThoughtDuration(ms) {
  stdout.write(`${paint(stdout, `completed in ${formatDuration(ms)}`, "dim")}\n`);
}

function formatToolBatchLabel(toolCalls = []) {
  const count = Array.isArray(toolCalls) ? toolCalls.length : 0;
  const suffix = count > 1 ? ` x${count}` : "";
  const categories = Array.from(new Set(
    (toolCalls || []).map((toolCall) => getToolDisplayCategory(toolCall.tool))
  ));
  const category = categories.length === 1 ? categories[0] : "tool";
  const labels = {
    terminal: `Running terminal${suffix}`,
    http: `Calling HTTP${suffix}`,
    read: `Reading files${suffix}`,
    write: `Editing files${suffix}`,
    tool: `Running tools${suffix}`,
  };
  return labels[category] || labels.tool;
}

function formatToolBatchDoneLabel(toolCalls = [], stats = {}) {
  const count = Array.isArray(toolCalls) ? toolCalls.length : 0;
  const suffix = count > 1 ? ` x${count}` : "";
  const categories = Array.from(new Set(
    (toolCalls || []).map((toolCall) => getToolDisplayCategory(toolCall.tool))
  ));
  const category = categories.length === 1 ? categories[0] : "tool";
  const labels = {
    terminal: `Completed terminal${suffix}`,
    http: `Completed HTTP${suffix}`,
    read: `Completed reads${suffix}`,
    write: `Completed edits${suffix}`,
    tool: `Completed tools${suffix}`,
  };
  const successCount = Number(stats.successCount) || 0;
  const failureCount = Number(stats.failureCount) || 0;
  const base = labels[category] || labels.tool;
  if (failureCount > 0) {
    return `${base} · ${successCount} ok · ${failureCount} failed`;
  }
  return `${base} · ${successCount} ok`;
}

function printToolEvent(toolName, args, summary, options = {}) {
  const color = options.color || getToolDisplayColor(toolName);
  const title = formatToolTitle(toolName, args);
  const category = getToolDisplayCategory(toolName);
  const previewLines = Array.isArray(options.previewLines) ? options.previewLines.filter(Boolean) : [];
  stdout.write(`${paint(stdout, category.toUpperCase(), color, "bold")} ${paint(stdout, title, "bold")}\n`);
  if (summary) {
    stdout.write(`${paint(stdout, `  ${summary}`, "dim")}\n`);
  }
  for (const line of previewLines) {
    stdout.write(`${paint(stdout, `  ${line}`, "gray")}\n`);
  }
  stdout.write("\n");
}

function printPromptFrame(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const promptParts = [
    providerSelection.label,
    formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel),
    shortenSessionId(sessionState.sessionId),
    `${countPinnedPaths(sessionState.pinnedContext)} pinned`,
    `${checkpointSummary.count} checkpoints`,
    sessionState.handoffState?.draftSummary
      ? "handoff draft"
      : (sessionState.handoffState?.pendingSummary ? "handoff pending" : "handoff idle"),
  ];

  stdout.write(`${paint(stdout, promptParts.join(" · "), "dim")}\n`);
  stdout.write(`${paint(stdout, toolRuntime.workspaceRoot, "gray")} ${paint(stdout, "· /workspace to switch", "dim")}\n`);
}

function printBannerCompact(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const projectLabel = workspaceName(toolRuntime.workspaceRoot);
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const modelLabel = formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel);

  stdout.write(`${divider(stdout)}\n`);
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")}\n`);
  stdout.write(`${paint(stdout, `${projectLabel} · ${modelLabel}`, "bold")}\n`);
  stdout.write(`${paint(stdout, toolRuntime.workspaceRoot, "gray")}\n`);
  stdout.write(`${paint(stdout, "Type a task, or use /help for commands.", "dim")}\n`);
  stdout.write(`${divider(stdout)}\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "Ask for work in natural language.",
    "/status           Show bridge, browser binding, and local state",
    "/workspace        Show the current workspace",
    "/workspace <path> Switch workspace and continue with the same provider",
    "/reset            Reset the current terminal session binding",
    "/restart          Prepare to hand off into a fresh chat window",
    "/down-code        Close the current up-code session and bridge",
    "/exit             Exit the terminal session",
  ];
  const advancedLines = [
    "/diff [path]      Show the tracked local diff for this terminal session",
    "/uploaded <note>  Record what you manually uploaded in the web chat",
    "/pin <path>       Pin a file or folder into working context",
    "/pin diff         Pin the current diff summary",
    "/unpin ...        Remove pinned context",
    "/checkpoint       Create a local checkpoint",
    "/checkpoints      List checkpoints",
    "/undo ...         Restore a checkpoint",
    "/restart confirm  Restart with the handoff summary",
    "/restart plain    Restart without the handoff summary",
    "/expand ...       Expand a collapsed code block",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printPinnedContextSummary(pinnedContext) {
  const pinnedPaths = Array.isArray(pinnedContext?.paths) ? pinnedContext.paths : [];
  printSectionHeader("pin");
  stdout.write(`${paint(stdout, `  paths: ${pinnedPaths.length > 0 ? pinnedPaths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `  diff: ${pinnedContext?.includeDiff ? "included" : "not included"}`, "dim")}\n\n`);
}

function printHandoffPreview(summary) {
  printSectionHeader("restart");
  stdout.write(`${paint(stdout, "A handoff summary is ready for the next chat window.", "dim")}\n`);
  stdout.write(`${paint(stdout, "Preview:", "dim")}\n`);
  stdout.write(`${indentBlock(summary)}\n\n`);
  stdout.write(`${paint(stdout, "/restart confirm", "cyan")} restart with this summary\n`);
  stdout.write(`${paint(stdout, "/restart plain", "cyan")} restart without this summary\n\n`);
}

function printAssistantResponse(content, bridgeState, renderState = createRenderState()) {
  const trimmed = String(content || "").trim() || "(No response content)";
  renderState.lastCollapsedBlocks = [];
  stdout.write(`${paint(stdout, "●", "bold", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
  const writer = createIndentedWriter(stdout);
  let remaining = trimmed;

  while (remaining.length > 0) {
    const fenceIndex = remaining.indexOf("```");
    if (fenceIndex === -1) {
      writer.write(remaining);
      break;
    }

    if (fenceIndex > 0) {
      writer.write(remaining.slice(0, fenceIndex));
    }

    const codeRegion = remaining.slice(fenceIndex);
    const closingFenceIndex = findClosingCodeFenceIndex(codeRegion);
    if (closingFenceIndex === -1) {
      writer.write(codeRegion);
      break;
    }

    renderCollapsedCodeBlock(writer, renderState, codeRegion.slice(0, closingFenceIndex + 3));
    remaining = codeRegion.slice(closingFenceIndex + 3);
  }

  stdout.write("\n\n");
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(providerSelection, getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)");
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${sessionId}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${providerSelection.label} · ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} client(s)`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page state ${pageContext ? (pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`) : "unknown"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    uploaded ${manualContext?.uploadedNote || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local State", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

function formatToolCategoryLabel(category) {
  const labels = {
    terminal: "Bash",
    http: "Web",
    read: "Read",
    write: "Edit",
    tool: "Tool",
  };
  return labels[category] || "Tool";
}

function formatToolSummary(toolName, result) {
  switch (toolName) {
    case "pwd":
      return result?.workspaceRoot || "Workspace ready";
    case "list_files":
      return `${result?.entries?.length || 0} item(s) in ${result?.path || "."}${result?.truncated ? " · truncated" : ""}`;
    case "repository_map":
      return `${result?.fileCount || 0} file(s) mapped${result?.truncated ? " · truncated" : ""}`;
    case "find_symbol":
      return `${(result?.results || []).length} symbol match(es)${result?.truncated ? " · truncated" : ""}`;
    case "find_references":
      return `${(result?.results || []).length} reference(s)${result?.truncated ? " · truncated" : ""}`;
    case "related_files":
      return `${result?.importCount || 0} related file(s)`;
    case "session_diff":
      return `${result?.summary?.changeCount || 0} change(s) across ${result?.summary?.changedFiles || 0} file(s)`;
    case "refactor_summary":
      return `${result?.changeCount || 0} change(s) across ${result?.changedFiles || 0} file(s)`;
    case "find_files":
      return `${(result?.results || []).length} file(s) found${result?.truncated ? " · truncated" : ""}`;
    case "search_text": {
      const files = new Set((result?.results || []).map((item) => item.path)).size;
      return `${(result?.results || []).length} match(es) in ${files} file(s)${result?.truncated ? " · truncated" : ""}`;
    }
    case "read_many_files":
      return `${result?.files?.length || 0} file(s) read${result?.truncated ? " · truncated" : ""}`;
    case "outline_file":
      return `${result?.symbolCount || 0} symbol(s) in ${result?.path || "file"}`;
    case "read_symbol":
      return `Read ${result?.symbol || "symbol"} from ${result?.path || "file"}`;
    case "read_symbol_context":
      return `Context for ${result?.symbol || "symbol"} from ${result?.path || "file"}`;
    case "read_file":
      return `${result?.totalLines || summarizeLineCount(result?.content)} line(s) from ${result?.path || "file"}${result?.truncated ? " · truncated" : ""}`;
    case "read_file_range":
      return `${summarizeLineCount(result?.content)} line(s) from ${result?.path || "file"}:${result?.startLine || 1}-${result?.endLine || summarizeLineCount(result?.content)}`;
    case "replace_range_in_file":
      return `Updated lines ${result?.startLine || "?"}-${result?.endLine || "?"} in ${result?.path || "file"}`;
    case "replace_symbol_in_file":
      return `Updated ${result?.symbol || "symbol"} in ${result?.path || "file"}`;
    case "rename_symbol_in_file":
      return `Renamed ${result?.oldName || "?"} -> ${result?.newName || "?"} in ${result?.path || "file"}`;
    case "rename_symbol_references":
      return `Renamed ${result?.oldName || "?"} -> ${result?.newName || "?"} across ${result?.changedFiles || 0} file(s)`;
    case "insert_relative_to_symbol":
      return `Inserted ${result?.insertedLines || 0} line(s) near ${result?.symbol || "symbol"} in ${result?.path || "file"}`;
    case "insert_in_file":
      return `Inserted ${result?.insertedLines || 0} line(s) in ${result?.path || "file"}`;
    case "write_file":
      return `Wrote ${result?.path || "file"}`;
    case "replace_in_file":
      return `${result?.replacements || 0} replacement(s) in ${result?.path || "file"}`;
    case "apply_patch":
      return `Applied ${result?.patchesApplied || 0} patch(es) in ${result?.path || "file"}`;
    case "make_dir":
      return `Created ${result?.path || "directory"}`;
    case "move_path":
      return `Moved ${result?.from || "?"} -> ${result?.to || "?"}`;
    case "delete_path":
      return `Deleted ${result?.path || "path"}`;
    case "run_command":
      return summarizeCommand(result);
    case "http_request":
      return `${result?.status || "?"} ${result?.method || "GET"} ${collapseDisplayText(result?.url || "?", 56)}`;
    default:
      return "Finished";
  }
}

function formatModelDisplay(providerSelection, activeModelLabel = null) {
  if (activeModelLabel) {
    return activeModelLabel;
  }
  return providerSelection?.label || providerSelection?.modelId || DEFAULT_MODEL;
}

function printSectionHeader(name) {
  stdout.write(`${paint(stdout, formatSectionTitle(name), "bold", "cyan")}\n`);
}

function printThoughtDuration(ms) {
  stdout.write(`${paint(stdout, `completed in ${formatDuration(ms)}`, "dim")}\n`);
}

function formatToolBatchLabel(toolCalls = []) {
  const count = Array.isArray(toolCalls) ? toolCalls.length : 0;
  if (count <= 1) {
    return "Using 1 tool";
  }
  return `Using ${count} tools`;
}

function formatToolBatchDoneLabel(toolCalls = [], stats = {}) {
  const successCount = Number(stats.successCount) || 0;
  const failureCount = Number(stats.failureCount) || 0;
  if (failureCount > 0) {
    return `Tools finished · ${successCount} ok · ${failureCount} failed`;
  }
  return `Tools finished · ${successCount} ok`;
}

function printToolEvent(toolName, args, summary, options = {}) {
  const color = options.color || getToolDisplayColor(toolName);
  const title = formatToolTitle(toolName, args);
  const category = getToolDisplayCategory(toolName);
  const previewLines = Array.isArray(options.previewLines) ? options.previewLines.filter(Boolean) : [];
  stdout.write(`${paint(stdout, formatToolCategoryLabel(category), color, "bold")} ${paint(stdout, title, "bold")}\n`);
  if (summary) {
    stdout.write(`${paint(stdout, `  ${summary}`, "dim")}\n`);
  }
  for (const line of previewLines) {
    stdout.write(`${paint(stdout, `  | ${line}`, "gray")}\n`);
  }
  stdout.write("\n");
}

function printPromptFrame(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const workspaceLabel = workspaceName(toolRuntime.workspaceRoot);
  const pinnedCount = countPinnedPaths(sessionState.pinnedContext);
  const promptParts = [
    formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel),
    workspaceLabel,
  ];

  if (pinnedCount > 0 || sessionState.pinnedContext?.includeDiff) {
    promptParts.push(`${pinnedCount} pinned${sessionState.pinnedContext?.includeDiff ? " + diff" : ""}`);
  }
  if (checkpointSummary.count > 0) {
    promptParts.push(`${checkpointSummary.count} checkpoints`);
  }
  if (sessionState.handoffState?.draftSummary) {
    promptParts.push("handoff draft");
  } else if (sessionState.handoffState?.pendingSummary) {
    promptParts.push("handoff pending");
  }

  stdout.write(`${paint(stdout, promptParts.join(" · "), "dim")}\n`);
}

function printBannerCompact(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const projectLabel = workspaceName(toolRuntime.workspaceRoot);
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const modelLabel = formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel);

  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")}\n`);
  stdout.write(`${paint(stdout, `${modelLabel} in ${projectLabel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, "/help for commands · /status for details · /workspace to switch", "dim")}\n\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "Ask for work in natural language.",
    "/status           Show bridge, browser binding, and local state",
    "/workspace        Show the current workspace",
    "/workspace <path> Switch workspace and continue with the same provider",
    "/reset            Reset the current terminal session binding",
    "/restart          Prepare to hand off into a fresh chat window",
    "/down-code        Close the current up-code session and bridge",
    "/exit             Exit the terminal session",
  ];
  const advancedLines = [
    "/diff [path]      Show the tracked local diff for this terminal session",
    "/uploaded <note>  Record what you manually uploaded in the web chat",
    "/pin <path>       Pin a file or folder into working context",
    "/pin diff         Pin the current diff summary",
    "/unpin ...        Remove pinned context",
    "/checkpoint       Create a local checkpoint",
    "/checkpoints      List checkpoints",
    "/undo ...         Restore a checkpoint",
    "/restart confirm  Restart with the handoff summary",
    "/restart plain    Restart without the handoff summary",
    "/expand ...       Expand a collapsed code block",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printPinnedContextSummary(pinnedContext) {
  const pinnedPaths = Array.isArray(pinnedContext?.paths) ? pinnedContext.paths : [];
  printSectionHeader("pin");
  stdout.write(`${paint(stdout, `  paths ${pinnedPaths.length > 0 ? pinnedPaths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `  diff ${pinnedContext?.includeDiff ? "included" : "not included"}`, "dim")}\n\n`);
}

function printHandoffPreview(summary) {
  printSectionHeader("restart");
  stdout.write(`${paint(stdout, "A handoff summary is ready for the next chat window.", "dim")}\n`);
  stdout.write(`${paint(stdout, "Preview:", "dim")}\n`);
  stdout.write(`${indentBlock(summary)}\n\n`);
  stdout.write(`${paint(stdout, "/restart confirm", "cyan")} restart with this summary\n`);
  stdout.write(`${paint(stdout, "/restart plain", "cyan")} restart without this summary\n\n`);
}

function printAssistantResponse(content, bridgeState, renderState = createRenderState()) {
  const trimmed = String(content || "").trim() || "(No response content)";
  renderState.lastCollapsedBlocks = [];
  stdout.write(`${paint(stdout, "●", "bold", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
  const writer = createIndentedWriter(stdout);
  let remaining = trimmed;

  while (remaining.length > 0) {
    const fenceIndex = remaining.indexOf("```");
    if (fenceIndex === -1) {
      writer.write(remaining);
      break;
    }

    if (fenceIndex > 0) {
      writer.write(remaining.slice(0, fenceIndex));
    }

    const codeRegion = remaining.slice(fenceIndex);
    const closingFenceIndex = findClosingCodeFenceIndex(codeRegion);
    if (closingFenceIndex === -1) {
      writer.write(codeRegion);
      break;
    }

    renderCollapsedCodeBlock(writer, renderState, codeRegion.slice(0, closingFenceIndex + 3));
    remaining = codeRegion.slice(closingFenceIndex + 3);
  }

  stdout.write("\n\n");
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    workspace ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    session ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} client(s)`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page state ${pageContext ? (pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`) : "unknown"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    uploaded ${manualContext?.uploadedNote || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local State", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

function formatModelDisplay(providerSelection, activeModelLabel = null) {
  if (activeModelLabel) {
    return activeModelLabel;
  }
  return providerSelection?.label || providerSelection?.modelId || DEFAULT_MODEL;
}

function formatToolCategoryLabel(category) {
  const labels = {
    terminal: "Bash",
    http: "Web",
    read: "Read",
    write: "Edit",
    tool: "Tool",
  };
  return labels[category] || "Tool";
}

function formatToolTitle(toolName, args = {}) {
  switch (toolName) {
    case "pwd":
      return "workspace";
    case "list_files":
      return collapseDisplayText(args.path || args.dir || ".", 64);
    case "repository_map":
      return `repo map ${collapseDisplayText(args.path || args.dir || ".", 48)}`;
    case "find_symbol":
      return collapseDisplayText(args.symbol || args.name || args.query || "symbol", 56);
    case "find_references":
      return `${collapseDisplayText(args.symbol || args.name || args.query || "symbol", 44)} references`;
    case "related_files":
      return collapseDisplayText(args.path || args.file || "file", 56);
    case "session_diff":
      return collapseDisplayText(args.path || args.file || ".", 64);
    case "refactor_summary":
      return `summary ${collapseDisplayText(args.path || args.file || ".", 48)}`;
    case "find_files":
      return collapseDisplayText(args.pattern ?? args.query ?? args.text ?? args.name ?? "pattern", 56);
    case "search_text":
      return collapseDisplayText(args.pattern ?? args.query ?? args.text ?? "query", 56);
    case "read_many_files":
      return `${Array.isArray(args.paths) ? args.paths.length : (Array.isArray(args.files) ? args.files.length : 0)} files`;
    case "outline_file":
      return collapseDisplayText(args.path || args.file || "file", 64);
    case "read_symbol":
      return collapseDisplayText(args.symbol || args.name || "symbol", 48);
    case "read_symbol_context":
      return `${collapseDisplayText(args.symbol || args.name || "symbol", 40)} context`;
    case "read_file":
      return collapseDisplayText(args.path || args.file || "?", 68);
    case "read_file_range":
      return `${collapseDisplayText(args.path || args.file || "?", 52)}:${args.startLine || args.start || 1}-${args.endLine || args.end || ((args.startLine || args.start || 1) + DEFAULT_READ_FILE_RANGE_LINES - 1)}`;
    case "replace_range_in_file":
      return `${collapseDisplayText(args.path || args.file || "file", 44)}:${args.startLine || args.start || "?"}-${args.endLine || args.end || "?"}`;
    case "replace_symbol_in_file":
      return `${collapseDisplayText(args.path || args.file || "file", 36)} · ${collapseDisplayText(args.symbol || args.name || "symbol", 24)}`;
    case "rename_symbol_in_file":
      return `${collapseDisplayText(args.oldName || args.symbol || args.name || "symbol", 24)} -> ${collapseDisplayText(args.newName || args.to || "symbol", 24)}`;
    case "rename_symbol_references":
      return `${collapseDisplayText(args.oldName || args.symbol || args.name || "symbol", 20)} -> ${collapseDisplayText(args.newName || args.to || "symbol", 20)}`;
    case "insert_relative_to_symbol":
      return `${collapseDisplayText(args.path || args.file || "file", 36)} · ${collapseDisplayText(args.symbol || args.name || "symbol", 24)}`;
    case "insert_in_file":
      return collapseDisplayText(args.path || args.file || "file", 56);
    case "write_file":
      return collapseDisplayText(args.path || args.file || "file", 56);
    case "replace_in_file":
      return collapseDisplayText(args.path || args.file || "file", 56);
    case "apply_patch":
      return collapseDisplayText(args.path || args.file || "workspace", 48);
    case "make_dir":
      return collapseDisplayText(args.path || args.dir || "directory", 56);
    case "move_path":
      return `${collapseDisplayText(args.from || args.source || "path", 28)} -> ${collapseDisplayText(args.to || args.destination || "path", 28)}`;
    case "delete_path":
      return collapseDisplayText(args.path || args.file || args.dir || "path", 56);
    case "run_command":
      return collapseDisplayText(args.command || args.cmd || args.script || "command", 88);
    case "http_request":
      return `${String(args.method || "GET").toUpperCase()} ${collapseDisplayText(args.url || args.uri || "?", 72)}`;
    default:
      return collapseDisplayText(toolName, 56);
  }
}

function summarizeCommand(result) {
  const stdoutLines = String(result?.stdout || "").trim() ? String(result.stdout).trim().split("\n").length : 0;
  const stderrLines = String(result?.stderr || "").trim() ? String(result.stderr).trim().split("\n").length : 0;
  const pieces = [`Exit ${result?.code ?? 0}`];
  if (stdoutLines > 0) {
    pieces.push(`stdout ${stdoutLines} line(s)`);
  }
  if (stderrLines > 0) {
    pieces.push(`stderr ${stderrLines} line(s)`);
  }
  return pieces.join(" · ");
}

function buildToolPreviewLines(toolName, result) {
  if (!result || typeof result !== "object" || result.error) {
    return [];
  }

  if (toolName === "run_command") {
    const preferredOutput = Number(result.code) === 0
      ? (result.stdout || result.stderr || "")
      : (result.stderr || result.stdout || "");
    const outputLabel = Number(result.code) === 0 ? "stdout" : "stderr";
    return buildPreviewLines(preferredOutput, { maxLines: 6 })
      .map((line) => `${outputLabel}: ${line}`);
  }

  if (toolName === "http_request") {
    return buildPreviewLines(result.body || "", { maxLines: 4 })
      .map((line) => `body: ${line}`);
  }

  return [];
}

function printSectionHeader(name) {
  stdout.write(`${paint(stdout, formatSectionTitle(name), "bold", "cyan")}\n`);
}

function printThoughtDuration(ms) {
  stdout.write(`${paint(stdout, `completed in ${formatDuration(ms)}`, "dim")}\n`);
}

function formatToolBatchLabel(toolCalls = []) {
  const count = Array.isArray(toolCalls) ? toolCalls.length : 0;
  if (count === 1) {
    return `Using ${formatToolCategoryLabel(getToolDisplayCategory(toolCalls[0]?.tool))}`;
  }
  return `Using ${Math.max(1, count)} tools`;
}

function formatToolBatchDoneLabel(toolCalls = [], stats = {}) {
  const successCount = Number(stats.successCount) || 0;
  const failureCount = Number(stats.failureCount) || 0;
  if (failureCount > 0) {
    return `Tools finished · ${successCount} ok · ${failureCount} failed`;
  }
  return `Tools finished · ${successCount} ok`;
}

function printToolEvent(toolName, args, summary, options = {}) {
  const color = options.color || getToolDisplayColor(toolName);
  const title = formatToolTitle(toolName, args);
  const category = formatToolCategoryLabel(getToolDisplayCategory(toolName));
  const previewLines = Array.isArray(options.previewLines) ? options.previewLines.filter(Boolean) : [];

  stdout.write(`${paint(stdout, category, color, "bold")} ${paint(stdout, title, "bold")}\n`);
  if (summary) {
    stdout.write(`${paint(stdout, `  ${summary}`, "dim")}\n`);
  }
  for (const line of previewLines) {
    stdout.write(`${paint(stdout, `  ${line}`, "gray")}\n`);
  }
  stdout.write("\n");
}

function printPromptFrame(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const pinnedCount = countPinnedPaths(sessionState.pinnedContext);
  const promptParts = [
    formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel),
    workspaceName(toolRuntime.workspaceRoot),
  ];

  if (pinnedCount > 0 || sessionState.pinnedContext?.includeDiff) {
    promptParts.push(`${pinnedCount} pinned${sessionState.pinnedContext?.includeDiff ? " + diff" : ""}`);
  }
  if (checkpointSummary.count > 0) {
    promptParts.push(`${checkpointSummary.count} checkpoints`);
  }
  if (sessionState.handoffState?.draftSummary) {
    promptParts.push("handoff draft");
  } else if (sessionState.handoffState?.pendingSummary) {
    promptParts.push("handoff pending");
  }
  if (sessionState.bridgeState.manualRecovery) {
    promptParts.push("manual recovery");
  }

  stdout.write(`${paint(stdout, promptParts.join(" · "), "dim")}\n`);
}

function printBannerCompact(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const projectLabel = workspaceName(toolRuntime.workspaceRoot);
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const modelLabel = formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel);

  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")}\n`);
  stdout.write(`${paint(stdout, `${modelLabel} · ${projectLabel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, "/help · /status · /workspace", "dim")}\n\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "Ask for work in natural language.",
    "/status           session, browser, and local state",
    "/workspace [path] show or switch workspace",
    "/reset            reset this browser binding",
    "/restart          prepare a fresh chat handoff",
    "/down-code        close this up-code session",
    "/exit             exit the terminal",
    "/help advanced    more session controls",
  ];
  const advancedLines = [
    "/diff [path]      current local diff",
    "/uploaded <note>  note what you uploaded in the browser",
    "/pin <path>       pin a file or folder",
    "/pin diff         pin the current diff summary",
    "/unpin ...        clear pinned context",
    "/checkpoint       save a checkpoint",
    "/checkpoints      list checkpoints",
    "/undo ...         restore a checkpoint",
    "/restart confirm  restart with the handoff summary",
    "/restart plain    restart without the handoff summary",
    "/expand ...       expand a collapsed code block",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printPinnedContextSummary(pinnedContext) {
  const pinnedPaths = Array.isArray(pinnedContext?.paths) ? pinnedContext.paths : [];
  printSectionHeader("pin");
  stdout.write(`${paint(stdout, `  paths ${pinnedPaths.length > 0 ? pinnedPaths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `  diff ${pinnedContext?.includeDiff ? "on" : "off"}`, "dim")}\n\n`);
}

function printHandoffPreview(summary) {
  printSectionHeader("restart");
  stdout.write(`${paint(stdout, "Handoff summary ready for the next chat.", "dim")}\n`);
  stdout.write(`${paint(stdout, "Preview", "dim")}\n`);
  stdout.write(`${indentBlock(summary)}\n\n`);
  stdout.write(`${paint(stdout, "/restart confirm", "cyan")} continue with this summary\n`);
  stdout.write(`${paint(stdout, "/restart plain", "cyan")} continue without this summary\n\n`);
}

function printExpandedBlocks(renderState, selection = "all") {
  const blocks = Array.isArray(renderState?.lastCollapsedBlocks) ? renderState.lastCollapsedBlocks : [];
  if (blocks.length === 0) {
    printSectionLines("expand", [
      "No collapsed code blocks from the last reply.",
    ]);
    return;
  }

  let selectedBlocks;
  if (selection === "all") {
    selectedBlocks = blocks;
  } else if (selection === "last") {
    selectedBlocks = [blocks[blocks.length - 1]];
  } else {
    const targetId = Number(selection);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      printSectionLines("error", [
        "Use /expand, /expand all, /expand last, or /expand <number>.",
      ], { bodyStyle: "red" });
      return;
    }

    selectedBlocks = blocks.filter((block) => block.id === targetId);
    if (selectedBlocks.length === 0) {
      printSectionLines("error", [
        `Code block #${targetId} is not available.`,
      ], { bodyStyle: "red" });
      return;
    }
  }

  printSectionHeader("expand");
  for (const block of selectedBlocks) {
    const label = `code block #${block.id} · ${block.lineCount} lines${block.language ? ` · ${block.language}` : ""}`;
    stdout.write(`${paint(stdout, `  ${label}`, "dim")}\n`);
    stdout.write(`${indentBlock(block.content)}\n\n`);
  }
}

function printAssistantResponse(content, bridgeState, renderState = createRenderState()) {
  const trimmed = String(content || "").trim() || "(No response content)";
  renderState.lastCollapsedBlocks = [];
  stdout.write(`${paint(stdout, "●", "bold", "magenta")} ${paint(stdout, formatModelDisplay(bridgeState.providerSelection, bridgeState.lastKnownModelLabel), "bold")}\n`);
  const writer = createIndentedWriter(stdout);
  let remaining = trimmed;

  while (remaining.length > 0) {
    const fenceIndex = remaining.indexOf("```");
    if (fenceIndex === -1) {
      writer.write(remaining);
      break;
    }

    if (fenceIndex > 0) {
      writer.write(remaining.slice(0, fenceIndex));
    }

    const codeRegion = remaining.slice(fenceIndex);
    const closingFenceIndex = findClosingCodeFenceIndex(codeRegion);
    if (closingFenceIndex === -1) {
      writer.write(codeRegion);
      break;
    }

    renderCollapsedCodeBlock(writer, renderState, codeRegion.slice(0, closingFenceIndex + 3));
    remaining = codeRegion.slice(closingFenceIndex + 3);
  }

  stdout.write("\n\n");
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} clients`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  if (pageContext) {
    stdout.write(`${paint(stdout, `    page state ${pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "gray")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    uploaded ${manualContext?.uploadedNote || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

async function main(options = {}) {
  const initialWorkspaceRoot = path.resolve(options.workspaceRoot || process.argv[2] || process.cwd());
  const providerSelection = createProviderSelection(
    options.providerSelection?.providerId
      || resolveProviderIdFromModelId(options.providerSelection?.modelId || "")
      || resolveProviderIdFromModelId(DEFAULT_MODEL)
      || DEFAULT_PROVIDER_ID
  );
  let sessionState = createSessionState(
    initialWorkspaceRoot,
    {
      providerSelection,
      lastKnownModelLabel: getProviderLiveSnapshot(options.initialBridgeStatus, providerSelection.providerId) || null,
    }
  );

  const rl = readline.createInterface({ input: stdin, output: stdout });
  if (!options.suppressBanner) {
    printBannerCompact(sessionState);
  }

  while (true) {
    printPromptFrame(sessionState);

    let input;
    try {
      input = (await rl.question(`${paint(stdout, ">", "bold", "cyan")} `)).trim();
    } catch (error) {
      if (error?.code === "ERR_USE_AFTER_CLOSE") {
        break;
      }
      throw error;
    }

    if (!input) {
      continue;
    }

    if (input === "/exit") {
      break;
    }

    const commandResult = await tryHandleStyledCommand(input, sessionState);
    sessionState = commandResult.sessionState || sessionState;
    if (commandResult.handled) {
      if (commandResult.shouldExit) {
        break;
      }
      continue;
    }
    const outboundInput = typeof commandResult.rewrittenInput === "string"
      ? commandResult.rewrittenInput
      : input;
    const useFullRemotePrompt = commandResult.useFullRemotePrompt === true;

    if (sessionState.handoffState?.draftSummary) {
      printSectionLines("restart", [
        "A handoff draft is waiting for confirmation.",
        "Run /restart confirm or /restart plain before sending a new prompt.",
      ], { detailStart: 1 });
      continue;
    }

    if (sessionState.bridgeState.manualRecovery) {
      printSectionLines("info", [
        "This session is waiting for manual recovery in the browser.",
        sessionState.bridgeState.manualRecovery.hint,
        "Run /reset after the browser is back in a healthy state.",
      ], { detailStart: 1 });
      continue;
    }

    sessionState.messages.push({ role: "user", content: input });

    try {
      await runAgentTurn({
        messages: sessionState.messages,
        toolRuntime: sessionState.toolRuntime,
        sessionId: sessionState.sessionId,
        bridgeState: sessionState.bridgeState,
        remoteSystemPrompt: sessionState.remoteSystemPrompt,
        handoffState: {
          ...sessionState.handoffState,
          manualContext: sessionState.manualContext,
        },
        pinnedContext: sessionState.pinnedContext,
        renderState: sessionState.renderState,
      });
    } catch (error) {
      if (error instanceof AgentTurnHaltError) {
        if (error.manualRecovery) {
          sessionState.bridgeState.manualRecovery = {
            code: error.recoveryCode || "manual_recovery_required",
            hint: error.recoveryHint || "Restore the browser to a healthy state first, then run /reset.",
          };
        }

        const lines = [error.message];
        if (error.recoveryHint) {
          lines.push(error.recoveryHint);
        }
        printSectionLines("error", lines, { bodyStyle: "red", detailStart: error.recoveryHint ? 1 : lines.length });
        continue;
      }

      printSectionLines("error", [error.message], { bodyStyle: "red" });
      sessionState.messages.push({
        role: "assistant",
        content: `Error while contacting bridge: ${error.message}`,
      });
    }
  }

  rl.close();
}

function summarizeCommand(result) {
  const stdoutLines = String(result?.stdout || "").trim() ? String(result.stdout).trim().split("\n").length : 0;
  const stderrLines = String(result?.stderr || "").trim() ? String(result.stderr).trim().split("\n").length : 0;
  const pieces = [`Exit ${result?.code ?? 0}`];
  if (stdoutLines > 0) {
    pieces.push(`stdout ${stdoutLines} line${stdoutLines === 1 ? "" : "s"}`);
  }
  if (stderrLines > 0) {
    pieces.push(`stderr ${stderrLines} line${stderrLines === 1 ? "" : "s"}`);
  }
  return pieces.join(" · ");
}

function formatToolSummary(toolName, result) {
  switch (toolName) {
    case "pwd":
      return result?.workspaceRoot || "Ready";
    case "list_files":
      return `${result?.entries?.length || 0} entries${result?.truncated ? " · truncated" : ""}`;
    case "repository_map":
      return `${result?.fileCount || 0} files${result?.truncated ? " · truncated" : ""}`;
    case "find_symbol":
      return `${(result?.results || []).length} matches${result?.truncated ? " · truncated" : ""}`;
    case "find_references":
      return `${(result?.results || []).length} references${result?.truncated ? " · truncated" : ""}`;
    case "related_files":
      return `${result?.importCount || 0} related files`;
    case "session_diff":
      return `${result?.summary?.changeCount || 0} changes in ${result?.summary?.changedFiles || 0} files`;
    case "refactor_summary":
      return `${result?.changeCount || 0} changes in ${result?.changedFiles || 0} files`;
    case "find_files":
      return `${(result?.results || []).length} files${result?.truncated ? " · truncated" : ""}`;
    case "search_text": {
      const files = new Set((result?.results || []).map((item) => item.path)).size;
      return `${(result?.results || []).length} matches in ${files} files${result?.truncated ? " · truncated" : ""}`;
    }
    case "read_many_files":
      return `${result?.files?.length || 0} files${result?.truncated ? " · truncated" : ""}`;
    case "outline_file":
      return `${result?.symbolCount || 0} symbols`;
    case "read_symbol":
      return result?.path || "Read";
    case "read_symbol_context":
      return result?.path || "Context ready";
    case "read_file":
      return `${result?.totalLines || summarizeLineCount(result?.content)} lines${result?.truncated ? " · truncated" : ""}`;
    case "read_file_range":
      return `${summarizeLineCount(result?.content)} lines`;
    case "replace_range_in_file":
      return `Updated lines ${result?.startLine || "?"}-${result?.endLine || "?"}`;
    case "replace_symbol_in_file":
      return `Updated ${result?.symbol || "symbol"}`;
    case "rename_symbol_in_file":
      return `${result?.oldName || "?"} -> ${result?.newName || "?"}`;
    case "rename_symbol_references":
      return `${result?.oldName || "?"} -> ${result?.newName || "?"} in ${result?.changedFiles || 0} files`;
    case "insert_relative_to_symbol":
      return `${result?.insertedLines || 0} lines inserted`;
    case "insert_in_file":
      return `${result?.insertedLines || 0} lines inserted`;
    case "write_file":
      return "Saved";
    case "replace_in_file":
      return `${result?.replacements || 0} replacements`;
    case "apply_patch":
      return `${result?.patchesApplied || 0} patches`;
    case "make_dir":
      return "Created";
    case "move_path":
      return "Moved";
    case "delete_path":
      return "Deleted";
    case "run_command":
      return summarizeCommand(result);
    case "http_request":
      return `${result?.status || "?"} ${result?.method || "GET"} ${collapseDisplayText(result?.url || "?", 56)}`;
    default:
      return "Finished";
  }
}

function formatToolBatchDoneLabel(toolCalls = [], stats = {}) {
  const failureCount = Number(stats.failureCount) || 0;
  if (failureCount > 0) {
    return `Done · ${failureCount} failed`;
  }
  return "Done";
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
};

function printPromptFrame(sessionState) {
  const toolRuntime = sessionState.toolRuntime;
  const providerSelection = sessionState.bridgeState.providerSelection || getDefaultProviderSelection();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const pinnedCount = countPinnedPaths(sessionState.pinnedContext);
  const promptParts = [
    formatModelDisplay(providerSelection, sessionState.bridgeState.lastKnownModelLabel),
    workspaceName(toolRuntime.workspaceRoot),
  ];

  if (pinnedCount > 0 || sessionState.pinnedContext?.includeDiff) {
    promptParts.push(`${pinnedCount} pinned${sessionState.pinnedContext?.includeDiff ? " + diff" : ""}`);
  }
  if (checkpointSummary.count > 0) {
    promptParts.push(`${checkpointSummary.count} checkpoints`);
  }
  if (sessionState.handoffState?.draftSummary) {
    promptParts.push("handoff draft");
  } else if (sessionState.handoffState?.pendingSummary) {
    promptParts.push("handoff pending");
  }
  if (sessionState.bridgeState.manualRecovery) {
    promptParts.push("manual recovery");
  }

  stdout.write(`${paint(stdout, promptParts.join(" · "), "dim")}\n`);
}

function printHelpMenu(mode = "basic") {
  printSectionHeader("help");
  const lines = [
    "直接用自然语言描述你的需求。",
    "普通消息不会自动携带完整远端提示词。",
    "/prompt 你的问题  这一轮额外带完整远端提示词发送",
    "/status           查看当前会话、浏览器和本地状态",
    "/workspace [path] 查看或切换工作区",
    "/reset            重置当前浏览器绑定",
    "/restart          准备一份新的会话交接摘要",
    "/down-code        关闭当前 up-code 会话",
    "/exit             退出终端",
    "/help advanced    查看更多会话控制命令",
  ];
  const advancedLines = [
    "/diff [path]      查看当前本地 diff",
    "/pin <path>       固定一个文件或目录上下文",
    "/pin diff         固定当前 diff 摘要",
    "/unpin ...        清空固定上下文",
    "/checkpoint       保存一个检查点",
    "/checkpoints      查看检查点列表",
    "/undo ...         恢复到某个检查点",
    "/restart confirm  带交接摘要重启会话",
    "/restart plain    不带交接摘要直接重启",
    "/expand ...       展开被折叠的代码块",
  ];

  for (const line of lines) {
    stdout.write(`${paint(stdout, `  ${line}`, line.trim().startsWith("/") ? "cyan" : "dim")}\n`);
  }
  if (mode === "advanced") {
    stdout.write(`\n`);
    stdout.write(`${paint(stdout, "Advanced", "bold")}\n`);
    for (const line of advancedLines) {
      stdout.write(`${paint(stdout, `  ${line}`, "cyan")}\n`);
    }
  }
  stdout.write(`\n`);
}

function printStatus(toolRuntime, bridgeStatus, sessionId, bridgeState, handoffState, manualContext, pinnedContext) {
  const localChanges = toolRuntime.getChangeSummary();
  const checkpointSummary = toolRuntime.getCheckpointSummary();
  const providerSelection = bridgeState.providerSelection || getDefaultProviderSelection();
  const sessionStatus = findCurrentSessionStatus(bridgeStatus, sessionId);
  const pageContext = findCurrentPageContext(bridgeStatus, sessionStatus);
  const rateLimit = bridgeStatus?.runtime?.rateLimit || null;
  const clientCount = Number(bridgeStatus?.clients?.length || 0);
  const providerClientCount = getProviderClientCount(bridgeStatus, providerSelection.providerId);
  const activeModel = formatModelDisplay(
    providerSelection,
    getProviderLiveSnapshot(bridgeStatus, providerSelection.providerId) || bridgeState.lastKnownModelLabel || "(unknown)"
  );
  const templateLabel = describeProviderTemplate(bridgeStatus, providerSelection.providerId);

  printSectionHeader("status");
  stdout.write(`${paint(stdout, "  Session", "bold")}\n`);
  stdout.write(`${paint(stdout, `    ${activeModel}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${toolRuntime.workspaceRoot}`, "gray")}\n`);
  stdout.write(`${paint(stdout, `    ${shortenSessionId(sessionId)}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    browser ${providerClientCount > 0 ? "connected" : "not connected"} · ${providerClientCount}/${clientCount} clients`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Bridge", "bold")}\n`);
  stdout.write(`${paint(stdout, `    binding ${sessionStatus?.conversationId || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    page ${pageContext?.pageUrl || "unknown"}`, "dim")}\n`);
  if (pageContext) {
    stdout.write(`${paint(stdout, `    page state ${pageContext.isCleanDirect ? "clean" : `contaminated (${pageContext.contaminationReason || "unknown"})`}`, "dim")}\n`);
  }
  stdout.write(`${paint(stdout, `    template ${templateLabel}`, "dim")}\n`);
  if (rateLimit?.cooldownUntil) {
    stdout.write(`${paint(stdout, `    cooldown ${rateLimit.cooldownUntil} (${rateLimit.cooldownReason || "upstream_protection"})`, "yellow")}\n`);
  }
  stdout.write(`${paint(stdout, `    api ${DEFAULT_BASE_URL}`, "gray")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Context", "bold")}\n`);
  stdout.write(`${paint(stdout, `    handoff ${handoffState?.draftSummary ? "draft ready" : (handoffState?.pendingSummary ? "pending" : "idle")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    uploaded ${manualContext?.uploadedNote || "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    pinned ${Array.isArray(pinnedContext?.paths) && pinnedContext.paths.length > 0 ? pinnedContext.paths.join(", ") : "none"}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    diff pinned ${pinnedContext?.includeDiff ? "yes" : "no"}`, "dim")}\n`);
  stdout.write(`\n`);

  stdout.write(`${paint(stdout, "  Local", "bold")}\n`);
  stdout.write(`${paint(stdout, `    checkpoints ${checkpointSummary.count}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    changes ${localChanges.changedFiles} files · ${localChanges.changeCount} ops`, "dim")}\n`);
  if (localChanges.paths.length > 0) {
    stdout.write(`${paint(stdout, `    paths ${localChanges.paths.join(", ")}`, "gray")}\n`);
  }
  if (bridgeState.manualRecovery) {
    stdout.write(`${paint(stdout, `    recovery ${bridgeState.manualRecovery.code || "required"}`, "yellow")}\n`);
    stdout.write(`${paint(stdout, `    ${bridgeState.manualRecovery.hint}`, "yellow")}\n`);
  }
  stdout.write(`\n`);
}

async function main(options = {}) {
  const initialWorkspaceRoot = path.resolve(options.workspaceRoot || process.argv[2] || process.cwd());
  const providerSelection = createProviderSelection(
    options.providerSelection?.providerId
      || resolveProviderIdFromModelId(options.providerSelection?.modelId || "")
      || resolveProviderIdFromModelId(DEFAULT_MODEL)
      || DEFAULT_PROVIDER_ID
  );
  let sessionState = createSessionState(
    initialWorkspaceRoot,
    {
      providerSelection,
      lastKnownModelLabel: getProviderLiveSnapshot(options.initialBridgeStatus, providerSelection.providerId) || null,
    }
  );

  const rl = readline.createInterface({ input: stdin, output: stdout });
  if (!options.suppressBanner) {
    printBannerCompact(sessionState);
  }

  while (true) {
    printPromptFrame(sessionState);

    let input;
    try {
      input = (await rl.question(`${paint(stdout, ">", "bold", "cyan")} `)).trim();
    } catch (error) {
      if (error?.code === "ERR_USE_AFTER_CLOSE") {
        break;
      }
      throw error;
    }

    if (!input) {
      continue;
    }

    if (input === "/exit") {
      break;
    }

    const commandResult = await tryHandleStyledCommand(input, sessionState);
    sessionState = commandResult.sessionState || sessionState;
    if (commandResult.handled) {
      if (commandResult.shouldExit) {
        break;
      }
      continue;
    }

    const outboundInput = typeof commandResult.rewrittenInput === "string"
      ? commandResult.rewrittenInput
      : input;
    const useFullRemotePrompt = commandResult.useFullRemotePrompt === true;

    if (sessionState.handoffState?.draftSummary) {
      printSectionLines("restart", [
        "A handoff draft is waiting for confirmation.",
        "Run /restart confirm or /restart plain before sending a new prompt.",
      ], { detailStart: 1 });
      continue;
    }

    if (sessionState.bridgeState.manualRecovery) {
      printSectionLines("info", [
        "This session is waiting for manual recovery in the browser.",
        sessionState.bridgeState.manualRecovery.hint,
        "Run /reset after the browser is back in a healthy state.",
      ], { detailStart: 1 });
      continue;
    }

    sessionState.messages.push({ role: "user", content: outboundInput });
    const turnRemoteSystemPrompt = useFullRemotePrompt
      ? buildRemoteSystemPrompt(
        sessionState.toolRuntime.workspaceRoot,
        getExtraReadableRoots(sessionState.toolRuntime),
        sessionState.toolRuntime.toolSpecs
      )
      : null;
    const explicitPromptQuestion = useFullRemotePrompt
      ? formatUserMessageForBridgeV2(
        formatExplicitPromptQuestionForBridge(outboundInput),
        sessionState.toolRuntime.workspaceRoot
      )
      : null;

    try {
      await runAgentTurn({
        messages: sessionState.messages,
        toolRuntime: sessionState.toolRuntime,
        sessionId: sessionState.sessionId,
        bridgeState: sessionState.bridgeState,
        remoteSystemPrompt: turnRemoteSystemPrompt,
        explicitPromptQuestion,
        handoffState: {
          ...sessionState.handoffState,
          manualContext: sessionState.manualContext,
        },
        pinnedContext: sessionState.pinnedContext,
        renderState: sessionState.renderState,
      });
    } catch (error) {
      if (error instanceof AgentTurnHaltError) {
        if (error.manualRecovery) {
          sessionState.bridgeState.manualRecovery = {
            code: error.recoveryCode || "manual_recovery_required",
            hint: error.recoveryHint || "Restore the browser to a healthy state first, then run /reset.",
          };
        }

        const lines = [error.message];
        if (error.recoveryHint) {
          lines.push(error.recoveryHint);
        }
        printSectionLines("error", lines, { bodyStyle: "red", detailStart: error.recoveryHint ? 1 : lines.length });
        continue;
      }

      printSectionLines("error", [error.message], { bodyStyle: "red" });
      sessionState.messages.push({
        role: "assistant",
        content: `Error while contacting bridge: ${error.message}`,
      });
    }
  }

  rl.close();
}

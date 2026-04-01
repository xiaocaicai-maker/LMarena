#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const readline = require("readline");
const { stdin, stdout } = require("process");

const { DEFAULT_BASE_URL } = require("./openaiClient");
const { main: runAgent } = require("./agent");
const { badge, createSpinner, divider, paint } = require("./ui");
const {
  DEFAULT_PROVIDER_ID,
  PROVIDER_PRESETS,
  createProviderSelection,
  getProviderClientCount,
  getProviderLiveSnapshot,
  getProviderPreset,
  resolveProviderIdFromModelId,
} = require("./providerModes");

const projectRoot = path.resolve(__dirname, "..");
const serverOutLog = path.join(projectRoot, "server.out.log");
const serverErrLog = path.join(projectRoot, "server.err.log");

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getBridgePort() {
  try {
    return Number(new URL(DEFAULT_BASE_URL).port || 80);
  } catch {
    return 61011;
  }
}

async function runPowerShell(command) {
  return await new Promise((resolve, reject) => {
    const child = spawn("powershell", ["-NoProfile", "-Command", command], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdoutText = "";
    let stderrText = "";

    child.stdout.on("data", (chunk) => {
      stdoutText += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderrText += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout: stdoutText, stderr: stderrText });
        return;
      }
      reject(new Error(stderrText.trim() || stdoutText.trim() || `PowerShell exited with code ${code}`));
    });
  });
}

async function isBridgeHealthy() {
  try {
    const response = await fetch(`${DEFAULT_BASE_URL.replace(/\/v1$/, "")}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

async function stopExistingBridge() {
  const port = getBridgePort();
  const script = [
    `$port = ${port}`,
    "$pids = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique",
    "if (-not $pids) { exit 0 }",
    "foreach ($pidValue in $pids) {",
    "  try { Stop-Process -Id $pidValue -Force -ErrorAction Stop } catch {}",
    "}",
  ].join(" ");

  try {
    await runPowerShell(script);
  } catch {
    // Best effort only.
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!(await isBridgeHealthy())) {
      return;
    }
    await sleep(250);
  }
}

async function ensureBridgeRunning() {
  if (await isBridgeHealthy()) {
    return "already-running";
  }

  const out = fs.openSync(serverOutLog, "a");
  const err = fs.openSync(serverErrLog, "a");
  const child = spawn(process.execPath, [path.join(projectRoot, "src", "index.js")], {
    cwd: projectRoot,
    detached: true,
    stdio: ["ignore", out, err],
    windowsHide: true,
  });
  child.unref();

  for (let attempt = 0; attempt < 30; attempt += 1) {
    await sleep(500);
    if (await isBridgeHealthy()) {
      return "started";
    }
  }

  throw new Error("Bridge did not become healthy in time. Check server.err.log.");
}

async function getBridgeStatus() {
  try {
    const response = await fetch(`${DEFAULT_BASE_URL.replace(/\/v1$/, "")}/internal/status`);
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  }
}

function bridgeSupportsProviderBuild(status, providerId) {
  const runtime = status?.runtime;
  if (!runtime || typeof runtime !== "object") {
    return false;
  }

  if (providerId === "gemini") {
    return Object.prototype.hasOwnProperty.call(runtime, "gemini");
  }

  if (providerId === "deepseek") {
    return Object.prototype.hasOwnProperty.call(runtime, "deepseek");
  }

  return false;
}

async function ensureBridgeBuildSupportsProvider(status, providerSelection) {
  if (bridgeSupportsProviderBuild(status, providerSelection.providerId)) {
    return {
      status,
      restarted: false,
    };
  }

  stdout.write(
    `${badge(stdout, "bridge", "yellow")} Bridge build is out of date for ${providerSelection.label}. Restarting with the current code...\n`
  );

  await stopExistingBridge();
  const nextState = await ensureBridgeRunning();
  const nextStatus = await getBridgeStatus();

  if (!nextStatus || !bridgeSupportsProviderBuild(nextStatus, providerSelection.providerId)) {
    throw new Error(`Bridge restarted, but ${providerSelection.label} is still not available in this build.`);
  }

  stdout.write(`${badge(stdout, "bridge", "green")} Bridge restarted with ${providerSelection.label} support.\n\n`);

  return {
    status: nextStatus,
    restarted: nextState === "started" || nextState === "already-running",
  };
}

function formatBrowserWatcherLabel(status, providerSelection) {
  const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || "none";
  const connected = getProviderClientCount(status, providerSelection.providerId) > 0;
  return `${providerSelection.label} 连接状态轮询中 · ${connected ? "已连接" : "未连接"} · snapshot ${snapshot}`;
}

async function waitForBrowserClient(providerSelection, options = {}) {
  const maxAttempts = Number(options.maxAttempts) || 20;
  const intervalMs = Number(options.intervalMs) || 1000;
  const spinner = createSpinner(stdout);
  let lastStatus = options.initialStatus || null;
  let lastProviderClientCount = getProviderClientCount(lastStatus, providerSelection.providerId);

  spinner.start(formatBrowserWatcherLabel(lastStatus, providerSelection));

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const status = attempt === 0 && lastStatus ? lastStatus : await getBridgeStatus();
      lastStatus = status;
      const providerClientCount = getProviderClientCount(status, providerSelection.providerId);

      if (providerClientCount > 0) {
        const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || "none";
        spinner.stop(`已检测到 ${providerSelection.label} 浏览器连接 · snapshot ${snapshot}`);
        return status;
      }

      if (attempt > 0 || providerClientCount !== lastProviderClientCount) {
        spinner.update(formatBrowserWatcherLabel(status, providerSelection));
      }
      lastProviderClientCount = providerClientCount;
      await sleep(intervalMs);
    }
  } finally {
    spinner.clear();
  }

  stdout.write(
    `${badge(stdout, "browser", "yellow")} ${providerSelection.label} 仍未连接。继续前你可以打开对应网页、刷新并在那个页面手动发一条消息。\n`
  );
  return null;
}

function getRecommendedProviderId(status) {
  const ranked = PROVIDER_PRESETS
    .map((preset) => ({
      providerId: preset.id,
      clientCount: getProviderClientCount(status, preset.id),
      hasSnapshot: Boolean(getProviderLiveSnapshot(status, preset.id)),
    }))
    .sort((left, right) => {
      if (right.clientCount !== left.clientCount) {
        return right.clientCount - left.clientCount;
      }
      if (right.hasSnapshot !== left.hasSnapshot) {
        return Number(right.hasSnapshot) - Number(left.hasSnapshot);
      }
      return 0;
    });

  return ranked[0]?.providerId || DEFAULT_PROVIDER_ID;
}

function printProviderSummaryLine(status, preset, index, recommendedProviderId) {
  const connected = getProviderClientCount(status, preset.id) > 0;
  const snapshot = getProviderLiveSnapshot(status, preset.id) || "none";
  const recommended = preset.id === recommendedProviderId ? " (recommended)" : "";

  stdout.write(`${badge(stdout, "mode", "cyan")} [${index + 1}] ${preset.label}${recommended} · ${preset.modelId}\n`);
  stdout.write(`${paint(stdout, `    browser: ${connected ? "connected" : "not connected"} · snapshot: ${snapshot}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `    ${preset.description}`, "dim")}\n`);
}

function printStartupStatus(status, stateLabel) {
  if (stateLabel === "already-running") {
    stdout.write(`${badge(stdout, "bridge", "green")} 本地 bridge 已在运行，保留现有浏览器连接。\n`);
  } else {
    stdout.write(`${badge(stdout, "bridge", "green")} 本地 bridge 已启动。\n`);
  }

  const arenaSnapshot = null;
  if (arenaSnapshot) {
    stdout.write(`${badge(stdout, "model", "cyan")} 当前 Arena 快照（仅供参考）：${paint(stdout, arenaSnapshot, "bold")}\n`);
  }

  const recommendedProviderId = getRecommendedProviderId(status);
  PROVIDER_PRESETS.forEach((preset, index) => {
    printProviderSummaryLine(status, preset, index, recommendedProviderId);
  });

  stdout.write("\n");
}

async function chooseProvider(status) {
  const envProviderId = resolveProviderIdFromModelId(process.env.ARENA_BRIDGE_MODEL || "");
  if (envProviderId) {
    const preset = getProviderPreset(envProviderId);
    stdout.write(`${badge(stdout, "mode", "cyan")} 从 ARENA_BRIDGE_MODEL 自动选择：${preset.label} · ${preset.modelId}\n\n`);
    return createProviderSelection(envProviderId);
  }

  if (!stdin.isTTY || !stdout.isTTY) {
    return createProviderSelection(getRecommendedProviderId(status));
  }

  if (PROVIDER_PRESETS.length === 1) {
    return createProviderSelection(PROVIDER_PRESETS[0].id);
  }

  const recommendedProviderId = getRecommendedProviderId(status);
  const recommendedIndex = Math.max(
    0,
    PROVIDER_PRESETS.findIndex((preset) => preset.id === recommendedProviderId)
  );
  const rl = readline.createInterface({ input: stdin, output: stdout });

  try {
    while (true) {
      const answer = (await rl.question(
        `${paint(stdout, "选择本次终端 provider", "bold", "cyan")} [${recommendedIndex + 1} default]: `
      )).trim().toLowerCase();

      if (!answer) {
        return createProviderSelection(PROVIDER_PRESETS[recommendedIndex].id);
      }

      const numericIndex = Number(answer);
      if (Number.isInteger(numericIndex) && numericIndex >= 1 && numericIndex <= PROVIDER_PRESETS.length) {
        return createProviderSelection(PROVIDER_PRESETS[numericIndex - 1].id);
      }

      const matched = PROVIDER_PRESETS.find((preset) => (
        preset.id === answer
        || preset.label.toLowerCase() === answer
        || preset.modelId === answer
      ));
      if (matched) {
        return createProviderSelection(matched.id);
      }

      stdout.write(`${badge(stdout, "err", "red")} 请输入 1-${PROVIDER_PRESETS.length} 或 provider 名称。\n`);
    }
  } finally {
    rl.close();
  }
}

function printProviderSummaryLine(status, preset, index, recommendedProviderId) {
  const connected = getProviderClientCount(status, preset.id) > 0;
  const snapshot = getProviderLiveSnapshot(status, preset.id) || "none";
  const recommended = preset.id === recommendedProviderId ? " (recommended)" : "";

  stdout.write(`${paint(stdout, `${index + 1}. ${preset.label}${recommended}`, "bold")}\n`);
  stdout.write(`${paint(stdout, `   model: ${preset.modelId} | browser: ${connected ? "connected" : "not connected"} | snapshot: ${snapshot}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `   ${preset.description}`, "dim")}\n`);
}

function printStartupStatus(status, stateLabel) {
  stdout.write(`${divider(stdout)}\n`);
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")} ${paint(stdout, "Claude-style startup", "dim")}\n`);
  stdout.write(`${paint(stdout, stateLabel === "already-running" ? "Bridge is already running." : "Bridge started.", "dim")}\n`);
  stdout.write(`${paint(stdout, "Choose the provider to lock this terminal session to.", "dim")}\n`);
  stdout.write(`${divider(stdout)}\n`);

  const recommendedProviderId = getRecommendedProviderId(status);
  PROVIDER_PRESETS.forEach((preset, index) => {
    printProviderSummaryLine(status, preset, index, recommendedProviderId);
  });

  stdout.write(`${divider(stdout)}\n\n`);
}

async function chooseProvider(status) {
  const envProviderId = resolveProviderIdFromModelId(process.env.ARENA_BRIDGE_MODEL || "");
  if (envProviderId) {
    const preset = getProviderPreset(envProviderId);
    stdout.write(`${paint(stdout, `Locked from ARENA_BRIDGE_MODEL | ${preset.label} | ${preset.modelId}`, "bold", "cyan")}\n\n`);
    return createProviderSelection(envProviderId);
  }

  if (!stdin.isTTY || !stdout.isTTY) {
    return createProviderSelection(getRecommendedProviderId(status));
  }

  if (PROVIDER_PRESETS.length === 1) {
    return createProviderSelection(PROVIDER_PRESETS[0].id);
  }

  const recommendedProviderId = getRecommendedProviderId(status);
  const recommendedIndex = Math.max(
    0,
    PROVIDER_PRESETS.findIndex((preset) => preset.id === recommendedProviderId)
  );
  const rl = readline.createInterface({ input: stdin, output: stdout });

  try {
    while (true) {
      const answer = (await rl.question(
        `${paint(stdout, "Select provider", "bold", "cyan")} [${recommendedIndex + 1} default]: `
      )).trim().toLowerCase();

      if (!answer) {
        return createProviderSelection(PROVIDER_PRESETS[recommendedIndex].id);
      }

      const numericIndex = Number(answer);
      if (Number.isInteger(numericIndex) && numericIndex >= 1 && numericIndex <= PROVIDER_PRESETS.length) {
        return createProviderSelection(PROVIDER_PRESETS[numericIndex - 1].id);
      }

      const matched = PROVIDER_PRESETS.find((preset) => (
        preset.id === answer
        || preset.label.toLowerCase() === answer
        || preset.modelId === answer
      ));
      if (matched) {
        return createProviderSelection(matched.id);
      }

      stdout.write(`${badge(stdout, "err", "red")} Enter 1-${PROVIDER_PRESETS.length} or a provider name.\n`);
    }
  } finally {
    rl.close();
  }
}

function formatBrowserWatcherLabel(status, providerSelection) {
  const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || "none";
  const connected = getProviderClientCount(status, providerSelection.providerId) > 0;
  return `${providerSelection.label} | browser ${connected ? "connected" : "waiting"} | snapshot ${snapshot}`;
}

async function waitForBrowserClient(providerSelection, options = {}) {
  const maxAttempts = Number(options.maxAttempts) || 20;
  const intervalMs = Number(options.intervalMs) || 1000;
  const spinner = createSpinner(stdout);
  let lastStatus = options.initialStatus || null;
  let lastProviderClientCount = getProviderClientCount(lastStatus, providerSelection.providerId);

  spinner.start(formatBrowserWatcherLabel(lastStatus, providerSelection));

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const status = attempt === 0 && lastStatus ? lastStatus : await getBridgeStatus();
      lastStatus = status;
      const providerClientCount = getProviderClientCount(status, providerSelection.providerId);

      if (providerClientCount > 0) {
        const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || "none";
        spinner.stop(`Detected ${providerSelection.label} browser connection | snapshot ${snapshot}`);
        return status;
      }

      if (attempt > 0 || providerClientCount !== lastProviderClientCount) {
        spinner.update(formatBrowserWatcherLabel(status, providerSelection));
      }
      lastProviderClientCount = providerClientCount;
      await sleep(intervalMs);
    }
  } finally {
    spinner.clear();
  }

  stdout.write(
    `${paint(stdout, `${providerSelection.label} is still waiting for a browser connection. Open the matching web tab, refresh it, and send one manual message there first.`, "yellow")}\n`
  );
  return null;
}

async function main() {
  const workspaceRoot = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const state = await ensureBridgeRunning();
  let status = await getBridgeStatus();

  printStartupStatus(status, state);
  const providerSelection = await chooseProvider(status);
  stdout.write(`${badge(stdout, "mode", "cyan")} Provider locked: ${providerSelection.label} · ${providerSelection.modelId}\n\n`);

  const bridgeBuildCheck = await ensureBridgeBuildSupportsProvider(status, providerSelection);
  status = bridgeBuildCheck.status;

  const connectedStatus = await waitForBrowserClient(providerSelection, {
    initialStatus: status,
    maxAttempts: 20,
    intervalMs: 1000,
  });
  if (connectedStatus) {
    stdout.write(`${badge(stdout, "browser", "green")} 选中的 provider 已连接，可以开始发送消息。\n`);
    const snapshot = getProviderLiveSnapshot(connectedStatus, providerSelection.providerId);
    if (snapshot) {
      stdout.write(`${badge(stdout, "model", "cyan")} Selected provider snapshot: ${paint(stdout, snapshot, "bold")}\n`);
    }
    stdout.write("\n");
    status = connectedStatus;
  }

  await runAgent({
    initialBridgeStatus: status,
    providerSelection,
    workspaceRoot,
  });
}

async function main() {
  const workspaceRoot = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const state = await ensureBridgeRunning();
  let status = await getBridgeStatus();

  printStartupStatus(status, state);
  const providerSelection = await chooseProvider(status);
  stdout.write(`${paint(stdout, `Locked to ${providerSelection.label} | ${providerSelection.modelId}`, "bold", "cyan")}\n\n`);

  const bridgeBuildCheck = await ensureBridgeBuildSupportsProvider(status, providerSelection);
  status = bridgeBuildCheck.status;

  const connectedStatus = await waitForBrowserClient(providerSelection, {
    initialStatus: status,
    maxAttempts: 20,
    intervalMs: 1000,
  });
  if (connectedStatus) {
    stdout.write(`${paint(stdout, "Browser connection ready. You can start chatting now.", "green")}\n`);
    const snapshot = getProviderLiveSnapshot(connectedStatus, providerSelection.providerId);
    if (snapshot) {
      stdout.write(`${paint(stdout, `Live snapshot: ${snapshot}`, "dim")}\n`);
    }
    stdout.write("\n");
    status = connectedStatus;
  }

  await runAgent({
    initialBridgeStatus: status,
    providerSelection,
    workspaceRoot,
  });
}

function printProviderSummaryLine(status, preset, index, recommendedProviderId) {
  const connected = getProviderClientCount(status, preset.id) > 0;
  const snapshot = getProviderLiveSnapshot(status, preset.id) || "none";
  const recommended = preset.id === recommendedProviderId ? " (recommended)" : "";

  stdout.write(`${paint(stdout, `${index + 1}. ${preset.label}${recommended}`, "bold")}\n`);
  stdout.write(`${paint(stdout, `   ${preset.modelId} | browser ${connected ? "connected" : "not connected"} | snapshot ${snapshot}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `   ${preset.description}`, "dim")}\n`);
}

function printStartupStatus(status, stateLabel) {
  stdout.write(`${divider(stdout)}\n`);
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")}\n`);
  stdout.write(`${paint(stdout, stateLabel === "already-running" ? "Bridge is already running." : "Bridge started.", "dim")}\n`);
  stdout.write(`${paint(stdout, "Choose the provider for this terminal session.", "dim")}\n`);
  stdout.write(`${divider(stdout)}\n`);

  const recommendedProviderId = getRecommendedProviderId(status);
  PROVIDER_PRESETS.forEach((preset, index) => {
    printProviderSummaryLine(status, preset, index, recommendedProviderId);
  });

  stdout.write(`${divider(stdout)}\n\n`);
}

function formatBrowserWatcherLabel(status, providerSelection) {
  const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || "none";
  const connected = getProviderClientCount(status, providerSelection.providerId) > 0;
  return `${providerSelection.label} · browser ${connected ? "connected" : "waiting"} · snapshot ${snapshot}`;
}

async function waitForBrowserClient(providerSelection, options = {}) {
  const maxAttempts = Number(options.maxAttempts) || 20;
  const intervalMs = Number(options.intervalMs) || 1000;
  const spinner = createSpinner(stdout);
  let lastStatus = options.initialStatus || null;
  let lastProviderClientCount = getProviderClientCount(lastStatus, providerSelection.providerId);

  spinner.start(formatBrowserWatcherLabel(lastStatus, providerSelection));

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const status = attempt === 0 && lastStatus ? lastStatus : await getBridgeStatus();
      lastStatus = status;
      const providerClientCount = getProviderClientCount(status, providerSelection.providerId);

      if (providerClientCount > 0) {
        const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || "none";
        spinner.stop(`Detected ${providerSelection.label} browser connection · snapshot ${snapshot}`);
        return status;
      }

      if (attempt > 0 || providerClientCount !== lastProviderClientCount) {
        spinner.update(formatBrowserWatcherLabel(status, providerSelection));
      }
      lastProviderClientCount = providerClientCount;
      await sleep(intervalMs);
    }
  } finally {
    spinner.clear();
  }

  stdout.write(`${paint(stdout, `${providerSelection.label} is still waiting for a browser connection. Open the matching tab, refresh it, and send one manual message there first.`, "yellow")}\n`);
  return null;
}

async function chooseProvider(status) {
  const envProviderId = resolveProviderIdFromModelId(process.env.ARENA_BRIDGE_MODEL || "");
  if (envProviderId) {
    const preset = getProviderPreset(envProviderId);
    stdout.write(`${paint(stdout, `Locked from ARENA_BRIDGE_MODEL · ${preset.label} · ${preset.modelId}`, "bold", "cyan")}\n\n`);
    return createProviderSelection(envProviderId);
  }

  if (!stdin.isTTY || !stdout.isTTY) {
    return createProviderSelection(getRecommendedProviderId(status));
  }

  if (PROVIDER_PRESETS.length === 1) {
    return createProviderSelection(PROVIDER_PRESETS[0].id);
  }

  const recommendedProviderId = getRecommendedProviderId(status);
  const recommendedIndex = Math.max(
    0,
    PROVIDER_PRESETS.findIndex((preset) => preset.id === recommendedProviderId)
  );
  const rl = readline.createInterface({ input: stdin, output: stdout });

  try {
    while (true) {
      const answer = (await rl.question(
        `${paint(stdout, "Select provider", "bold", "cyan")} [${recommendedIndex + 1} default]: `
      )).trim().toLowerCase();

      if (!answer) {
        return createProviderSelection(PROVIDER_PRESETS[recommendedIndex].id);
      }

      const numericIndex = Number(answer);
      if (Number.isInteger(numericIndex) && numericIndex >= 1 && numericIndex <= PROVIDER_PRESETS.length) {
        return createProviderSelection(PROVIDER_PRESETS[numericIndex - 1].id);
      }

      const matched = PROVIDER_PRESETS.find((preset) => (
        preset.id === answer
        || preset.label.toLowerCase() === answer
        || preset.modelId === answer
      ));
      if (matched) {
        return createProviderSelection(matched.id);
      }

      stdout.write(`${paint(stdout, `Enter 1-${PROVIDER_PRESETS.length} or a provider name.`, "red")}\n`);
    }
  } finally {
    rl.close();
  }
}

async function main() {
  const workspaceRoot = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const state = await ensureBridgeRunning();
  let status = await getBridgeStatus();

  printStartupStatus(status, state);
  const providerSelection = await chooseProvider(status);
  stdout.write(`${paint(stdout, `Locked to ${providerSelection.label} · ${providerSelection.modelId}`, "bold", "cyan")}\n\n`);

  const bridgeBuildCheck = await ensureBridgeBuildSupportsProvider(status, providerSelection);
  status = bridgeBuildCheck.status;

  const connectedStatus = await waitForBrowserClient(providerSelection, {
    initialStatus: status,
    maxAttempts: 20,
    intervalMs: 1000,
  });
  if (connectedStatus) {
    stdout.write(`${paint(stdout, "Browser connection ready. You can start chatting now.", "green")}\n`);
    const snapshot = getProviderLiveSnapshot(connectedStatus, providerSelection.providerId);
    if (snapshot) {
      stdout.write(`${paint(stdout, `Live snapshot: ${snapshot}`, "dim")}\n`);
    }
    stdout.write("\n");
    status = connectedStatus;
  }

  await runAgent({
    initialBridgeStatus: status,
    providerSelection,
    workspaceRoot,
  });
}

function printProviderSummaryLine(status, preset, index, recommendedProviderId) {
  const connected = getProviderClientCount(status, preset.id) > 0;
  const snapshot = getProviderLiveSnapshot(status, preset.id) || null;
  const recommended = preset.id === recommendedProviderId ? " (recommended)" : "";
  const detailParts = [
    connected ? "Connected" : "Waiting",
    preset.modelId,
  ];
  if (snapshot) {
    detailParts.push(snapshot);
  }

  stdout.write(`${paint(stdout, `${index + 1}. ${preset.label}${recommended}`, "bold")}\n`);
  stdout.write(`${paint(stdout, `   ${detailParts.join(" · ")}`, "dim")}\n`);
  stdout.write(`${paint(stdout, `   ${preset.description}`, "dim")}\n`);
}

function setCursorVisible(visible) {
  if (stdout.isTTY) {
    stdout.write(visible ? "\x1b[?25h" : "\x1b[?25l");
  }
}

function clearTerminalViewport() {
  if (stdin.isTTY && stdout.isTTY) {
    stdout.write("\x1b[2J\x1b[H");
  }
}

function buildProviderSelectionLines(status, stateLabel, selectedIndex) {
  const recommendedProviderId = getRecommendedProviderId(status);
  const lines = [
    paint(stdout, "Up Code", "bold", "cyan"),
    paint(stdout, stateLabel === "already-running" ? "Bridge ready" : "Bridge started", "dim"),
    paint(stdout, "Choose a provider for this session.", "dim"),
    "",
  ];

  PROVIDER_PRESETS.forEach((preset, index) => {
    const connected = getProviderClientCount(status, preset.id) > 0;
    const snapshot = getProviderLiveSnapshot(status, preset.id) || null;
    const recommended = preset.id === recommendedProviderId ? " (recommended)" : "";
    const detailParts = [
      connected ? "Connected" : "Waiting",
      preset.modelId,
    ];
    if (snapshot) {
      detailParts.push(snapshot);
    }

    const isSelected = index === selectedIndex;
    const prefix = isSelected ? paint(stdout, "›", "bold", "cyan") : " ";
    const titleStyle = isSelected ? ["bold", "cyan"] : ["bold"];
    lines.push(`${prefix} ${paint(stdout, `${preset.label}${recommended}`, ...titleStyle)}`);
    lines.push(`  ${paint(stdout, detailParts.join(" · "), isSelected ? "cyan" : "dim")}`);
    lines.push(`  ${paint(stdout, preset.description, "dim")}`);
    if (index < PROVIDER_PRESETS.length - 1) {
      lines.push("");
    }
  });

  lines.push("");
  lines.push(paint(stdout, "Use ↑ ↓ to move · Enter to confirm", "dim"));
  return lines;
}

function renderSelectionScreen(lines, previousLineCount = 0) {
  if (!stdout.isTTY) {
    stdout.write(`${lines.join("\n")}\n`);
    return lines.length;
  }

  if (previousLineCount > 0) {
    stdout.write(`\x1b[${previousLineCount}F\x1b[0J`);
  }

  stdout.write(`${lines.join("\n")}\n`);
  return lines.length;
}

function clearSelectionScreen(lineCount) {
  if (!stdout.isTTY || lineCount <= 0) {
    return;
  }

  stdout.write(`\x1b[${lineCount}F\x1b[0J`);
}

function formatBrowserWatcherLabel(status, providerSelection) {
  const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || null;
  const connected = getProviderClientCount(status, providerSelection.providerId) > 0;
  const parts = [
    providerSelection.label,
    connected ? "connected" : "waiting for browser",
  ];
  if (snapshot) {
    parts.push(snapshot);
  }
  return parts.join(" · ");
}

async function waitForBrowserClient(providerSelection, options = {}) {
  const maxAttempts = Number(options.maxAttempts) || 20;
  const intervalMs = Number(options.intervalMs) || 1000;
  const spinner = createSpinner(stdout);
  let lastStatus = options.initialStatus || null;
  let lastProviderClientCount = getProviderClientCount(lastStatus, providerSelection.providerId);

  spinner.start(formatBrowserWatcherLabel(lastStatus, providerSelection));

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const status = attempt === 0 && lastStatus ? lastStatus : await getBridgeStatus();
      lastStatus = status;
      const providerClientCount = getProviderClientCount(status, providerSelection.providerId);

      if (providerClientCount > 0) {
        const snapshot = getProviderLiveSnapshot(status, providerSelection.providerId) || null;
        spinner.stop(snapshot ? `Connected · ${snapshot}` : "Connected");
        return status;
      }

      if (attempt > 0 || providerClientCount !== lastProviderClientCount) {
        spinner.update(formatBrowserWatcherLabel(status, providerSelection));
      }
      lastProviderClientCount = providerClientCount;
      await sleep(intervalMs);
    }
  } finally {
    spinner.clear();
  }

  stdout.write(`${paint(stdout, `Still waiting for ${providerSelection.label}. Open the matching tab, refresh it, and send one manual message there first.`, "yellow")}\n`);
  return null;
}

async function chooseProvider(status, options = {}) {
  const stateLabel = options.stateLabel || "already-running";
  const envProviderId = resolveProviderIdFromModelId(process.env.ARENA_BRIDGE_MODEL || "");
  if (envProviderId) {
    return createProviderSelection(envProviderId);
  }

  if (!stdin.isTTY || !stdout.isTTY) {
    return createProviderSelection(getRecommendedProviderId(status));
  }

  if (PROVIDER_PRESETS.length === 1) {
    return createProviderSelection(PROVIDER_PRESETS[0].id);
  }

  const recommendedProviderId = getRecommendedProviderId(status);
  const recommendedIndex = Math.max(
    0,
    PROVIDER_PRESETS.findIndex((preset) => preset.id === recommendedProviderId)
  );
  let selectedIndex = recommendedIndex;
  let renderedLineCount = 0;
  const originalRawMode = Boolean(stdin.isRaw);

  return await new Promise((resolve) => {
    function cleanup() {
      stdin.off("keypress", onKeypress);
      if (stdin.isTTY) {
        stdin.setRawMode(originalRawMode);
      }
      setCursorVisible(true);
    }

    function render() {
      renderedLineCount = renderSelectionScreen(
        buildProviderSelectionLines(status, stateLabel, selectedIndex),
        renderedLineCount
      );
    }

    function confirmSelection() {
      const preset = PROVIDER_PRESETS[selectedIndex];
      cleanup();
      clearSelectionScreen(renderedLineCount);
      resolve(createProviderSelection(preset.id));
    }

    function onKeypress(_, key = {}) {
      if (key.ctrl && key.name === "c") {
        cleanup();
        clearSelectionScreen(renderedLineCount);
        stdout.write("\n");
        process.exit(130);
      }

      if (key.name === "up") {
        selectedIndex = (selectedIndex - 1 + PROVIDER_PRESETS.length) % PROVIDER_PRESETS.length;
        render();
        return;
      }

      if (key.name === "down") {
        selectedIndex = (selectedIndex + 1) % PROVIDER_PRESETS.length;
        render();
        return;
      }

      if (key.name === "return" || key.name === "enter") {
        confirmSelection();
      }
    }

    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    setCursorVisible(false);
    render();
    stdin.on("keypress", onKeypress);
  });
}

async function main() {
  const workspaceRoot = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const state = await ensureBridgeRunning();
  let status = await getBridgeStatus();

  clearTerminalViewport();
  const providerSelection = await chooseProvider(status, { stateLabel: state });
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")}\n`);
  stdout.write(`${paint(stdout, `Using ${providerSelection.label} · ${providerSelection.modelId}`, "bold", "cyan")}\n\n`);

  const bridgeBuildCheck = await ensureBridgeBuildSupportsProvider(status, providerSelection);
  status = bridgeBuildCheck.status;

  const connectedStatus = await waitForBrowserClient(providerSelection, {
    initialStatus: status,
    maxAttempts: 20,
    intervalMs: 1000,
  });
  if (connectedStatus) {
    stdout.write("\n");
    status = connectedStatus;
  }

  await runAgent({
    initialBridgeStatus: status,
    providerSelection,
    workspaceRoot,
    suppressBanner: true,
  });
}

async function main() {
  const workspaceRoot = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const state = await ensureBridgeRunning();
  let status = await getBridgeStatus();

  clearTerminalViewport();
  const providerSelection = await chooseProvider(status, { stateLabel: state });
  stdout.write(`${paint(stdout, "Up Code", "bold", "cyan")}\n`);
  stdout.write(`${paint(stdout, `Using ${providerSelection.label} · ${providerSelection.modelId}`, "bold", "cyan")}\n\n`);

  const bridgeBuildCheck = await ensureBridgeBuildSupportsProvider(status, providerSelection);
  status = bridgeBuildCheck.status;

  const connectedStatus = await waitForBrowserClient(providerSelection, {
    initialStatus: status,
    maxAttempts: 20,
    intervalMs: 1000,
  });
  if (connectedStatus) {
    stdout.write("\n");
    status = connectedStatus;
  }

  await runAgent({
    initialBridgeStatus: status,
    providerSelection,
    workspaceRoot,
    suppressBanner: true,
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

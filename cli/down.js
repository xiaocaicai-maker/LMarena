#!/usr/bin/env node
const path = require("path");
const { spawn } = require("child_process");

const { DEFAULT_BASE_URL } = require("./openaiClient");

const projectRoot = path.resolve(__dirname, "..");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getBridgePort() {
  try {
    return Number(new URL(DEFAULT_BASE_URL).port || 80);
  } catch {
    return 61011;
  }
}

function escapeForPowerShellSingleQuote(text) {
  return String(text || "").replace(/'/g, "''");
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

async function stopProjectProcesses() {
  const port = getBridgePort();
  const escapedProjectRoot = escapeForPowerShellSingleQuote(projectRoot);
  const script = [
    `$port = ${port}`,
    `$selfPid = ${process.pid}`,
    `$projectRoot = '${escapedProjectRoot}'`,
    "$killed = New-Object System.Collections.Generic.List[int]",
    "$portPids = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique",
    "foreach ($pidValue in $portPids) {",
    "  if ($pidValue -and $pidValue -ne $selfPid) {",
    "    try { Stop-Process -Id $pidValue -Force -ErrorAction Stop; [void]$killed.Add([int]$pidValue) } catch {}",
    "  }",
    "}",
    "$agentPids = Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object {",
    "  $_.ProcessId -ne $selfPid -and $_.CommandLine -and $_.CommandLine -like ('*' + $projectRoot + '*') -and (",
    "    $_.CommandLine -like '*cli\\\\cc.js*' -or $_.CommandLine -like '*cli\\\\agent.js*'",
    "  )",
    "} | Select-Object -ExpandProperty ProcessId -Unique",
    "foreach ($pidValue in $agentPids) {",
    "  if ($pidValue -and $pidValue -ne $selfPid -and -not $killed.Contains([int]$pidValue)) {",
    "    try { Stop-Process -Id $pidValue -Force -ErrorAction Stop; [void]$killed.Add([int]$pidValue) } catch {}",
    "  }",
    "}",
    "$killed | Sort-Object -Unique | ForEach-Object { Write-Output $_ }",
  ].join(" ");

  const result = await runPowerShell(script);
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => Number(line))
    .filter((value) => Number.isInteger(value) && value > 0);
}

async function waitForBridgeShutdown() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!(await isBridgeHealthy())) {
      return true;
    }
    await sleep(250);
  }
  return !(await isBridgeHealthy());
}

async function main() {
  const stoppedPids = await stopProjectProcesses();
  const bridgeStopped = await waitForBridgeShutdown();

  if (stoppedPids.length === 0 && !bridgeStopped) {
    console.log("No bridge or up-code processes were stopped.");
    return;
  }

  if (stoppedPids.length === 0) {
    console.log("Bridge stopped.");
    return;
  }

  console.log(`Stopped ${stoppedPids.length} process(es): ${stoppedPids.join(", ")}`);
  console.log(bridgeStopped ? "Bridge stopped." : "Bridge may still be running. Check port 61011.");
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});

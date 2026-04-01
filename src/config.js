const fs = require("fs");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const configPath = path.join(projectRoot, "data", "config.json");

function loadConfig() {
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw);
  const userscriptExpectedPaths = Array.isArray(parsed.userscriptExpectedPaths)
    ? parsed.userscriptExpectedPaths
    : [parsed.userscriptExpectedPath].filter(Boolean);

  return {
    maxConcurrentRequests: 1,
    minRequestIntervalMs: 30000,
    verificationCooldownMs: 120000,
    upstreamRateLimitCooldownMs: 90000,
    ...parsed,
    projectRoot,
    configPath,
    modelCachePath: path.resolve(projectRoot, parsed.modelCachePath),
    availableModelCachePath: path.resolve(projectRoot, parsed.availableModelCachePath),
    userscriptExpectedPath: userscriptExpectedPaths[0]
      ? path.resolve(projectRoot, userscriptExpectedPaths[0])
      : null,
    userscriptExpectedPaths: userscriptExpectedPaths.map((item) => path.resolve(projectRoot, item)),
  };
}

module.exports = {
  loadConfig,
};

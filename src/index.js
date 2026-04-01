const express = require("express");
const http = require("http");
const WebSocket = require("ws");

const { loadConfig } = require("./config");
const { ClientRegistry } = require("./ws/clientRegistry");
const { createModelsRouter } = require("./routes/models");
const { createChatRouter } = require("./routes/chat");
const { createBrowserTransportRouter } = require("./routes/browserTransport");
const { BridgeRuntime } = require("./bridgeRuntime");

const config = loadConfig();
const clientRegistry = new ClientRegistry();
const bridgeRuntime = new BridgeRuntime({ config, clientRegistry });

const app = express();
app.use(express.json({ limit: "2mb" }));

app.get("/health", (req, res) => {
  const dynamicModels = typeof bridgeRuntime.listDynamicModels === "function"
    ? bridgeRuntime.listDynamicModels()
    : [];
  res.json({
    ok: true,
    version: config.version,
    clients: clientRegistry.list().length,
    models: dynamicModels.length,
    lastModelRefreshAt: null,
  });
});

app.get("/internal/status", (req, res) => {
  const dynamicModels = typeof bridgeRuntime.listDynamicModels === "function"
    ? bridgeRuntime.listDynamicModels()
    : [];
  res.json({
    config: {
      host: config.host,
      apiServerPort: config.apiServerPort,
      enableGlobalSession: config.enableGlobalSession,
      maxConcurrentRequests: config.maxConcurrentRequests,
      minRequestIntervalMs: config.minRequestIntervalMs,
      userscriptExpectedPath: config.userscriptExpectedPath,
      userscriptExpectedPaths: config.userscriptExpectedPaths,
    },
    clients: clientRegistry.list(),
    runtime: bridgeRuntime.status(),
    models: dynamicModels,
    modelCount: dynamicModels.length,
  });
});

app.use(createModelsRouter({ bridgeRuntime }));
app.use(createChatRouter({ bridgeRuntime }));
app.use(createBrowserTransportRouter({ bridgeRuntime, clientRegistry }));

const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const client = clientRegistry.register(ws, {
    userAgent: req.headers["user-agent"] || "unknown",
  });

  console.log(`[ws] client connected: ${client.id}`);

  ws.on("message", (data) => {
    clientRegistry.heartbeat(client.id);
    const text = data.toString();

    try {
      const parsed = JSON.parse(text);
      if (parsed.type === "hello") {
        client.meta = { ...client.meta, ...parsed };
      }
      const bridgeResult = bridgeRuntime.handleClientMessage(client.id, parsed);
      if (bridgeResult.handled) {
        return;
      }
    } catch {
      // Keep raw message logging simple for now.
    }

    console.log(`[ws] message from ${client.id}: ${text.slice(0, 300)}`);
  });

  ws.on("close", () => {
    clientRegistry.unregister(client.id);
    console.log(`[ws] client disconnected: ${client.id}`);
  });

  ws.on("error", (error) => {
    console.error(`[ws] client error (${client.id}):`, error.message);
  });

  ws.send(JSON.stringify({
    command: "hello",
    message: "Bridge server connected.",
  }));
});

server.listen(config.apiServerPort, config.host, () => {
  console.log(`Web Bridge listening on http://${config.host}:${config.apiServerPort}`);
  console.log(`Dynamic model count: ${bridgeRuntime.listDynamicModels().length}`);
});

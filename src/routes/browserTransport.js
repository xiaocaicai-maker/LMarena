const express = require("express");

function createBrowserTransportRouter({ bridgeRuntime, clientRegistry }) {
  const router = express.Router();

  router.post("/internal/browser/register", express.json({ limit: "2mb" }), (req, res) => {
    const {
      clientId = null,
      provider = "gemini",
      pageUrl = null,
      userAgent = "unknown",
    } = req.body || {};

    const client = clientRegistry.registerPolling(clientId, {
      type: "hello",
      provider,
      pageUrl,
      userAgent,
    });

    res.json({
      ok: true,
      clientId: client.id,
    });
  });

  router.post("/internal/browser/message", express.json({ limit: "4mb" }), (req, res) => {
    const { clientId = null, message = null } = req.body || {};
    if (!clientId || !message || typeof message !== "object") {
      return res.status(400).json({
        error: {
          message: "clientId and message are required",
          type: "invalid_request_error",
          code: 400,
        },
      });
    }

    const client = clientRegistry.registerPolling(clientId, {});
    clientRegistry.heartbeat(client.id);

    if (message.type === "hello") {
      clientRegistry.updateMeta(client.id, message);
    }

    const result = bridgeRuntime.handleClientMessage(client.id, message);
    return res.json({
      ok: true,
      handled: result?.handled === true,
      result: result || null,
    });
  });

  router.post("/internal/browser/poll", express.json({ limit: "512kb" }), async (req, res) => {
    const { clientId = null } = req.body || {};
    if (!clientId) {
      return res.status(400).json({
        error: {
          message: "clientId is required",
          type: "invalid_request_error",
          code: 400,
        },
      });
    }

    const client = clientRegistry.get(clientId);
    if (!client) {
      return res.status(404).json({
        error: {
          message: "browser client not found",
          type: "client_not_found",
          code: 404,
        },
      });
    }

    clientRegistry.heartbeat(client.id);
    const messages = await clientRegistry.waitForPendingMessages(client.id);
    return res.json({
      ok: true,
      messages,
    });
  });

  return router;
}

module.exports = {
  createBrowserTransportRouter,
};

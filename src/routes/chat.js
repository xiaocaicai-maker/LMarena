const express = require("express");

function createChatRouter({ bridgeRuntime }) {
  const router = express.Router();

  router.post("/v1/chat/completions", express.json({ limit: "2mb" }), async (req, res) => {
    const { model, messages = [], stream = false, session_id: sessionId = null } = req.body || {};

    if (!model) {
      return res.status(400).json({
        error: {
          message: "model is required",
          type: "invalid_request_error",
          code: 400,
        },
      });
    }

    if (
      typeof bridgeRuntime?.isSupportedModel === "function"
      && !bridgeRuntime.isSupportedModel(model)
    ) {
      return res.status(404).json({
        error: {
          message: `Model is not enabled in this build: ${model}`,
          type: "model_not_found",
          code: 404,
        },
      });
    }

    const result = await bridgeRuntime.dispatchChat({ model, messages, stream, res, sessionId });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
  });

  return router;
}

module.exports = {
  createChatRouter,
};

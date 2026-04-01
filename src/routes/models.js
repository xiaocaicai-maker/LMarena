const express = require("express");

function createModelsRouter({ bridgeRuntime }) {
  const router = express.Router();

  router.get("/v1/models", (req, res) => {
    const dynamicModels = typeof bridgeRuntime?.listDynamicModels === "function"
      ? bridgeRuntime.listDynamicModels()
      : [];

    res.json({
      object: "list",
      data: dynamicModels,
    });
  });

  return router;
}

module.exports = {
  createModelsRouter,
};

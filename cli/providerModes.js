const ALL_PROVIDER_PRESETS = [
  {
    id: "deepseek",
    label: "DeepSeek Web",
    modelId: "deepseek-current",
    description: "Reuse the current chat.deepseek.com chat tab",
  },
  {
    id: "gemini",
    label: "Gemini Web",
    modelId: "gemini-current",
    description: "Reuse the current gemini.google.com chat tab",
  },
];

const ENABLED_PROVIDER_IDS = ["deepseek", "gemini"];

const PROVIDER_PRESETS = ALL_PROVIDER_PRESETS.filter((item) => ENABLED_PROVIDER_IDS.includes(item.id));
const DEFAULT_PROVIDER_ID = PROVIDER_PRESETS[0]?.id || "deepseek";

function normalizeProviderId(providerId) {
  return PROVIDER_PRESETS.some((item) => item.id === providerId)
    ? providerId
    : DEFAULT_PROVIDER_ID;
}

function getProviderPreset(providerId) {
  const normalizedProviderId = normalizeProviderId(providerId);
  return PROVIDER_PRESETS.find((item) => item.id === normalizedProviderId) || PROVIDER_PRESETS[0];
}

function createProviderSelection(providerId) {
  const preset = getProviderPreset(providerId);
  return {
    providerId: preset.id,
    label: preset.label,
    modelId: preset.modelId,
    description: preset.description,
  };
}

function resolveProviderIdFromModelId(modelId) {
  const matched = PROVIDER_PRESETS.find((item) => item.modelId === modelId);
  return matched ? matched.id : null;
}

function getClientProvider(client) {
  const rawProviderId = client?.meta?.provider
    || client?.meta?.pageContext?.provider
    || DEFAULT_PROVIDER_ID;

  return ALL_PROVIDER_PRESETS.some((item) => item.id === rawProviderId)
    ? rawProviderId
    : DEFAULT_PROVIDER_ID;
}

function getProviderClientCount(status, providerId) {
  const normalizedProviderId = normalizeProviderId(providerId);
  const clients = Array.isArray(status?.clients) ? status.clients : [];
  return clients.filter((client) => getClientProvider(client) === normalizedProviderId).length;
}

function getProviderLiveSnapshot(status, providerId) {
  const normalizedProviderId = normalizeProviderId(providerId);
  return status?.runtime?.[normalizedProviderId]?.current?.displayName || null;
}

function getProviderTemplate(status, providerId) {
  const normalizedProviderId = normalizeProviderId(providerId);
  return status?.runtime?.[normalizedProviderId]?.requestTemplate || null;
}

function describeProviderTemplate(status, providerId) {
  const normalizedProviderId = normalizeProviderId(providerId);
  const template = getProviderTemplate(status, normalizedProviderId);
  if (!template?.url) {
    return "none";
  }

  const pieces = [template.type || "unknown"];
  if (normalizedProviderId === "deepseek") {
    if (template.chatSessionId) {
      pieces.push(template.chatSessionId);
    }
  } else if (normalizedProviderId === "gemini") {
    if (template.conversationId) {
      pieces.push(template.conversationId);
    }
  } else {
    const match = template.url.match(/\/(?:c|post-to-evaluation)\/([^/?#]+)/);
    if (match?.[1]) {
      pieces.push(match[1]);
    }
  }

  if (template.source) {
    pieces.push(template.source);
  }

  return pieces.join(" | ");
}

module.exports = {
  ALL_PROVIDER_PRESETS,
  DEFAULT_PROVIDER_ID,
  ENABLED_PROVIDER_IDS,
  PROVIDER_PRESETS,
  createProviderSelection,
  describeProviderTemplate,
  getClientProvider,
  getProviderClientCount,
  getProviderLiveSnapshot,
  getProviderPreset,
  resolveProviderIdFromModelId,
};

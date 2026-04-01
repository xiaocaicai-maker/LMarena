const crypto = require("crypto");

function uuidv7FromTimestamp(unixTsMs) {
  const timestampHex = unixTsMs.toString(16).padStart(12, "0");
  const version = 0x7;
  const randA = Math.floor(Math.random() * 0xfff);
  const variant = 0b10;
  const randB1 = Math.floor(Math.random() * 0x3fffffff);
  const randB2 = Math.floor(Math.random() * 0xffffffff);
  const versionAndRandA = ((version << 12) | randA).toString(16).padStart(4, "0");
  const highBits = ((variant << 30) | randB1) >>> 0;
  const lowBits = randB2 >>> 0;
  const variantAndRandBHex = `${highBits.toString(16).padStart(8, "0")}${lowBits.toString(16).padStart(8, "0")}`;

  return `${timestampHex.slice(0, 8)}-${timestampHex.slice(8)}-${versionAndRandA}-${variantAndRandBHex.slice(0, 4)}-${variantAndRandBHex.slice(4)}`;
}

function uuidv7() {
  return uuidv7FromTimestamp(Date.now());
}

function extractUuidV7Timestamp(uuid) {
  if (typeof uuid !== "string") {
    return null;
  }

  const match = uuid.match(/^([0-9a-f]{8})-([0-9a-f]{4})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  if (!match) {
    return null;
  }

  const timestampHex = `${match[1]}${match[2]}`;
  const timestamp = Number.parseInt(timestampHex, 16);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function createOrderedMessageIds(evaluationId, baseTimestamp = Date.now()) {
  const evaluationTimestamp = extractUuidV7Timestamp(evaluationId);
  const firstMessageTimestamp = Math.max(
    Number.isFinite(baseTimestamp) ? baseTimestamp : Date.now(),
    evaluationTimestamp != null ? evaluationTimestamp + 1 : 0
  );

  return {
    userMessageId: uuidv7FromTimestamp(firstMessageTimestamp),
    modelAMessageId: uuidv7FromTimestamp(firstMessageTimestamp + 1),
  };
}

function requestId() {
  return crypto.randomUUID();
}

module.exports = {
  createOrderedMessageIds,
  extractUuidV7Timestamp,
  uuidv7,
  uuidv7FromTimestamp,
  requestId,
};

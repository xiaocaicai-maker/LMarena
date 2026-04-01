class ClientRegistry {
  constructor() {
    this.clients = new Map();
    this.roundRobinIndex = 0;
    this.pollClientTtlMs = 180000;
    this.pollWaitTimeoutMs = 25000;
  }

  register(ws, meta = {}) {
    const clientId = meta.clientId || `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const client = {
      id: clientId,
      ws,
      transport: "ws",
      meta,
      connectedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      activeRequests: new Map(),
      pendingMessages: [],
    };

    this.clients.set(clientId, client);
    return client;
  }

  registerPolling(clientId, meta = {}) {
    this.pruneStaleClients();
    const normalizedClientId = clientId || `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const existing = this.clients.get(normalizedClientId);
    if (existing) {
      this.#clearPollWaiter(existing);
      existing.transport = "poll";
      existing.ws = null;
      existing.meta = {
        ...existing.meta,
        ...meta,
      };
      existing.lastSeenAt = new Date().toISOString();
      if (!Array.isArray(existing.pendingMessages)) {
        existing.pendingMessages = [];
      }
      return existing;
    }

    const client = {
      id: normalizedClientId,
      ws: null,
      transport: "poll",
      meta,
      connectedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      activeRequests: new Map(),
      pendingMessages: [],
      pollWaiter: null,
    };

    this.clients.set(normalizedClientId, client);
    return client;
  }

  unregister(clientId) {
    this.#clearPollWaiter(this.clients.get(clientId));
    this.clients.delete(clientId);
  }

  heartbeat(clientId) {
    const client = this.clients.get(clientId);
    if (client) {
      client.lastSeenAt = new Date().toISOString();
    }
  }

  get(clientId) {
    this.pruneStaleClients();
    return this.clients.get(clientId) || null;
  }

  updateMeta(clientId, updates = {}) {
    const client = this.clients.get(clientId);
    if (!client) {
      return null;
    }

    client.meta = {
      ...client.meta,
      ...updates,
    };
    client.lastSeenAt = new Date().toISOString();
    return client;
  }

  isConnected(client) {
    if (!client) {
      return false;
    }

    if (client.transport === "poll") {
      const lastSeen = Date.parse(client.lastSeenAt || 0);
      return Number.isFinite(lastSeen) && (Date.now() - lastSeen) <= this.pollClientTtlMs;
    }

    return client.ws?.readyState === 1;
  }

  findConnected(predicate) {
    this.pruneStaleClients();
    for (const client of this.clients.values()) {
      if (!this.isConnected(client)) {
        continue;
      }
      if (predicate(client)) {
        return client;
      }
    }

    return null;
  }

  list() {
    this.pruneStaleClients();
    return [...this.clients.values()].map((client) => ({
      id: client.id,
      connectedAt: client.connectedAt,
      lastSeenAt: client.lastSeenAt,
      transport: client.transport || "ws",
      meta: client.meta,
      activeRequestCount: client.activeRequests.size,
    }));
  }

  pick() {
    this.pruneStaleClients();
    const clients = [...this.clients.values()].filter((client) => this.isConnected(client));
    if (clients.length === 0) {
      return null;
    }

    const client = clients[this.roundRobinIndex % clients.length];
    this.roundRobinIndex += 1;
    return client;
  }

  send(clientId, payload) {
    this.pruneStaleClients();
    const client = this.get(clientId);
    if (!client) {
      return false;
    }

    if (client.transport === "poll") {
      client.pendingMessages.push(payload);
      if (client.pollWaiter?.resolve) {
        const resolve = client.pollWaiter.resolve;
        this.#clearPollWaiter(client);
        resolve(this.drainPendingMessages(client.id));
      }
      return true;
    }

    if (client.ws?.readyState !== 1) {
      return false;
    }

    client.ws.send(JSON.stringify(payload));
    client.lastSeenAt = new Date().toISOString();
    return true;
  }

  drainPendingMessages(clientId) {
    this.pruneStaleClients();
    const client = this.get(clientId);
    if (!client) {
      return [];
    }

    const messages = Array.isArray(client.pendingMessages)
      ? [...client.pendingMessages]
      : [];
    client.pendingMessages = [];
    client.lastSeenAt = new Date().toISOString();
    return messages;
  }

  waitForPendingMessages(clientId, timeoutMs = this.pollWaitTimeoutMs) {
    this.pruneStaleClients();
    const client = this.get(clientId);
    if (!client) {
      return Promise.resolve([]);
    }

    const immediateMessages = this.drainPendingMessages(client.id);
    if (immediateMessages.length > 0) {
      return Promise.resolve(immediateMessages);
    }

    this.#clearPollWaiter(client);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#clearPollWaiter(client);
        resolve(this.drainPendingMessages(client.id));
      }, timeoutMs);

      client.pollWaiter = {
        resolve,
        timer,
      };
    });
  }

  pruneStaleClients() {
    const now = Date.now();
    for (const [clientId, client] of this.clients.entries()) {
      if (client?.transport !== "poll") {
        continue;
      }

      const lastSeen = Date.parse(client.lastSeenAt || 0);
      if (!Number.isFinite(lastSeen) || (now - lastSeen) > this.pollClientTtlMs) {
        this.#clearPollWaiter(client);
        this.clients.delete(clientId);
      }
    }
  }

  #clearPollWaiter(client) {
    if (!client?.pollWaiter) {
      return;
    }

    if (client.pollWaiter.timer) {
      clearTimeout(client.pollWaiter.timer);
    }
    client.pollWaiter = null;
  }
}

module.exports = {
  ClientRegistry,
};

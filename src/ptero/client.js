'use strict';

/**
 * Pterodactyl Panel API client (Application API + Client API).
 *
 * Raw Pterodactyl JSON is returned as-is (the usual
 * `{ object, attributes }` / `{ object: 'list', data: [...] }` shapes),
 * so callers read `.data`, `.attributes`, `.meta` exactly like the panel
 * sends them. Endpoints that answer `204 No Content` resolve to `null`.
 */

class PteroError extends Error {
  /**
   * @param {string} message Human readable message (API error details joined).
   * @param {object} [opts]
   * @param {number} [opts.status] HTTP status code (0 for network/timeout).
   * @param {Array}  [opts.errors] Raw `errors` array from the panel, if any.
   * @param {string} [opts.code]   First API error code, if any.
   * @param {Error}  [opts.cause]  Underlying error for network failures.
   */
  constructor(message, { status = 0, errors = [], code = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PteroError';
    this.status = status;
    this.errors = errors;
    this.code = code;
  }
}

const enc = (value) => encodeURIComponent(String(value));

class PteroClient {
  /**
   * @param {object} config
   * @param {string} config.panelUrl  e.g. "https://panel.example.com"
   * @param {string} config.appKey    Application API key (ptla_...)
   * @param {string} config.clientKey Client API key (ptlc_...)
   */
  constructor(config = {}) {
    const { panelUrl, appKey, clientKey } = config;
    if (!panelUrl) throw new Error('PteroClient: config.panelUrl is required.');
    this.panelUrl = String(panelUrl).trim().replace(/\/+$/, '');
    this.appKey = appKey || '';
    this.clientKey = clientKey || '';
    this.timeoutMs = 15_000;
  }

  /**
   * Low level request.
   * @param {'app'|'client'} kind Which API key to use.
   * @param {string} path Path starting with /api/...
   * @param {object} [opts]
   * @param {string} [opts.method='GET']
   * @param {object} [opts.body] JSON body (omit for GET/DELETE).
   * @returns {Promise<object|null>} Parsed JSON, or null on 204/empty body.
   * @throws {PteroError} On non-2xx, timeout, or network failure.
   */
  async request(kind, path, { method = 'GET', body } = {}) {
    const key = kind === 'app' ? this.appKey : this.clientKey;
    if (!key) {
      throw new PteroError(
        `Pterodactyl ${kind === 'app' ? 'Application' : 'Client'} API key is not configured.`,
        { status: 0 },
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    let res;
    try {
      res = await fetch(`${this.panelUrl}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new PteroError(
          `Pterodactyl panel request timed out after ${this.timeoutMs / 1000}s (${method} ${path}).`,
          { status: 0, cause: err },
        );
      }
      throw new PteroError(
        `Could not reach Pterodactyl panel at ${this.panelUrl}: ${err && err.message ? err.message : err}`,
        { status: 0, cause: err },
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text().catch(() => '');
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    if (!res.ok) {
      const errors = json && Array.isArray(json.errors) ? json.errors : [];
      const details = errors
        .map((e) => e && (e.detail || e.code))
        .filter(Boolean)
        .join('; ');
      throw new PteroError(
        details || `Pterodactyl API error ${res.status} (${method} ${path}).`,
        {
          status: res.status,
          errors,
          code: errors.length && errors[0] ? errors[0].code || null : null,
        },
      );
    }

    return json; // null for 204 No Content / empty body
  }

  /** Application API shortcut. */
  app(path, opts) {
    return this.request('app', path, opts);
  }

  /** Client API shortcut. */
  client(path, opts) {
    return this.request('client', path, opts);
  }

  // ---------------------------------------------------------------- status

  /**
   * Panel reachability + totals from list pagination meta.
   * A failing section reports null instead of throwing.
   * @returns {Promise<{ok:boolean, panelUrl:string, serversCount:number|null,
   *                    usersCount:number|null, nodesCount:number|null}>}
   */
  async getPanelStatus() {
    const total = async (path) => {
      try {
        const json = await this.app(path);
        const count = json && json.meta && json.meta.pagination
          ? json.meta.pagination.total
          : null;
        return typeof count === 'number' ? count : null;
      } catch {
        return null;
      }
    };

    const [serversCount, usersCount, nodesCount] = await Promise.all([
      total('/api/application/servers?per_page=1'),
      total('/api/application/users?per_page=1'),
      total('/api/application/nodes?per_page=1'),
    ]);

    return {
      ok: serversCount !== null || usersCount !== null || nodesCount !== null,
      panelUrl: this.panelUrl,
      serversCount,
      usersCount,
      nodesCount,
    };
  }

  // ----------------------------------------------------------------- nodes

  listNodes(page = 1, perPage = 50) {
    return this.app(`/api/application/nodes?page=${enc(page)}&per_page=${enc(perPage)}`);
  }

  getNode(id) {
    return this.app(`/api/application/nodes/${enc(id)}`);
  }

  listAllocations(nodeId, page = 1) {
    return this.app(
      `/api/application/nodes/${enc(nodeId)}/allocations?page=${enc(page)}&per_page=50`,
    );
  }

  // --------------------------------------------------------------- servers

  listServers(page = 1, perPage = 50, filter = '') {
    let path = `/api/application/servers?page=${enc(page)}&per_page=${enc(perPage)}`;
    if (filter) path += `&filter[name]=${enc(filter)}`;
    return this.app(path);
  }

  getServer(appId) {
    return this.app(
      `/api/application/servers/${enc(appId)}?include=user,node,allocations`,
    );
  }

  createServer(data) {
    return this.app('/api/application/servers', { method: 'POST', body: data });
  }

  deleteServer(appId, force = false) {
    const path = `/api/application/servers/${enc(appId)}${force ? '?force=true' : ''}`;
    return this.app(path, { method: 'DELETE' });
  }

  suspendServer(appId) {
    return this.app(`/api/application/servers/${enc(appId)}/suspend`, { method: 'POST' });
  }

  unsuspendServer(appId) {
    return this.app(`/api/application/servers/${enc(appId)}/unsuspend`, { method: 'POST' });
  }

  // ----------------------------------------------------------------- users

  listUsers(page = 1, perPage = 50, filter = '') {
    let path = `/api/application/users?page=${enc(page)}&per_page=${enc(perPage)}`;
    if (filter) {
      // Panel filters users by email / username; pick based on the input.
      const field = String(filter).includes('@') ? 'email' : 'username';
      path += `&filter[${field}]=${enc(filter)}`;
    }
    return this.app(path);
  }

  getUser(id) {
    return this.app(`/api/application/users/${enc(id)}`);
  }

  createUser(data) {
    return this.app('/api/application/users', { method: 'POST', body: data });
  }

  deleteUser(id) {
    return this.app(`/api/application/users/${enc(id)}`, { method: 'DELETE' });
  }

  // ------------------------------------------------------------ nests/eggs

  listNests() {
    return this.app('/api/application/nests?per_page=50');
  }

  listEggs(nestId) {
    return this.app(`/api/application/nests/${enc(nestId)}/eggs?per_page=50`);
  }

  getEgg(nestId, eggId) {
    return this.app(
      `/api/application/nests/${enc(nestId)}/eggs/${enc(eggId)}?include=variables`,
    );
  }

  // ------------------------------------------- client API (server control)
  // `identifier` is the server short UUID, e.g. "a1b2c3d4".

  getResources(identifier) {
    return this.client(`/api/client/servers/${enc(identifier)}/resources`);
  }

  /** @param {'start'|'stop'|'restart'|'kill'} signal */
  power(identifier, signal) {
    return this.client(`/api/client/servers/${enc(identifier)}/power`, {
      method: 'POST',
      body: { signal },
    });
  }

  sendCommand(identifier, command) {
    return this.client(`/api/client/servers/${enc(identifier)}/command`, {
      method: 'POST',
      body: { command },
    });
  }

  /** @returns {Promise<{data:{token:string, socket:string}}>} */
  getWebsocket(identifier) {
    return this.client(`/api/client/servers/${enc(identifier)}/websocket`);
  }

  // -------------------------------------------------------------- databases

  listDatabases(identifier) {
    return this.client(`/api/client/servers/${enc(identifier)}/databases`);
  }

  createDatabase(identifier, { database, remote = '%' } = {}) {
    return this.client(`/api/client/servers/${enc(identifier)}/databases`, {
      method: 'POST',
      body: { database, remote },
    });
  }

  deleteDatabase(identifier, dbId) {
    return this.client(
      `/api/client/servers/${enc(identifier)}/databases/${enc(dbId)}`,
      { method: 'DELETE' },
    );
  }

  // ---------------------------------------------------------------- backups

  listBackups(identifier) {
    return this.client(`/api/client/servers/${enc(identifier)}/backups`);
  }

  createBackup(identifier, name) {
    return this.client(`/api/client/servers/${enc(identifier)}/backups`, {
      method: 'POST',
      body: name ? { name } : {},
    });
  }

  deleteBackup(identifier, backupUuid) {
    return this.client(
      `/api/client/servers/${enc(identifier)}/backups/${enc(backupUuid)}`,
      { method: 'DELETE' },
    );
  }

  restoreBackup(identifier, backupUuid) {
    return this.client(
      `/api/client/servers/${enc(identifier)}/backups/${enc(backupUuid)}/restore`,
      { method: 'POST', body: {} },
    );
  }

  /** @returns {Promise<{attributes:{url:string}}>} Signed download URL. */
  downloadBackup(identifier, backupUuid) {
    return this.client(
      `/api/client/servers/${enc(identifier)}/backups/${enc(backupUuid)}/download`,
    );
  }

  // -------------------------------------------------------------- schedules

  listSchedules(identifier) {
    return this.client(`/api/client/servers/${enc(identifier)}/schedules`);
  }

  executeSchedule(identifier, scheduleId) {
    return this.client(
      `/api/client/servers/${enc(identifier)}/schedules/${enc(scheduleId)}/execute`,
      { method: 'POST', body: {} },
    );
  }

  deleteSchedule(identifier, scheduleId) {
    return this.client(
      `/api/client/servers/${enc(identifier)}/schedules/${enc(scheduleId)}`,
      { method: 'DELETE' },
    );
  }

  // ------------------------------------------------------------------ files

  listFiles(identifier, directory = '/') {
    return this.client(
      `/api/client/servers/${enc(identifier)}/files/list?directory=${enc(directory)}`,
    );
  }
}

module.exports = { PteroClient, PteroError };

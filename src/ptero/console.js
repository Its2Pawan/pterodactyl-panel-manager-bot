'use strict';

/**
 * Fetch recent console output from a Pterodactyl server over the
 * Wings websocket.
 *
 * Flow: ask the panel for a websocket token/socket, connect, send
 * `{event:'auth'}`, on `auth success` ask for `{event:'send logs'}`,
 * collect `console output` events until the timeout, then close and
 * return the last `maxLines` lines with ANSI codes stripped.
 */

const WebSocket = require('ws');

// CSI sequences, OSC sequences, and stray escape characters.
const ANSI_RE = /\u001B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\u001B]*(?:\x07|\u001B\\)|[@-Z\\-_])/g;

function stripAnsi(text) {
  return String(text).replace(ANSI_RE, '').replace(/\r/g, '');
}

/**
 * @param {import('./client').PteroClient} ptero
 * @param {string} identifier Server short UUID.
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=4000] How long to collect output.
 * @param {number} [opts.maxLines=30]    Max lines returned (the latest ones).
 * @returns {Promise<string[]>} Console lines, oldest first.
 * @throws {Error} With a clear message if the token fetch, connection,
 *                 or authentication fails.
 */
async function fetchConsoleLines(ptero, identifier, { timeoutMs = 4000, maxLines = 30 } = {}) {
  let wsInfo;
  try {
    wsInfo = await ptero.getWebsocket(identifier);
  } catch (err) {
    throw new Error(
      `Could not get console websocket for server ${identifier}: ${err && err.message ? err.message : err}`,
    );
  }

  const token = wsInfo && wsInfo.data ? wsInfo.data.token : null;
  const socket = wsInfo && wsInfo.data ? wsInfo.data.socket : null;
  if (!token || !socket) {
    throw new Error(
      `Panel did not return a console websocket token/socket for server ${identifier}.`,
    );
  }

  return new Promise((resolve, reject) => {
    const lines = [];
    let authenticated = false;
    let settled = false;
    let ws;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws && ws.readyState !== WebSocket.CLOSED) ws.close();
      } catch {
        // Socket already gone; nothing to clean up.
      }
      if (err) reject(err);
      else resolve(lines.slice(-maxLines));
    };

    const timer = setTimeout(() => {
      if (!authenticated) {
        finish(new Error(
          `Console websocket for server ${identifier} did not authenticate within ${timeoutMs}ms.`,
        ));
      } else {
        finish(null);
      }
    }, timeoutMs);

    try {
      ws = new WebSocket(socket);
    } catch (err) {
      finish(new Error(
        `Could not connect to console websocket for server ${identifier}: ${err.message}`,
      ));
      return;
    }

    ws.on('open', () => {
      ws.send(JSON.stringify({ event: 'auth', args: [token] }));
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // Ignore non-JSON frames.
      }
      const args = Array.isArray(msg.args) ? msg.args : [];

      switch (msg.event) {
        case 'auth success':
          authenticated = true;
          ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
          break;

        case 'console output':
          for (const chunk of args) {
            for (const line of stripAnsi(chunk).split('\n')) {
              lines.push(line);
            }
          }
          // Keep memory bounded on very chatty consoles; only the
          // latest lines are returned anyway.
          if (lines.length > maxLines * 4) {
            lines.splice(0, lines.length - maxLines * 2);
          }
          break;

        case 'jwt error':
        case 'daemon error':
          finish(new Error(
            `Console websocket error for server ${identifier}: ${args[0] || msg.event}`,
          ));
          break;

        default:
          // status / stats / token expiring / etc. — not needed here.
          break;
      }
    });

    ws.on('error', (err) => {
      if (!authenticated) {
        finish(new Error(
          `Console websocket connection failed for server ${identifier}: ${err.message}`,
        ));
      } else {
        finish(null); // Already have whatever output arrived.
      }
    });

    ws.on('close', () => {
      if (!authenticated) {
        finish(new Error(
          `Console websocket for server ${identifier} closed before authentication.`,
        ));
      } else {
        finish(null);
      }
    });
  });
}

module.exports = { fetchConsoleLines };

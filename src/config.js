'use strict';

/**
 * Central configuration, loaded from environment variables.
 *
 * Requiring this module never throws: `config` is populated best-effort
 * from the current environment. Call `loadConfig()` at startup to
 * re-read the environment and fail fast with a clear error when a
 * required variable is missing.
 *
 * Environment variables:
 *   DISCORD_TOKEN          (required) Discord bot token
 *   CLIENT_ID              (required) Discord application/client ID
 *   GUILD_ID               (optional) Guild ID for guild-scoped slash commands
 *   PREFIX                 (optional) Prefix for prefix commands, default '+'
 *   PTERO_PANEL_URL        (required) Pterodactyl panel base URL
 *   PTERO_APPLICATION_KEY  (required) Pterodactyl Application API key (ptla_...)
 *   PTERO_CLIENT_KEY       (required) Pterodactyl Client API key (ptlc_...)
 *   OWNER_IDS              (optional) Comma-separated Discord user IDs
 *   ADMIN_ROLE_IDS         (optional) Comma-separated Discord role IDs
 */

const REQUIRED_ENV_VARS = [
  'DISCORD_TOKEN',
  'CLIENT_ID',
  'PTERO_PANEL_URL',
  'PTERO_APPLICATION_KEY',
  'PTERO_CLIENT_KEY',
];

/** Parse a comma-separated env value into a clean list of strings. */
function parseIdList(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Trim whitespace and remove any trailing slashes from a URL. */
function normalizePanelUrl(value) {
  if (!value) return '';
  return String(value).trim().replace(/\/+$/, '');
}

/**
 * The live config object. `loadConfig()` mutates this same object so
 * modules that destructured `config` at require time always see the
 * latest values.
 */
const config = {
  token: '',
  clientId: '',
  guildId: null,
  prefix: '+',
  panelUrl: '',
  appKey: '',
  clientKey: '',
  ownerIds: [],
  adminRoleIds: [],
};

/** Read the environment into `config` without validating anything. */
function readEnv() {
  const env = process.env;

  config.token = (env.DISCORD_TOKEN || '').trim();
  config.clientId = (env.CLIENT_ID || '').trim();
  config.guildId = (env.GUILD_ID || '').trim() || null;
  config.prefix = (env.PREFIX || '').trim() || '+';
  config.panelUrl = normalizePanelUrl(env.PTERO_PANEL_URL);
  config.appKey = (env.PTERO_APPLICATION_KEY || '').trim();
  config.clientKey = (env.PTERO_CLIENT_KEY || '').trim();
  config.ownerIds = parseIdList(env.OWNER_IDS);
  config.adminRoleIds = parseIdList(env.ADMIN_ROLE_IDS);

  return config;
}

/**
 * Load and validate configuration from the environment.
 *
 * @returns {typeof config} The populated config object.
 * @throws {Error} Listing every missing required environment variable.
 */
function loadConfig() {
  const missing = REQUIRED_ENV_VARS.filter(
    (name) => !(process.env[name] || '').trim(),
  );

  if (missing.length > 0) {
    throw new Error(
      'Missing required environment variable(s):\n' +
        missing.map((name) => `  - ${name}`).join('\n') +
        '\nSet them in your environment (or .env file) and restart the bot.',
    );
  }

  return readEnv();
}

// Best-effort population on require; validation happens in loadConfig().
readEnv();

module.exports = { loadConfig, config };

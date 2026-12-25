'use strict';

/**
 * Owner/admin permission checks.
 *
 * An admin is either a configured owner (OWNER_IDS) or a guild member
 * holding one of the configured admin roles (ADMIN_ROLE_IDS).
 */

const { errorPanel } = require('../components/ui');

/** True when `userId` is one of the configured owners. */
function isOwner(userId, config) {
  if (!userId || !config || !Array.isArray(config.ownerIds)) return false;
  return config.ownerIds.includes(String(userId));
}

/** Collect role IDs from a member in whatever shape discord.js gives us. */
function memberRoleIds(member) {
  if (!member || !member.roles) return [];

  const cache = member.roles.cache;
  if (cache) {
    // discord.js Collection (Map-like) keyed by role ID.
    if (typeof cache.keys === 'function') return [...cache.keys()].map(String);
    if (Array.isArray(cache)) {
      return cache.map((role) => String(role && role.id ? role.id : role));
    }
  }

  if (Array.isArray(member.roles)) {
    return member.roles.map((role) =>
      String(role && role.id ? role.id : role),
    );
  }

  return [];
}

/**
 * True when the user is an owner or the member holds an admin role.
 * `member` may be null (DMs), in which case only owners pass.
 */
function isAdmin(member, userId, config) {
  if (isOwner(userId, config)) return true;
  if (!config || !Array.isArray(config.adminRoleIds)) return false;
  if (config.adminRoleIds.length === 0) return false;

  const roleIds = memberRoleIds(member);
  return config.adminRoleIds.some((roleId) => roleIds.includes(String(roleId)));
}

/** Pull the acting user's ID out of a command/interaction context. */
function ctxUserId(ctx) {
  if (!ctx) return null;
  return (
    ctx.userId ||
    (ctx.user && ctx.user.id) ||
    (ctx.author && ctx.author.id) ||
    (ctx.member && ctx.member.user && ctx.member.user.id) ||
    (ctx.member && ctx.member.id) ||
    null
  );
}

/**
 * Guard for admin-only actions.
 *
 * @param {object} ctx Context with `member`, a user ID (userId / user /
 *                     author), a `reply(payload)` function and,
 *                     optionally, `config` (falls back to the shared
 *                     config module).
 * @returns {boolean} True when allowed. When not allowed, sends an
 *                    error panel via ctx.reply and returns false.
 */
function assertAdmin(ctx) {
  const config = (ctx && ctx.config) || require('../config').config;

  if (isAdmin(ctx && ctx.member, ctxUserId(ctx), config)) return true;

  if (ctx && typeof ctx.reply === 'function') {
    try {
      const result = ctx.reply(
        errorPanel('You do not have permission to use this.', 'Access Denied'),
      );
      // reply() may return a promise; never let a failed denial crash us.
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    } catch (_) {
      // Denial message could not be sent; still deny.
    }
  }

  return false;
}

module.exports = { isOwner, isAdmin, assertAdmin };

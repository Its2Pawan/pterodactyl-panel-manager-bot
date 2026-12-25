'use strict';

/**
 * In-memory runtime state shared across handlers.
 *
 * wizardSessions: active multi-step wizard flows, keyed by user ID
 *                 (or whatever key the wizard handler chooses).
 * confirmations:  pending confirm/cancel actions, keyed by the
 *                 confirmation ID embedded in button custom IDs.
 */

const wizardSessions = new Map();
const confirmations = new Map();

module.exports = { wizardSessions, confirmations };

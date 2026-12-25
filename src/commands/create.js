'use strict';

/**
 * /create — guided create-server wizard (admin-only).
 *
 * Step 1 (here): pick a node. The remaining steps live in
 * src/handlers/interactions.js under the `wiz:*` custom IDs:
 * allocation → nest → egg → user → limits modal → create.
 *
 * Credit: Its2Pawan
 */

const { panel, errorPanel, truncate } = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');
const { wizardSessions } = require('../utils/state');

function attrs(obj) {
  if (!obj || typeof obj !== 'object') return {};
  return obj.attributes && typeof obj.attributes === 'object'
    ? obj.attributes
    : obj;
}

module.exports = {
  name: 'create',
  aliases: ['createserver', 'newserver'],
  description: 'Create a new server with the guided wizard',
  options: [
    {
      name: 'name',
      type: 'string',
      description: 'Server name (you can still change it in the final step)',
      required: false,
    },
  ],

  async execute(ctx) {
    if (!assertAdmin(ctx)) return;

    const name = (ctx.options.getString('name') || '').trim() || 'My Server';

    try {
      await ctx.defer();

      const res = await ctx.ptero.listNodes(1, 25);
      const nodes = (res && Array.isArray(res.data) ? res.data : []).map(attrs);

      if (nodes.length === 0) {
        await ctx.reply(
          errorPanel(
            'No nodes found on this panel. Add a node first, then run create again.',
            'No Nodes',
          ),
        );
        return;
      }

      wizardSessions.set(String(ctx.user.id), {
        step: 'node',
        data: { name },
        startedAt: Date.now(),
      });

      await ctx.reply(
        panel({
          title: 'Create Server — Step 1/6: Node',
          body: [
            `Server name: **${truncate(name, 80)}** (you can change it in the final step)`,
            '',
            'Pick the node this server will run on:',
            '1. **Node** ← you are here',
            '2. Allocation',
            '3. Nest',
            '4. Egg',
            '5. Owner user',
            '6. Limits (memory / disk / CPU)',
          ].join('\n'),
          selects: [
            {
              id: 'wiz:node',
              placeholder: 'Select a node',
              options: nodes.slice(0, 25).map((node) => ({
                label: truncate(`#${node.id} ${node.name || 'Node'}`, 100),
                value: String(node.id),
                description:
                  truncate(
                    [
                      node.fqdn,
                      node.maintenance_mode ? 'maintenance' : null,
                    ]
                      .filter(Boolean)
                      .join(' · '),
                    100,
                  ) || undefined,
              })),
            },
          ],
          buttons: [{ id: 'act:panel', label: 'Cancel', style: 'secondary' }],
          footer: 'Wizard session expires after 15 minutes of inactivity.',
        }),
      );
    } catch (err) {
      wizardSessions.delete(String(ctx.user.id));
      await ctx.reply(
        errorPanel(`Could not start the create wizard: ${err.message || err}`),
      );
    }
  },
};

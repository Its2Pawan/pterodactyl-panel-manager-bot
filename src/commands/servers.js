'use strict';

/**
 * /servers [search] [page] — paginated server list (10 per page).
 * Alias: +list. Admin only.
 * Pick a server from the select menu (sel:server, value = appId)
 * or page through with act:servers:<page> buttons.
 */

const { panel, errorPanel, truncate } = require('../components/ui');
const { assertAdmin } = require('../utils/permissions');

const PER_PAGE = 10;

function serverStatus(attributes) {
  if (attributes.suspended) return 'Suspended';
  return attributes.status ? truncate(attributes.status, 40) : 'Active';
}

module.exports = {
  name: 'servers',
  aliases: ['list'],
  description: 'List Pterodactyl servers (paginated, optional name search)',
  options: [
    { name: 'search', type: 'string', description: 'Filter servers by name', required: false },
    { name: 'page', type: 'integer', description: 'Page number (default 1)', required: false },
  ],

  async execute(ctx) {
    if (!await assertAdmin(ctx)) return;
    try {
      let search = ctx.options.getString('search');
      let page = ctx.options.getInteger('page');

      // Prefix form "+servers 2" maps the number onto `search`; treat a
      // purely numeric search with no page as a page number instead.
      if (page == null && search != null && /^\d+$/.test(String(search).trim())) {
        page = parseInt(search, 10);
        search = null;
      }
      page = Number.isInteger(page) && page > 0 ? page : 1;
      search = search ? String(search).trim() : '';

      await ctx.defer();
      const res = await ctx.ptero.listServers(page, PER_PAGE, search);
      const servers = res && Array.isArray(res.data) ? res.data : [];
      const pagination = (res && res.meta && res.meta.pagination) || {};
      const currentPage = pagination.current_page || page;
      const totalPages = pagination.total_pages || 1;
      const total = typeof pagination.total === 'number' ? pagination.total : servers.length;

      const lines = servers.map((server) => {
        const a = (server && server.attributes) || {};
        return (
          `**#${a.id} ${truncate(a.name || 'Unnamed server', 60)}** · ${serverStatus(a)}\n` +
          `-# \`${truncate(a.identifier || 'unknown', 40)}\``
        );
      });

      const selects = servers.length > 0
        ? [{
            id: 'sel:server',
            placeholder: 'Select a server to manage…',
            options: servers.map((server) => {
              const a = (server && server.attributes) || {};
              return {
                label: truncate(`#${a.id} ${a.name || 'Unnamed server'}`, 100),
                value: String(a.id),
                description: truncate(`${serverStatus(a)} · ${a.identifier || ''}`, 100),
              };
            }),
          }]
        : [];

      await ctx.reply(panel({
        title: search ? `Servers matching "${truncate(search, 60)}"` : 'Servers',
        body: servers.length > 0
          ? truncate(lines.join('\n'), 3500)
          : (search
              ? `No servers match "${truncate(search, 60)}".`
              : 'No servers found on this panel.'),
        selects,
        buttons: [
          {
            id: `act:servers:${Math.max(1, currentPage - 1)}`,
            label: '◀ Previous',
            style: 'secondary',
            disabled: currentPage <= 1,
          },
          {
            id: `act:servers:${Math.min(totalPages, currentPage + 1)}`,
            label: 'Next ▶',
            style: 'secondary',
            disabled: currentPage >= totalPages,
          },
        ],
        footer: `Page ${currentPage} of ${totalPages} · ${total} server${total === 1 ? '' : 's'} total`,
      }));
    } catch (err) {
      await ctx.reply(errorPanel(truncate(`Failed to list servers: ${err.message}`, 500)));
    }
  },
};

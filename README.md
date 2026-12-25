# Pterodactyl Panel Manager Discord Bot — Components V2

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![discord.js](https://img.shields.io/badge/discord.js-v14-5865F2?logo=discord&logoColor=white)](https://discord.js.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/Its2Pawan/pterodactyl-panel-manager-bot?style=social)](https://github.com/Its2Pawan/pterodactyl-panel-manager-bot)

A **Discord bot** and full **Pterodactyl panel manager** built with **discord.js v14** and Discord's **Components V2** UI. Manage your whole Pterodactyl Panel — servers, nodes, users, backups, databases and more — without leaving Discord. It talks to the official **Pterodactyl API** (Application API + Client API + console websocket), so it works with any standard Pterodactyl Panel install and turns Discord into a fast, button-driven **server manager** for hosting owners, staff teams and community admins.

Every command works two ways: as a classic prefix command (`+panel`) and as a slash command (`/panel`). All panels, lists and confirmations are rendered as native Components V2 containers with buttons, select menus and pagination — no embeds, no clutter.

## Features

- **Panel overview / status** — panel health, totals for servers, users and nodes at a glance.
- **Server management** — paginated server list, per-server control panel with live state.
- **Power actions** — start, stop, restart and kill servers from Discord buttons.
- **Live console** — stream server console output over the Pterodactyl websocket and send console commands.
- **Resource monitoring** — CPU, RAM, disk and network usage per server.
- **Server create wizard** — guided step-by-step server creation (owner, node, allocation, egg, limits) inside Discord.
- **User management** — list, view and manage panel users (Application API).
- **Node management** — nodes, locations, allocations and node status.
- **Databases** — view and manage server databases.
- **Backups** — list, create, restore and delete server backups.
- **Schedules** — view and manage server schedules and tasks.
- **Allocations** — assign and remove IP/port allocations.
- **Eggs & nests** — browse nests and eggs when creating servers.
- **Hybrid commands** — every command works with the `+` prefix *and* as a slash command.
- **Owner / admin permissions** — only bot owners (`OWNER_IDS`) and configured admin roles (`ADMIN_ROLE_IDS`) can run panel-management commands; everyone else is turned away safely.
- **Components V2 UI** — modern containers, text displays, separators, buttons and select menus everywhere.

## Requirements

- **Node.js 18 or newer** (check with `node --version`)
- A **Discord bot application** — create one at the [Discord Developer Portal](https://discord.com/developers/applications)
- A running **Pterodactyl Panel** (v1.x) that the bot host can reach over HTTPS
- A Pterodactyl **Application API key** and a **Client API key** (see [Pterodactyl API keys](#pterodactyl-api-keys) below)
- The bot invited to your Discord server with the `bot` and `applications.commands` scopes

## Installation

```bash
# 1. Clone the repository
git clone https://github.com/Its2Pawan/pterodactyl-panel-manager-bot.git
cd pterodactyl-panel-manager-bot

# 2. Install dependencies
npm install

# 3. Create your config
cp .env.example .env
#    ...then edit .env and fill in every value (see the table below)

# 4. Register slash commands with Discord
npm run deploy

# 5. (Optional) Syntax-check every source file
npm run check

# 6. Start the bot
npm start
```

> **Tip:** set `GUILD_ID` in `.env` while developing — guild slash commands appear instantly. Leave it empty for global registration in production (global commands can take up to ~1 hour to show up).

## Configuration (`.env`)

| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | Yes | Discord bot token. Developer Portal → your app → **Bot** → Reset Token. |
| `CLIENT_ID` | Yes | Discord application ID. Developer Portal → your app → **General Information** → Application ID. Used to register slash commands. |
| `GUILD_ID` | No | Guild (server) ID for instant slash-command registration during development. Empty = global commands. |
| `PREFIX` | No | Prefix for text commands. Default: `+` (e.g. `+panel`, `+servers`). |
| `PTERO_PANEL_URL` | Yes | Your Pterodactyl Panel URL, no trailing slash. Example: `https://panel.example.com`. |
| `PTERO_APPLICATION_KEY` | Yes | Pterodactyl **Application API** key (admin-level). See below. |
| `PTERO_CLIENT_KEY` | Yes | Pterodactyl **Client API** key (account-level). See below. |
| `OWNER_IDS` | Yes | Comma-separated Discord user IDs with full access. Example: `111111111111111111,222222222222222222`. |
| `ADMIN_ROLE_IDS` | No | Comma-separated Discord role IDs allowed to use admin commands. |

### Pterodactyl API keys

This bot uses both Pterodactyl APIs, so you need two keys:

**Application API key** (`PTERO_APPLICATION_KEY`) — admin-level access used for users, nodes, allocations, eggs/nests and creating servers.

1. Open your panel and click the **Admin** (wrench) icon.
2. Go to **Application API** → **Create New**.
3. Give it a description (e.g. `Discord Panel Manager`) and create the key.
4. Copy the key into `.env`. It is only shown once.

**Client API key** (`PTERO_CLIENT_KEY`) — account-level access used for power actions, the live console websocket, resource usage, backups, databases and schedules.

1. Log in to the panel with an **admin account** (so the bot can manage every server).
2. Click your avatar (top right) → **Account** → **API Credentials**.
3. Create a new key and copy it into `.env`.

> **Security:** both keys are effectively full control of your panel. Never commit `.env`, never paste keys in Discord, and rotate them immediately if they leak.

## Commands

Every command works as a prefix command (`+command`) and as a slash command (`/command`). Panel-management commands are **admin-only** (bot owners + `ADMIN_ROLE_IDS` roles); `help` is visible to everyone.

| Command | Aliases | Options | Permission | Description |
| --- | --- | --- | --- | --- |
| `+help` / `/help` | `menu`, `commands` | — | Everyone | Show the Components V2 command menu with quick buttons to Panel, Servers and Nodes. |
| `+panel` / `/panel` | `status`, `health` | — | Admin | Panel status overview: panel URL, server/user/node totals and a nodes summary, with buttons into every section. |
| `+servers` / `/servers` | `list` | `search` (string, optional), `page` (integer, optional) | Admin | Paginated list of all Pterodactyl servers, optionally filtered by name; pick one to open its control panel. |
| `+server` / `/server` | `info`, `srv` | `id` (integer, required), `action` (string, optional), `command` (string, optional) | Admin | Manage one server by application ID: `info`, power actions (`start`, `stop`, `restart`, `kill`), live `console` (send a command with `command:`) and `resources`. |
| `+create` / `/create` | `createserver`, `newserver` | `name` (string, optional) | Admin | Guided wizard to create a new server (owner, node, allocation, egg/nest, resource limits). |
| `+admin` / `/admin` | — | `section` (string, required), `id` (string, optional), `extra` (string, optional) | Admin | Admin sections: nodes, users, nests, eggs, allocations, databases, backups and schedules (see below). |

### Admin sections (`/admin section:…`)

One command, every admin area — also reachable from the panel buttons:

| Section | Usage | Description |
| --- | --- | --- |
| `nodes` | `/admin section:nodes` | List nodes with status and summary. |
| `users` | `/admin section:users extra:<search>` | List panel users, optionally filtered by search text. |
| `user` | `/admin section:user id:<userId>` | View one user's details (email, root admin, 2FA, language…). |
| `createuser` | `/admin section:createuser extra:username\|email\|first\|last\|password` | Create a new panel user. |
| `nests` | `/admin section:nests` | List nests. |
| `eggs` | `/admin section:eggs id:<nestId>` | List eggs inside a nest. |
| `allocations` | `/admin section:allocations id:<nodeId>` | List a node's IP/port allocations. |
| `databases` | `/admin section:databases id:<server identifier>` | List a server's databases. |
| `backups` | `/admin section:backups id:<server identifier>` | List a server's backups. |
| `schedules` | `/admin section:schedules id:<server identifier>` | List a server's schedules.

## Components V2 UI

The entire interface uses Discord **Components V2** (discord.js v14 builders: `ContainerBuilder`, `TextDisplayBuilder`, `SeparatorBuilder`, buttons and select menus, sent with the `IsComponentsV2` flag):

- One clean container per screen — title, content, divider, actions.
- Buttons for navigation and power actions, select menus for picking servers/users/nodes.
- Pagination buttons on long lists (servers, users, nodes, backups…).
- Confirmation screens before destructive actions like deleting a server, user or backup.
- No embeds and no external images — fast, native and readable on mobile and desktop.

## Project structure

```text
pterodactyl-panel-manager-bot/
├── deploy-commands.js        # Registers slash commands (npm run deploy)
├── package.json
├── .env.example              # Copy to .env and fill in your keys
├── LICENSE                   # MIT
├── README.md
├── scripts/
│   └── check.js              # node --check on every source file (npm run check)
└── src/
    ├── index.js              # Bot entry point (npm start)
    ├── config.js             # Loads and validates .env config
    ├── commands/             # Hybrid +prefix / slash commands
    │   ├── help.js           # Command menu (everyone)
    │   ├── panel.js          # Panel status / health (admin)
    │   ├── servers.js        # Server list + search (admin)
    │   ├── server.js         # Single-server control (admin)
    │   ├── create.js         # Server create wizard (admin)
    │   └── admin.js          # Admin sections: nodes/users/eggs/backups/… (admin)
    ├── components/
    │   └── ui.js             # Components V2 panel builders
    ├── handlers/
    │   └── interactions.js   # Button / select-menu / modal routing
    ├── ptero/
    │   ├── client.js         # Pterodactyl Application + Client API client
    │   └── console.js        # Live console websocket
    └── utils/
        ├── logger.js         # Console logger
        ├── permissions.js    # Owner / admin checks
        └── state.js          # In-memory wizard / session state
```

## FAQ

**Is my Discord token / are my API keys safe?**
Keys live only in your local `.env` file, which is git-ignored and never sent anywhere except Discord and your own panel. Never commit `.env` or share keys in chat. If a key leaks, reset it immediately (Discord token in the Developer Portal, Pterodactyl keys in the panel) and update `.env`.

**What is the difference between the Client key and the Application key?**
The **Application API** is the admin API — users, nodes, allocations, eggs/nests and server creation. The **Client API** is the account API — power actions, console, resources, backups, databases and schedules for servers the key's account can access. This bot needs both: the Application key for panel administration and an admin account's Client key for day-to-day server control.

**How does the live console work?**
The bot requests a websocket token from the Client API (`/api/client/servers/{id}/websocket`) and connects to your panel's Wings daemon over `wss://`. Console output is streamed into Discord and commands you type are sent back the same way. Your panel/Wings must be reachable from the bot host and use valid TLS for the websocket to connect.

**Slash commands don't show up. Why?**
Run `npm run deploy` after changing commands. Guild commands (`GUILD_ID` set) appear instantly; global commands can take up to ~1 hour. Also make sure the bot was invited with the `applications.commands` scope and `CLIENT_ID` in `.env` matches your application.

**Who can use the admin commands?**
Only Discord user IDs in `OWNER_IDS` and members with a role in `ADMIN_ROLE_IDS`. Everyone else can see `+help` but cannot open the panel manager. Keep the admin role list tight — these commands can delete servers and users.

**Does it work with a panel behind Cloudflare / a reverse proxy?**
Yes, as long as `PTERO_PANEL_URL` is reachable over HTTPS and the console websocket (`wss://`) is allowed through your proxy. If the console fails while everything else works, check websocket proxying first.

## Topics

Suggested GitHub topics for this repository:

`discord-bot` · `pterodactyl` · `pterodactyl-panel` · `panel-manager` · `components-v2` · `discord-js` · `server-manager` · `hosting` · `pterodactyl-api` · `discordjs-v14` · `game-server` · `nodejs`

## Links

- GitHub: [github.com/Its2Pawan](https://github.com/Its2Pawan)
- Website: [its2pawan.us.ci](https://its2pawan.us.ci)
- Repository: [github.com/Its2Pawan/pterodactyl-panel-manager-bot](https://github.com/Its2Pawan/pterodactyl-panel-manager-bot)

## License

Released under the [MIT License](LICENSE).

---

Built by [Its2Pawan](https://github.com/Its2Pawan).

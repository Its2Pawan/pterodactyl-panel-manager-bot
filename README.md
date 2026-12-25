# Pterodactyl Panel Manager + Billing Discord Bot — Components V2

**Version 2.1.0** · Node.js >= 22 · discord.js v14 · Components V2 · MIT License

A **Discord bot** that is both a full **Pterodactyl panel manager** and a **Paymenter-style billing system**, built with **discord.js v14** and Discord's **Components V2** UI. Admins manage the whole Pterodactyl Panel — servers, nodes, users, backups, databases and more — without leaving Discord. Customers register an account, verify it with a Discord DM / email OTP, top up a wallet through **Razorpay, Stripe, Adyen, FamGateway or manual UPI**, buy a plan from the shop, and their server is provisioned automatically on your panel. Amounts can be shown and charged in the customer's own display currency (default **INR ₹**), while wallet credit is always stored in INR paise.

It talks to the official **Pterodactyl API** (Application API + Client API + console websocket), so it works with any standard Pterodactyl Panel install and turns Discord into a fast, button-driven **server manager + hosting storefront** for hosting owners, staff teams and community admins.

Every command works two ways: as a classic prefix command (`+shop`) and as a slash command (`/shop`). All panels, lists and confirmations are rendered as native Components V2 containers with buttons, select menus, modals and pagination — no embeds, no clutter.

> **Status (v2.1):** a mock test script for the gateway/currency flows is included (`node scripts/test-gateways.js`, dummy keys, no network), but this build has **not yet been live-tested against a real Pterodactyl panel or a live gateway account**. Use gateway test/sandbox keys first, test with a throwaway plan/user and a small amount, and only then take real payments.

## Features

### Billing (for everyone)

- **Account registration** — `+register` creates a billing account *and* a matching Pterodactyl panel user in one modal (username, email, password).
- **OTP verification** — 6-digit codes via **Discord DM** and, when SMTP is configured, **email**. Codes are hashed, expire in 10 minutes, allow 5 attempts, and resending has a 60-second cooldown.
- **Plans / shop** — admins define plans (price, duration, RAM/CPU/disk, databases/backups/allocations, egg/nest/node, stock); customers browse them in `+shop` and buy with wallet balance.
- **Automatic provisioning** — buying a plan deducts the wallet atomically, creates the order + invoice, picks a free allocation and creates the server on the panel. If provisioning fails, the customer is auto-refunded.
- **Wallet** — balance, transaction history, pending top-ups and display-currency choice, all in `+wallet` (`/wallet topup`, `/wallet currency`).
- **Payment gateways (v2.1)** — **Razorpay** and **FamGateway** (INR), **Stripe** and **Adyen** (INR/USD/EUR/GBP/JPY). The customer picks a gateway, pays through the payment link/QR, and the wallet is credited automatically once the payment is confirmed by webhook or by the **Check Payment** polling fallback. A gateway only appears when its keys are set in `.env`; with no keys configured, manual UPI still works.
- **Manual UPI top-ups** — customers request a top-up (your `UPI_ID` is shown, they add the UTR/reference as a note), admins approve/reject with one button, the wallet is credited and the customer is DM'd. This stays available as the admin-reviewed fallback.
- **Currencies** — seeded with INR (₹, the default), USD, EUR, GBP and JPY (zero-decimal: whole yen, no paise/cents). Admins manage the default currency, rates and enabled currencies with `/billing currency`; customers pick their own display currency with `/wallet currency`. Rates are admin-set starting values, **not live exchange rates** — review them before charging in a foreign currency. Wallet credit is always converted to and stored as INR paise.
- **Redeem codes** — admins generate codes (amount, max uses, expiry); customers redeem them into wallet balance.
- **Renewals** — `+services` lists a customer's servers with expiry countdowns and one-tap **Renew** buttons; renewal extends the expiry from the current end date.
- **Orders & invoices** — `+orders` / `+invoices` show full billing history, with per-order and per-invoice detail views.
- **Expiry handling** — an hourly check expires services past their date and (with `SUSPEND_ON_EXPIRY=true`) suspends the server and DMs the customer.
- **Audit log** — registrations, purchases, top-up reviews, refunds and suspensions are logged to `LOG_CHANNEL_ID`; top-up requests land in `ADMIN_CHANNEL_ID` with approve/reject buttons.

### Billing admin

- **Admin dashboard** — users, revenue, orders, active services, pending top-ups, plan count, and config health (UPI/SMTP/email verification) via `+billing`.
- **Plan management** — `+plan` create/edit wizard (3 modal steps), list, enable/disable and delete plans.
- **User management** — look up billing users, adjust balances (add/remove/set), suspend/unsuspend a user and all their servers.
- **Refunds** — refund a service to the customer's wallet, mark the order refunded, and suspend or delete the server.
- **SMTP test** — verify your mail setup from Discord before customers rely on it.

### Panel manager (admin)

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

### Platform

- **Hybrid commands** — every command works with the `+` prefix *and* as a slash command.
- **Owner / admin permissions** — panel-management and billing-admin commands are limited to bot owners (`OWNER_IDS`) and configured admin roles (`ADMIN_ROLE_IDS`); billing commands are open to everyone with a verified account, and customers only ever see their own data.
- **Components V2 UI** — modern containers, text displays, separators, buttons, select menus and modals everywhere.
- **Zero-database-server storage** — billing data lives in a local SQLite file via Node's built-in `node:sqlite` (no native builds, nothing extra to install).

## How billing works

```text
Customer                     Bot                          Gateway / Admin
   │  +register (modal)        │                               │
   ├──────────────────────────►│ creates panel user + account  │
   │  OTP via DM / email       │                               │
   │◄──────────────────────────┤                               │
   │  +verify <code>           │                               │
   ├──────────────────────────►│ account verified              │
   │  /wallet topup 100        │ gateway select panel          │
   ├──────────────────────────►│ Razorpay/Stripe/Adyen/        │
   │  pick gateway             │ FamGateway/manual UPI         │
   ├──────────────────────────►│ creates payment, shows        │
   │  payment link / QR        │ link or QR + Check Payment    │
   │◄──────────────────────────┤                               │
   │  pay at the gateway ─────────────────────────────────────►│
   │                           │ webhook (signed) ─────────────┤
   │                           │ or Check Payment polling      │
   │  DM: balance added        │ wallet credited exactly once  │
   │◄──────────────────────────┤ (duplicate webhooks ignored)  │
   │  +shop → Buy plan         │ deducts wallet, order+invoice │
   ├──────────────────────────►│ creates server on panel ─────►│ Pterodactyl
   │  +services / Renew        │ expiry tracked hourly         │
```

1. **Register & verify** — `+register`, then enter the OTP from DM/email with `+verify`.
2. **Top up** — `/wallet topup <amount>` (or `+wallet topup`, or the Top Up button), then pick a payment method from the gateway select panel. Automatic gateways open a payment link/QR; manual UPI shows your `UPI_ID` and waits for admin approval.
3. **Payment confirmed** — a signed gateway webhook credits the wallet, or the customer presses **Check Payment** and the bot polls the gateway. Either way the payment can credit the wallet **exactly once**: duplicate webhooks, retries and webhook-plus-polling races are recognised and ignored, never double-credited.
4. **Buy** — `+shop`, pick a plan, confirm. The server is created on the panel under the customer's own panel account.
5. **Renew** — before expiry, `+services` → **Renew**. Expired services are suspended automatically (configurable).

## Payment gateways and currencies (v2.1)

### Top-up flow

```text
/wallet topup -> amount -> gateway select -> payment link / QR
              -> pay -> webhook OR Check Payment (polling)
              -> signature/status verified -> wallet credited once
```

- Only gateways whose keys are present in `.env` are offered. Manual UPI is always available as the fallback.
- The payment panel shows the amount in the customer's display currency, the INR amount that will be credited, the gateway, the payment link/QR and a **Check Payment** button.
- Crediting is idempotent: the payment record flips to credited in the same database transaction that adds the balance, so a second webhook for the same payment is acknowledged but credits nothing.

### Currency system

| Piece | How it works |
| --- | --- |
| Default currency | **INR (₹)** out of the box (`DEFAULT_CURRENCY=INR` in `.env`). Admins can change the default from Discord. |
| Seeded currencies | INR ₹, USD $, EUR €, GBP £, JPY ¥. JPY is zero-decimal — amounts are whole yen. |
| Admin currency controls | `/billing currency` — view currencies, set the default, edit the rate to INR, enable/disable a currency. |
| User display currency | `/wallet currency` — each customer picks how amounts are shown and charged to them. It never changes what the wallet stores. |
| Wallet credit | Always **INR paise**. A USD/JPY payment is converted at the admin-set rate when the payment is created, and that INR amount is what gets credited. |
| Rates | Admin-editable starting values seeded in the database. They are **not fetched live** — set them to rates you are happy to honour. |
| Gateway currencies | Razorpay and FamGateway charge INR. Stripe and Adyen can charge INR, USD, EUR, GBP and JPY. Manual UPI is INR. |

### Gateway setup

Secrets go in `.env` **only** — never in code, the README, Discord or a commit. Start with each gateway's test/sandbox keys, run a small top-up end to end, then switch to live keys. Uncomment the matching block in `.env.example` for every gateway you enable.

**Razorpay (INR)**

1. Razorpay Dashboard → **Settings → API Keys** → generate a key pair. Copy the Key Id to `RAZORPAY_KEY_ID` and the Key Secret to `RAZORPAY_KEY_SECRET`.
2. Dashboard → **Settings → Webhooks** → add `https://your-domain.example/webhooks/razorpay`, subscribe to the payment/payment-link events, and copy the webhook secret to `RAZORPAY_WEBHOOK_SECRET`.
3. Set `PAYMENT_RETURN_URL` to a public HTTPS page customers land on after paying.

**Stripe**

1. Stripe Dashboard → **Developers → API keys** → copy the Secret key to `STRIPE_SECRET_KEY` (use a test-mode `sk_test_...` key first).
2. **Developers → Webhooks → Add endpoint** → `https://your-domain.example/webhooks/stripe`, select the checkout/payment events, and copy the endpoint signing secret to `STRIPE_WEBHOOK_SECRET`.
3. Set `STRIPE_SUCCESS_URL` and `STRIPE_CANCEL_URL` (or just `PAYMENT_RETURN_URL` as the fallback success URL).

**Adyen**

1. Adyen Customer Area → **Developers → API credentials** → create/copy the API key into `ADYEN_API_KEY`, and put your merchant account name in `ADYEN_MERCHANT_ACCOUNT`.
2. **Developers → Webhooks** → add a standard notification webhook pointing at `https://your-domain.example/webhooks/adyen` and copy its HMAC key to `ADYEN_HMAC_KEY`.
3. Keep `ADYEN_ENV=test` while testing; set `ADYEN_ENV=live` only for the live account. Set `ADYEN_RETURN_URL` (or `PAYMENT_RETURN_URL`) for the post-payment return.

**FamGateway (INR)**

1. In your FamGateway dashboard/API settings, copy the API key to `FAMGATEWAY_API_KEY`.
2. Register the webhook URL `https://your-domain.example/webhooks/famgateway` and copy the webhook secret to `FAMGATEWAY_WEBHOOK_SECRET`.
3. Set `PAYMENT_RETURN_URL` for the post-payment return.

**Manual UPI (fallback, no gateway account)**

1. Set `UPI_ID` in `.env` (for example `yourname@okhdfcbank`).
2. Customers pay to that UPI ID and add the UTR/reference as a note; an admin approves or rejects the request from `ADMIN_CHANNEL_ID`. Always match the UTR in your UPI app before approving — a customer can type any note.

### Webhooks

Set `WEBHOOK_PORT` in `.env` (the example uses `8787`) to start the webhook HTTP server, then expose that port through your HTTPS reverse proxy. Register these URLs in the gateway dashboards:

| Gateway | Webhook URL |
| --- | --- |
| Razorpay | `https://your-domain.example/webhooks/razorpay` |
| Stripe | `https://your-domain.example/webhooks/stripe` |
| Adyen | `https://your-domain.example/webhooks/adyen` |
| FamGateway | `https://your-domain.example/webhooks/famgateway` |

- `GET /health` on the same port returns a small JSON ok response for proxy/uptime checks.
- Every webhook is verified against its gateway signature over the **raw request body** before anything is credited. A bad signature is rejected; secrets and signatures are never logged or returned.
- Duplicate deliveries are safe: they are acknowledged so the gateway stops retrying, but the wallet is credited only once.
- Keep the webhook port behind HTTPS. Do not expose it as plain public HTTP with live keys.

### Polling fallback (no webhook yet)

Webhooks need a public HTTPS URL, which not every host has. Without one, top-ups still complete: after paying, the customer presses **Check Payment** on the payment panel and the bot polls the gateway for that payment's status, crediting the wallet once the gateway reports it paid. Pending payments can be re-checked the same way, so a missed or delayed webhook never strands a paid top-up. Manual UPI has no polling — it waits for admin approval.

### Gateway and currency commands

| Command | Who | What it does |
| --- | --- | --- |
| `/wallet topup` | Verified customer | Start a top-up: amount, then gateway select, then payment link/QR. |
| `/wallet currency` | Verified customer | Pick your display/payment currency. |
| `/billing gateways` | Admin | Show which gateways are configured/enabled and which env keys are still missing (names only, never secret values). |
| `/billing currency` | Admin | View currencies and rates, set the default currency, edit rates, enable/disable currencies. |

The same actions work with the `+` prefix (`+wallet topup`, `+wallet currency`, `+billing gateways`, `+billing currency`). Run `npm run deploy` after updating so the new slash options register.

## Requirements

- **Node.js 22 or newer** (check with `node --version`) — required for the built-in `node:sqlite` billing database
- A **Discord bot application** — create one at the [Discord Developer Portal](https://discord.com/developers/applications)
- A running **Pterodactyl Panel** (v1.x) that the bot host can reach over HTTPS
- A Pterodactyl **Application API key** and a **Client API key** (see [Pterodactyl API keys](#pterodactyl-api-keys) below)
- The bot invited to your Discord server with the `bot` and `applications.commands` scopes
- *(Optional, for email verification)* an **SMTP account** — without it, OTPs go by Discord DM only
- *(Optional, for automatic top-ups)* an account with **Razorpay, Stripe, Adyen and/or FamGateway** — enable only the gateways you configure; manual UPI needs no gateway account
- *(Optional, for webhooks)* a **public HTTPS domain** reverse-proxying `WEBHOOK_PORT` — without it, customers confirm payments with the Check Payment polling button instead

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

**First-run checklist**

1. Start the bot once — the SQLite billing database is created automatically at `DB_PATH`.
2. Create your first plan with `+plan create` (you need a nest, egg and node ID from the panel, and a free allocation on that node).
3. Register yourself with `+register` + `+verify`, top up a small amount, approve it from `ADMIN_CHANNEL_ID`, and buy the plan to smoke-test provisioning before opening to customers.
4. For gateways: put **test/sandbox keys** in `.env`, check `/billing gateways` shows the gateway enabled, run one small `/wallet topup` through the payment link, and confirm the wallet credits once (webhook or Check Payment) before switching to live keys. Review the seeded currency rates in `/billing currency` — they are starting values, not live rates.

## Configuration (`.env`)

| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | Yes | Discord bot token. Developer Portal → your app → **Bot** → Reset Token. |
| `CLIENT_ID` | Yes | Discord application ID. Developer Portal → your app → **General Information** → Application ID. Used to register slash commands. |
| `GUILD_ID` | No | Guild (server) ID for instant slash-command registration during development. Empty = global commands. |
| `PREFIX` | No | Prefix for text commands. Default: `+` (e.g. `+panel`, `+shop`). |
| `PTERO_PANEL_URL` | Yes | Your Pterodactyl Panel URL, no trailing slash. Example: `https://panel.example.com`. |
| `PTERO_APPLICATION_KEY` | Yes | Pterodactyl **Application API** key (admin-level). See below. |
| `PTERO_CLIENT_KEY` | Yes | Pterodactyl **Client API** key (account-level). See below. |
| `OWNER_IDS` | Yes | Comma-separated Discord user IDs with full access. Example: `111111111111111111,222222222222222222`. |
| `ADMIN_ROLE_IDS` | No | Comma-separated Discord role IDs allowed to use admin commands. |
| `DB_PATH` | No | SQLite billing database path. Default: `./data/billing.db` (created automatically; git-ignored). |
| `DEFAULT_CURRENCY` | No | Default currency code. Default: `INR` (₹). Wallet credit is always INR paise; this and each user's `/wallet currency` choice control display/charge currency. Legacy `CURRENCY` is still read as a fallback. |
| `UPI_ID` | No | Your UPI ID for manual top-ups (always available as the fallback). Example: `yourname@okhdfcbank`. |
| `ADMIN_CHANNEL_ID` | No | Channel where top-up approval requests are posted with Approve/Reject buttons. |
| `LOG_CHANNEL_ID` | No | Channel for the billing audit log (registrations, purchases, refunds…). |
| `EMAIL_VERIFICATION` | No | `auto` (default: email OTP when SMTP is configured, else Discord DM OTP), `required` (email OTP always — SMTP must be set), or `off`. |
| `SUSPEND_ON_EXPIRY` | No | Suspend a customer's server when their service expires. Default: `true`. |
| `SMTP_HOST` | No | SMTP server for verification emails, e.g. `smtp.gmail.com`. Leave blank to use DM OTP only. |
| `SMTP_PORT` | No | SMTP port. Default: `587` (STARTTLS). Port `465` usually needs `SMTP_SECURE=true`. |
| `SMTP_SECURE` | No | Use implicit TLS for SMTP. Default: `false`. |
| `SMTP_USER` | No | SMTP username (usually the sending email address). |
| `SMTP_PASS` | No | SMTP password / app password. Keep secret — never commit `.env`. |
| `SMTP_FROM` | No | From address for outgoing mail, e.g. `RozHost <no-reply@example.com>`. Blank = `SMTP_USER`. |

#### Payment gateway variables (all optional, `.env` only)

A gateway stays disabled until its required keys are set. Secrets must live in `.env` only — never commit them or paste them in Discord.

| Variable | Gateway | Description |
| --- | --- | --- |
| `WEBHOOK_PORT` | All | Port for the webhook HTTP server, e.g. `8787`. Unset = no webhook server; Check Payment polling still works. Expose it only through an HTTPS reverse proxy. |
| `PAYMENT_RETURN_URL` | All | Public HTTPS page customers return to after paying; fallback success/return URL for every gateway. |
| `RAZORPAY_KEY_ID` | Razorpay | Key Id from Razorpay Dashboard → Settings → API Keys. |
| `RAZORPAY_KEY_SECRET` | Razorpay | Key Secret from the same page. Keep secret. |
| `RAZORPAY_WEBHOOK_SECRET` | Razorpay | Webhook secret for `POST /webhooks/razorpay`. |
| `STRIPE_SECRET_KEY` | Stripe | Secret key from Stripe Dashboard → Developers → API keys (`sk_test_...` while testing). |
| `STRIPE_WEBHOOK_SECRET` | Stripe | Endpoint signing secret for `POST /webhooks/stripe`. |
| `STRIPE_SUCCESS_URL` | Stripe | Checkout success URL (falls back to `PAYMENT_RETURN_URL`). |
| `STRIPE_CANCEL_URL` | Stripe | Checkout cancel URL. |
| `ADYEN_API_KEY` | Adyen | API key from Adyen Customer Area → Developers → API credentials. |
| `ADYEN_MERCHANT_ACCOUNT` | Adyen | Your Adyen merchant account name. |
| `ADYEN_HMAC_KEY` | Adyen | Webhook HMAC key for `POST /webhooks/adyen`. |
| `ADYEN_RETURN_URL` | Adyen | Return URL after payment (falls back to `PAYMENT_RETURN_URL`). |
| `ADYEN_ENV` | Adyen | `test` (default) or `live`. |
| `FAMGATEWAY_API_KEY` | FamGateway | API key from your FamGateway dashboard/API settings. |
| `FAMGATEWAY_WEBHOOK_SECRET` | FamGateway | Webhook secret for `POST /webhooks/famgateway`. |

### Pterodactyl API keys

This bot uses both Pterodactyl APIs, so you need two keys:

**Application API key** (`PTERO_APPLICATION_KEY`) — admin-level access used for users, nodes, allocations, eggs/nests and creating servers (including billing provisioning).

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

Every command works as a prefix command (`+command`) and as a slash command (`/command`).

### Billing commands (everyone — verified account required where noted)

| Command | Aliases | Options | Permission | Description |
| --- | --- | --- | --- | --- |
| `+help` / `/help` | `menu`, `commands` | — | Everyone | Show the Components V2 command menu with Shop/Wallet/Services shortcuts. |
| `+register` / `/register` | `signup`, `join` | — (modal) | Everyone | Create your panel + billing account (username, email, password). |
| `+verify` / `/verify` | `otp` | `code` (string, optional) | Everyone | Verify your account with the 6-digit OTP from DM/email; no code opens the verify panel. |
| `+account` / `/account` | `profile`, `me` | — | Everyone | Your account, verification status and wallet balance. |
| `+wallet` / `/wallet` | `bal`, `balance` | `action` (`balance`\|`history`\|`topup`\|`redeem`\|`currency`), `amount`, `code` | Verified | Wallet balance and history, gateway/manual-UPI top-ups (`/wallet topup`), redeem codes, display currency (`/wallet currency`). |
| `+shop` / `/shop` | `store` | `plan` (integer, optional) | Verified | Browse server plans; give a plan ID to review and buy it. |
| `+orders` / `/orders` | `order` | `id` (integer, optional), `target` (admin only) | Verified | Your orders; add an ID for order details. |
| `+invoices` / `/invoices` | `invoice`, `bills` | `id` (integer, optional), `target` (admin only) | Verified | Your invoices; add an ID for invoice details. |
| `+services` / `/services` | `myservers`, `myservices` | `target` (admin only) | Verified | Your services with plan, status, expiry countdown, panel link and Renew buttons. |

### Billing admin commands

| Command | Aliases | Options | Permission | Description |
| --- | --- | --- | --- | --- |
| `+plan` / `/plan` | `plans` | `action` (`create`\|`list`\|`edit`\|`delete`\|`toggle`), `id` (integer) | Admin | Create (3-step modal wizard), list, edit, enable/disable and delete billing plans. |
| `+billing` / `/billing` | `dashboard`, `badmin` | `action`, `target`, `amount`, `mode`, `id`, `uses`, `note` | Admin | Billing dashboard and operations (see actions below). |

`+billing` actions: `stats` (dashboard), `users`, `user <discordId>`, `balance <discordId> <amount> <add\|remove\|set> [note]`, `redeem` (list/create codes), `topups` (pending approvals), `gateways` (gateway status, `/billing gateways`), `currency` (default currency, rates, enable/disable, `/billing currency`), `smtp` (send a test email), `refund` (refund a service), `suspenduser <discordId>`.

### Panel-manager commands (admin)

| Command | Aliases | Options | Permission | Description |
| --- | --- | --- | --- | --- |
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
| `schedules` | `/admin section:schedules id:<server identifier>` | List a server's schedules. |

## Components V2 UI

The entire interface uses Discord **Components V2** (discord.js v14 builders: `ContainerBuilder`, `TextDisplayBuilder`, `SeparatorBuilder`, buttons, select menus and modals, sent with the `IsComponentsV2` flag):

- One clean container per screen — title, content, divider, actions. Plain black-and-white markdown style throughout: no container accent colour anywhere, including the payment and currency panels.
- Buttons for navigation, purchases, renewals and power actions; select menus for picking plans/servers/users/nodes.
- Modals for registration, OTP entry, top-ups, redeem codes and the plan wizard.
- Sensitive panels (wallet, account, orders/invoices/services, buy/renew confirmations) are sent **ephemerally** — only the customer sees them.
- Pagination buttons on long lists (servers, users, nodes, backups…).
- Confirmation screens before destructive or paid actions (buy, renew, delete, refund).
- No embeds and no external images — fast, native and readable on mobile and desktop.

## Security notes

- **Passwords** are stored only as salted **scrypt** hashes; the plain password is used once to create the Pterodactyl panel user and never saved or logged.
- **OTP codes** are stored **hashed** (SHA-256), expire after 10 minutes, allow at most 5 attempts, and resending is rate-limited.
- **Secrets stay in `.env`** — Discord token, panel API keys, SMTP password and every gateway key/secret (Razorpay, Stripe, Adyen, FamGateway) are git-ignored and never sent anywhere except Discord, your panel, your SMTP server and the gateway they belong to. `/billing gateways` shows only which env keys are missing, never their values.
- **The billing database** (`data/`, `*.db`) is git-ignored. Back it up like money — it *is* your customers' balances, orders and services. Never commit or share it.
- **Gateway payments are verified, then credited once** — webhook signatures are checked over the raw request body, Check Payment polls the gateway directly, and a payment record can credit a wallet exactly once even if the webhook is delivered twice. Test with sandbox keys and small amounts before live keys; this build has not been live-tested against a real gateway account.
- **Manual UPI is admin-reviewed** — always match the UTR/reference in your UPI app before approving, and remember a customer can type any note.
- **Customers see only their own data** — orders/invoices/services/wallet are scoped to the verified account; viewing another customer requires admin permission.
- **Admin surface is powerful** — panel commands can delete servers and users, billing admin can change balances and refund. Keep `OWNER_IDS` / `ADMIN_ROLE_IDS` tight.
- Rotate the Discord token, panel keys and gateway secrets immediately if `.env` ever leaks.

## Project structure

```text
pterodactyl-panel-manager-bot/
├── deploy-commands.js        # Registers slash commands (npm run deploy)
├── package.json
├── .env.example              # Copy to .env and fill in your keys
├── LICENSE                   # MIT
├── README.md
├── scripts/
│   ├── check.js              # node --check on every source file (npm run check)
│   └── test-gateways.js      # Mock gateway/currency tests (no network, dummy keys)
└── src/
    ├── index.js              # Bot entry point, expiry checker (npm start)
    ├── config.js             # Loads and validates .env config
    ├── billing/              # Paymenter-style billing core
    │   ├── store.js          # SQLite store (node:sqlite): users, wallets, plans,
    │   │                     #   orders, invoices, services, top-ups, redeem codes
    │   ├── db.js             # Database schema / connection
    │   ├── auth.js           # Register, OTP issue/verify/resend, audit log
    │   ├── shop.js           # Shop/wallet panels, buy/renew, top-up, redeem
    │   ├── currency.js       # Currency registry, rates, conversion, formatting
    │   ├── gateways.js       # Razorpay/Stripe/Adyen/FamGateway/manual clients
    │   ├── payments.js       # Payment records, credit-exactly-once
    │   ├── payment-panels.js # Gateway select / payment / currency Cv2 panels
    │   ├── payment-flow.js   # Top-up flow: select gateway, pay, check status
    │   ├── webhook.js        # Webhook HTTP server (/webhooks/<gateway>, /health)
    │   ├── admin-panels.js   # Admin dashboard / plans / pending top-ups panels
    │   ├── format.js         # Money + date formatting, amount parsing
    │   ├── mailer.js         # SMTP verification emails (nodemailer)
    │   └── security.js       # scrypt password hashing, OTP hashing
    ├── commands/             # Hybrid +prefix / slash commands
    │   ├── help.js           # Command menu (everyone)
    │   ├── register.js       # register / verify / account
    │   ├── wallet.js         # Wallet, top-up, redeem (verified)
    │   ├── shop.js           # Plan shop (verified)
    │   ├── orders.js         # orders / invoices / services (verified)
    │   ├── plan.js           # Plan admin + wizard (admin)
    │   ├── billingadmin.js   # Billing dashboard & operations (admin)
    │   ├── panel.js          # Panel status / health (admin)
    │   ├── servers.js        # Server list + search (admin)
    │   ├── server.js         # Single-server control (admin)
    │   ├── create.js         # Server create wizard (admin)
    │   └── admin.js          # Admin sections: nodes/users/eggs/backups/… (admin)
    ├── components/
    │   └── ui.js             # Components V2 panel builders
    ├── handlers/
    │   ├── interactions.js   # Panel-manager button / select / modal routing
    │   └── billing-interactions.js  # Billing button / select / modal routing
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
Keys live only in your local `.env` file, which is git-ignored and never sent anywhere except Discord, your own panel and your SMTP server. Never commit `.env` or share keys in chat. If a key leaks, reset it immediately (Discord token in the Developer Portal, Pterodactyl keys in the panel) and update `.env`.

**How do customers pay? Which payment gateways are supported?**
With `/wallet topup` the customer picks a payment method: **Razorpay** or **FamGateway** (INR), **Stripe** or **Adyen** (INR/USD/EUR/GBP/JPY), or **manual UPI**. Automatic gateways show a payment link/QR; the wallet credits automatically after a signed webhook or the **Check Payment** polling check, exactly once even if the webhook repeats. Manual UPI shows your `UPI_ID`, the customer adds the UTR/reference as a note, and you press **Approve** in `ADMIN_CHANNEL_ID` after verifying it in your UPI app. A gateway only appears once its keys are set in `.env` (see [Gateway setup](#gateway-setup)); redeem codes are the other way to add balance.

**I have no public HTTPS URL for webhooks. Do gateways still work?**
Yes. Leave `WEBHOOK_PORT` unset and customers press **Check Payment** after paying; the bot polls the gateway and credits the wallet once the payment is confirmed. Webhooks (with `WEBHOOK_PORT` behind an HTTPS reverse proxy) just make crediting automatic and instant.

**How do currencies and exchange rates work?**
The default currency is **INR (₹)**. Customers choose a display/payment currency with `/wallet currency`; admins set the default, edit rates and enable/disable currencies with `/billing currency`. Seeded currencies are INR, USD, EUR, GBP and JPY (zero-decimal). Wallet credit is always converted to INR paise at the admin-set rate — rates are seeded starting values, not live exchange rates, so review them before charging in USD/EUR/GBP/JPY.

**What happens when a service expires?**
An hourly check marks expired services and, with `SUSPEND_ON_EXPIRY=true` (default), suspends the server on the panel and DMs the customer with a renew prompt. Renewing extends the expiry; unsuspending after a late renewal is handled through the normal panel/admin flow.

**Do customers need a panel account too?**
No — `+register` creates the Pterodactyl panel user for them with the username/email/password they choose, and purchased servers belong to that account, so they can also log in to the panel directly.

**Email verification isn't working. Why?**
Check `EMAIL_VERIFICATION` and the `SMTP_*` values, then run the SMTP test from `+billing`. With `EMAIL_VERIFICATION=auto` and no SMTP configured, OTPs fall back to Discord DM only — make sure customers have DMs open for the bot. Gmail needs an **app password**, not your account password.

**What is the difference between the Client key and the Application key?**
The **Application API** is the admin API — users, nodes, allocations, eggs/nests and server creation. The **Client API** is the account API — power actions, console, resources, backups, databases and schedules for servers the key's account can access. This bot needs both: the Application key for panel administration and billing provisioning, and an admin account's Client key for day-to-day server control.

**How does the live console work?**
The bot requests a websocket token from the Client API (`/api/client/servers/{id}/websocket`) and connects to your panel's Wings daemon over `wss://`. Console output is streamed into Discord and commands you type are sent back the same way. Your panel/Wings must be reachable from the bot host and use valid TLS for the websocket to connect.

**Slash commands don't show up. Why?**
Run `npm run deploy` after changing commands. Guild commands (`GUILD_ID` set) appear instantly; global commands can take up to ~1 hour. Also make sure the bot was invited with the `applications.commands` scope and `CLIENT_ID` in `.env` matches your application.

**Who can use the admin commands?**
Only Discord user IDs in `OWNER_IDS` and members with a role in `ADMIN_ROLE_IDS`. Everyone else can use `+help` and the billing commands (with a verified account) but cannot open the panel manager or billing admin. Keep the admin role list tight — these commands can delete servers and users and change wallet balances.

**Does it work with a panel behind Cloudflare / a reverse proxy?**
Yes, as long as `PTERO_PANEL_URL` is reachable over HTTPS and the console websocket (`wss://`) is allowed through your proxy. If the console fails while everything else works, check websocket proxying first.

## Topics

Suggested GitHub topics for this repository:

`discord-bot` · `pterodactyl` · `pterodactyl-panel` · `panel-manager` · `billing` · `paymenter` · `wallet` · `upi` · `payment-gateway` · `razorpay` · `stripe` · `adyen` · `currency` · `hosting` · `components-v2` · `discord-js` · `server-manager` · `pterodactyl-api` · `discordjs-v14` · `game-server` · `nodejs` · `sqlite`

## Links

- GitHub: [github.com/Its2Pawan](https://github.com/Its2Pawan)
- Website: [its2pawan.us.ci](https://its2pawan.us.ci)
- Repository: [github.com/Its2Pawan/pterodactyl-panel-manager-bot](https://github.com/Its2Pawan/pterodactyl-panel-manager-bot)

## License

Released under the [MIT License](LICENSE).

---

Built by [Its2Pawan](https://github.com/Its2Pawan).

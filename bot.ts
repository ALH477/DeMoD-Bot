/**
 * DeMoD Game Server Network - Discord Bot with DCF Integration
 * 
 * Full integration with DCF-ID for:
 *   - Discord OAuth authentication
 *   - Balance/usage tracking
 *   - Stripe billing flow
 *   - Server access control
 * 
 * Copyright (c) 2025 DeMoD LLC - All Rights Reserved
 */

// ============================================================================
// CONFIGURATION
// ============================================================================
const CONFIG = {
  // Discord
  token: Deno.env.get("DISCORD_TOKEN") || "",
  prefix: Deno.env.get("BOT_PREFIX") || "!gs",
  allowedRoles: (Deno.env.get("ALLOWED_ROLES") || "").split(",").filter(Boolean),
  
  // Internal services
  selectorUrl: Deno.env.get("SELECTOR_URL") || "http://gsn-selector:8080",
  dcfIdUrl: Deno.env.get("DCF_ID_URL") || "http://dcf-id:4000",
  dcfInternalKey: Deno.env.get("DCF_ID_INTERNAL_KEY") || "",
  
  // Public URLs
  dcfPublicUrl: Deno.env.get("DCF_PUBLIC_URL") || "https://dcf.demod.ltd",
  
  logLevel: Deno.env.get("LOG_LEVEL") || "info",
  
  // Rate limiting
  rateLimitMs: parseInt(Deno.env.get("RATE_LIMIT_MS") || "2000"),
};

// ============================================================================
// CONSTANTS
// ============================================================================
const FREE_TIER_BYTES = 134_217_728; // 128 MB
const BYTES_PER_GB = 1_073_741_824;
const PRICE_PER_GB = 0.05;
const MIN_DEPOSIT = 2.50; // Match DCF-ID minimum
const MAX_DEPOSIT = 100.0;

// Discord Gateway opcodes
const OP = {
  DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6,
  RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11,
};

const INTENTS = {
  GUILDS: 1 << 0,
  GUILD_MESSAGES: 1 << 9,
  MESSAGE_CONTENT: 1 << 15,
};

// ============================================================================
// LOGGING
// ============================================================================
const log = {
  info: (msg: string, data?: Record<string, unknown>) => 
    console.log(JSON.stringify({ level: "info", ts: new Date().toISOString(), msg, ...data })),
  warn: (msg: string, data?: Record<string, unknown>) => 
    console.warn(JSON.stringify({ level: "warn", ts: new Date().toISOString(), msg, ...data })),
  error: (msg: string, data?: Record<string, unknown>) => 
    console.error(JSON.stringify({ level: "error", ts: new Date().toISOString(), msg, ...data })),
  debug: (msg: string, data?: Record<string, unknown>) => 
    CONFIG.logLevel === "debug" && console.log(JSON.stringify({ level: "debug", ts: new Date().toISOString(), msg, ...data })),
};

// ============================================================================
// TYPES
// ============================================================================
interface DiscordMessage {
  id: string;
  channel_id: string;
  content: string;
  author: { id: string; username: string; bot?: boolean };
  member?: { roles: string[] };
}

interface DcfUser {
  username: string;
  discord_id: string;
  access_token: string;
  data_used: number;
  account_balance: number;
  is_vip: boolean;
  last_seen?: string;
}

interface ServerStatus {
  id: number;
  name: string;
  status: "running" | "stopped" | "starting" | "stopping";
  game?: string;
  players?: number;
  maxPlayers?: number;
  uptime?: number;
  connect_info?: string;
}

interface ApiResponse<T = unknown> {
  success: boolean;
  message?: string;
  data?: T;
}

// ============================================================================
// RATE LIMITING
// ============================================================================
const rateLimits = new Map<string, number>(); // userId -> lastCommand timestamp

function isRateLimited(userId: string): boolean {
  const now = Date.now();
  const last = rateLimits.get(userId) || 0;
  
  if (now - last < CONFIG.rateLimitMs) {
    return true;
  }
  
  rateLimits.set(userId, now);
  return false;
}

// Clean up old rate limit entries periodically
setInterval(() => {
  const now = Date.now();
  const cutoff = now - (CONFIG.rateLimitMs * 10); // Keep 10x the rate limit window
  
  for (const [userId, timestamp] of rateLimits) {
    if (timestamp < cutoff) {
      rateLimits.delete(userId);
    }
  }
}, 60000); // Every minute

// ============================================================================
// HTTP CLIENTS
// ============================================================================
async function selectorRequest<T = unknown>(
  endpoint: string,
  method = "GET",
  body?: Record<string, unknown>,
  accessToken?: string
): Promise<ApiResponse<T>> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (accessToken) headers["X-DCF-Token"] = accessToken;
    if (CONFIG.dcfInternalKey) headers["X-Internal-Key"] = CONFIG.dcfInternalKey;

    const response = await fetch(`${CONFIG.selectorUrl}${endpoint}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    return await response.json();
  } catch (error) {
    log.error("Selector request failed", { endpoint, error: String(error) });
    return { success: false, message: "Failed to communicate with game selector" };
  }
}

async function dcfIdRequest<T = unknown>(
  endpoint: string,
  method = "GET",
  body?: Record<string, unknown>
): Promise<ApiResponse<T>> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (CONFIG.dcfInternalKey) headers["X-Internal-Key"] = CONFIG.dcfInternalKey;

    const response = await fetch(`${CONFIG.dcfIdUrl}${endpoint}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    return await response.json();
  } catch (error) {
    log.error("DCF-ID request failed", { endpoint, error: String(error) });
    return { success: false, message: "Failed to communicate with identity service" };
  }
}

// ============================================================================
// FORMATTING HELPERS
// ============================================================================
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
}

function formatBalance(dollars: number): string {
  return `$${dollars.toFixed(2)}`;
}

function formatUsageBar(used: number, total: number, width = 20): string {
  const pct = Math.min(used / total, 1);
  const filled = Math.round(pct * width);
  const empty = width - filled;
  return `[${"█".repeat(filled)}${"░".repeat(empty)}] ${(pct * 100).toFixed(0)}%`;
}

function formatServerList(servers: ServerStatus[]): string {
  if (!servers.length) return "```\nNo servers configured.\n```";

  const lines = [
    "```",
    "╔══════════════════════════════════════════════════════════╗",
    "║            DeMoD Game Server Network                     ║",
    "║               Powered by DCF                             ║",
    "╠══════════════════════════════════════════════════════════╣",
  ];

  for (const server of servers) {
    const icon = { running: "🟢", stopped: "⚫", starting: "🟡", stopping: "🟠" }[server.status];
    const players = server.players !== undefined ? `[${server.players}/${server.maxPlayers || "?"}]` : "";
    
    lines.push(`║ ${icon} Server ${server.id}: ${server.name.padEnd(25)} ${players.padStart(8)} ║`);
    
    if (server.game) {
      lines.push(`║    ├─ Game: ${server.game.padEnd(40)} ║`);
    }
    if (server.connect_info && server.status === "running") {
      lines.push(`║    └─ Connect: ${server.connect_info.padEnd(37)} ║`);
    }
  }

  lines.push("╠══════════════════════════════════════════════════════════╣");
  lines.push("║  Use !gs auth to link your Discord for server access     ║");
  lines.push("╚══════════════════════════════════════════════════════════╝");
  lines.push("```");
  return lines.join("\n");
}

// ============================================================================
// COMMAND HANDLERS
// ============================================================================
const commands: Record<string, (args: string[], msg: DiscordMessage) => Promise<string>> = {
  
  // --------------------------------------------------------------------------
  // HELP
  // --------------------------------------------------------------------------
  async help() {
    return `**DeMoD Game Server Network** — Powered by DCF

**Account Commands:**
\`!gs auth\` — Link your Discord to DCF (required for server access)
\`!gs status\` — View your account, usage, and balance
\`!gs balance\` — Quick balance check
\`!gs upgrade [amount]\` — Add credits ($${MIN_DEPOSIT.toFixed(2)} minimum)

**Server Commands:**
\`!gs list\` — Show all servers
\`!gs start <id>\` — Start a server (requires linked account)
\`!gs stop <id>\` — Stop a server
\`!gs join <id>\` — Get connection info
\`!gs games\` — List available games
\`!gs load <id> <game>\` — Load a game on server

**Pricing:**
• Free tier: 128 MB/month
• After free tier: $0.05/GB
• All traffic metered through DCF`;
  },

  // --------------------------------------------------------------------------
  // AUTH - Link Discord to DCF-ID (FIXED URL)
  // --------------------------------------------------------------------------
  async auth(_args, msg) {
    // Check if already linked
    const existing = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    
    if (existing.success && existing.data) {
      const user = existing.data;
      return `✅ Your Discord is already linked to **${user.username}**

Use \`!gs status\` to view your account details.`;
    }

    // FIXED: Direct to auth page without invalid query param
    const authUrl = `${CONFIG.dcfPublicUrl}/auth/discord`;
    
    return `🔗 **Link Your Discord to DCF**

**Steps:**
1. Visit: ${authUrl}
2. Log in with your Discord account
3. Your account will automatically link

Once linked, you'll be able to:
• Start and join game servers
• Track your bandwidth usage  
• Add credits for extended play

Use \`!gs status\` to verify after linking.`;
  },

  // --------------------------------------------------------------------------
  // STATUS - Full account overview
  // --------------------------------------------------------------------------
  async status(_args, msg) {
    const res = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    
    if (!res.success || !res.data) {
      return `❌ Discord not linked. Use \`!gs auth\` to connect your account.`;
    }

    const user = res.data;
    const freeRemaining = Math.max(0, FREE_TIER_BYTES - user.data_used);
    const overageBytes = Math.max(0, user.data_used - FREE_TIER_BYTES);
    const overageCost = (overageBytes / BYTES_PER_GB) * PRICE_PER_GB;
    
    const freeBar = formatUsageBar(user.data_used, FREE_TIER_BYTES);
    const statusEmoji = user.is_vip ? "👑" : (user.account_balance > 0 ? "✅" : "⚠️");

    return `**${statusEmoji} DCF Account: ${user.username}**

**Free Tier Usage:**
${freeBar}
${formatBytes(user.data_used)} / ${formatBytes(FREE_TIER_BYTES)} used

**Balance:** ${formatBalance(user.account_balance)}
${overageBytes > 0 ? `**Overage:** ${formatBytes(overageBytes)} (${formatBalance(overageCost)})` : ""}
${user.is_vip ? "**Status:** 👑 VIP (unlimited bandwidth)" : ""}

${freeRemaining === 0 && user.account_balance <= 0 && !user.is_vip 
  ? "⚠️ *Free tier exhausted. Add credits with* \`!gs upgrade\`" 
  : ""}`;
  },

  // --------------------------------------------------------------------------
  // BALANCE - Quick check
  // --------------------------------------------------------------------------
  async balance(_args, msg) {
    const res = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    
    if (!res.success || !res.data) {
      return `❌ Discord not linked. Use \`!gs auth\` first.`;
    }

    const user = res.data;
    const freeRemaining = Math.max(0, FREE_TIER_BYTES - user.data_used);

    if (user.is_vip) {
      return `👑 **VIP Status** — Unlimited bandwidth\nBalance: ${formatBalance(user.account_balance)}`;
    }

    return `💰 **Balance:** ${formatBalance(user.account_balance)}
📊 **Free tier remaining:** ${formatBytes(freeRemaining)}`;
  },

  // --------------------------------------------------------------------------
  // UPGRADE - Add credits via Stripe (FIXED URL and minimum)
  // --------------------------------------------------------------------------
  async upgrade(args, msg) {
    // Verify account linked
    const res = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    
    if (!res.success || !res.data) {
      return `❌ Link your Discord first with \`!gs auth\``;
    }

    const amount = parseFloat(args[0]) || 5.0;
    
    // FIXED: Match DCF-ID minimum of $2.50
    if (amount < MIN_DEPOSIT) {
      return `❌ Minimum deposit is ${formatBalance(MIN_DEPOSIT)}`;
    }
    if (amount > MAX_DEPOSIT) {
      return `❌ Maximum single deposit is ${formatBalance(MAX_DEPOSIT)}`;
    }

    const gbAmount = amount / PRICE_PER_GB;

    // FIXED: Direct to web UI instead of non-existent GET endpoint
    return `💳 **Add Credits to Your Account**

**Amount:** ${formatBalance(amount)} = **${gbAmount.toFixed(0)} GB** of bandwidth

**To complete your purchase:**
1. Visit ${CONFIG.dcfPublicUrl}
2. Log in (your Discord is already linked)
3. Go to your account dashboard
4. Enter the amount and click "Add Credits"

*Payments processed securely via Stripe*`;
  },

  // --------------------------------------------------------------------------
  // LIST - Show servers
  // --------------------------------------------------------------------------
  async list() {
    const res = await selectorRequest<ServerStatus[]>("/api/servers");
    if (!res.success) return `❌ ${res.message}`;
    return formatServerList(res.data || []);
  },

  // --------------------------------------------------------------------------
  // START - Requires DCF auth
  // --------------------------------------------------------------------------
  async start(args, msg) {
    const serverId = parseInt(args[0]);
    if (isNaN(serverId) || serverId < 1 || serverId > 2) {
      return "❌ Invalid server ID. Use 1 or 2.";
    }

    // Verify DCF account
    const userRes = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    if (!userRes.success || !userRes.data) {
      return `❌ You must link your Discord first. Use \`!gs auth\``;
    }

    const user = userRes.data;

    // Check if user can start (has credits or free tier remaining)
    const freeRemaining = Math.max(0, FREE_TIER_BYTES - user.data_used);
    if (!user.is_vip && freeRemaining === 0 && user.account_balance <= 0) {
      return `❌ No bandwidth available. Add credits with \`!gs upgrade\` or wait for monthly reset.`;
    }

    // Start server with user's token for tracking
    const res = await selectorRequest(
      `/api/servers/${serverId}/start`,
      "POST",
      { started_by: user.username, discord_id: msg.author.id },
      user.access_token
    );

    if (!res.success) return `❌ ${res.message}`;

    return `✅ Server ${serverId} starting...

Your bandwidth usage will be tracked. Use \`!gs join ${serverId}\` once it's ready.
Current balance: ${formatBalance(user.account_balance)}`;
  },

  // --------------------------------------------------------------------------
  // STOP
  // --------------------------------------------------------------------------
  async stop(args, msg) {
    const serverId = parseInt(args[0]);
    if (isNaN(serverId) || serverId < 1 || serverId > 2) {
      return "❌ Invalid server ID. Use 1 or 2.";
    }

    // Verify DCF account
    const userRes = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    if (!userRes.success || !userRes.data) {
      return `❌ You must link your Discord first. Use \`!gs auth\``;
    }

    const res = await selectorRequest(
      `/api/servers/${serverId}/stop`,
      "POST",
      { stopped_by: userRes.data.username },
      userRes.data.access_token
    );

    return res.success ? `✅ Server ${serverId} stopping...` : `❌ ${res.message}`;
  },

  // --------------------------------------------------------------------------
  // JOIN - Get connection info
  // --------------------------------------------------------------------------
  async join(args, msg) {
    const serverId = parseInt(args[0]);
    if (isNaN(serverId) || serverId < 1 || serverId > 2) {
      return "❌ Invalid server ID. Use 1 or 2.";
    }

    // Verify DCF account
    const userRes = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    if (!userRes.success || !userRes.data) {
      return `❌ Link your Discord first with \`!gs auth\``;
    }

    const res = await selectorRequest<ServerStatus>(
      `/api/servers/${serverId}`,
      "GET",
      undefined,
      userRes.data.access_token
    );

    if (!res.success || !res.data) {
      return `❌ ${res.message || "Server not found"}`;
    }

    const server = res.data;
    if (server.status !== "running") {
      return `❌ Server ${serverId} is not running. Start it with \`!gs start ${serverId}\``;
    }

    // Generate connection info through DCF gateway
    const connectInfo = server.connect_info || `dcf.demod.ltd:${7777 + serverId}`;

    return `🎮 **Join Server ${serverId}: ${server.name}**

**Game:** ${server.game || "Not configured"}
**Players:** ${server.players || 0}/${server.maxPlayers || "?"}
**Connect:** \`${connectInfo}\`

*All traffic routed through DCF for optimal performance*
Your usage: ${formatBytes(userRes.data.data_used)} / ${formatBytes(FREE_TIER_BYTES)} free tier`;
  },

  // --------------------------------------------------------------------------
  // GAMES
  // --------------------------------------------------------------------------
  async games() {
    const res = await selectorRequest<{ id: string; name: string; description: string }[]>("/api/games");
    if (!res.success) return `❌ ${res.message}`;

    const games = res.data || [];
    if (!games.length) return "No games configured.";

    const list = games.map(g => `• **${g.id}** — ${g.name}\n  ${g.description}`).join("\n");
    return `**Available Games:**\n${list}`;
  },

  // --------------------------------------------------------------------------
  // LOAD
  // --------------------------------------------------------------------------
  async load(args, msg) {
    const serverId = parseInt(args[0]);
    const gameId = args[1];

    if (isNaN(serverId) || serverId < 1 || serverId > 2) {
      return "❌ Invalid server ID. Use 1 or 2.";
    }
    if (!gameId) {
      return "❌ Specify a game. Use `!gs games` to see available games.";
    }

    // Verify DCF account
    const userRes = await dcfIdRequest<DcfUser>(`/api/user/discord/${msg.author.id}`);
    if (!userRes.success || !userRes.data) {
      return `❌ Link your Discord first with \`!gs auth\``;
    }

    const res = await selectorRequest(
      `/api/servers/${serverId}/load`,
      "POST",
      { game: gameId, loaded_by: userRes.data.username },
      userRes.data.access_token
    );

    return res.success 
      ? `✅ Loading **${gameId}** on Server ${serverId}...` 
      : `❌ ${res.message}`;
  },

  // --------------------------------------------------------------------------
  // STATS - Server-wide DCF statistics (admin)
  // --------------------------------------------------------------------------
  async stats() {
    const res = await selectorRequest<{
      total_users: number;
      active_servers: number;
      total_bandwidth_today: number;
      total_bandwidth_month: number;
    }>("/api/stats");

    if (!res.success || !res.data) {
      return `❌ ${res.message || "Stats unavailable"}`;
    }

    const s = res.data;
    return `**DCF Game Server Network Stats**

👥 Total linked users: ${s.total_users}
🖥️ Active servers: ${s.active_servers}/2
📊 Bandwidth today: ${formatBytes(s.total_bandwidth_today)}
📈 Bandwidth this month: ${formatBytes(s.total_bandwidth_month)}`;
  },
};

// ============================================================================
// PERMISSION CHECK
// ============================================================================
function hasPermission(msg: DiscordMessage): boolean {
  if (!CONFIG.allowedRoles.length) return true;
  return msg.member?.roles.some(r => CONFIG.allowedRoles.includes(r)) ?? false;
}

// ============================================================================
// DISCORD GATEWAY (with proper RESUME support)
// ============================================================================
class DiscordGateway {
  private ws: WebSocket | null = null;
  private heartbeatInterval: number | null = null;
  private sequence: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private heartbeatAcked = true;

  async connect() {
    try {
      const gatewayRes = await fetch("https://discord.com/api/v10/gateway/bot", {
        headers: { Authorization: `Bot ${CONFIG.token}` },
      });
      
      if (!gatewayRes.ok) {
        throw new Error(`Gateway request failed: ${gatewayRes.status}`);
      }
      
      const { url } = await gatewayRes.json();
      this.resumeGatewayUrl = url;
      
      this.ws = new WebSocket(`${url}?v=10&encoding=json`);
      this.ws.onmessage = (event) => this.handleMessage(JSON.parse(event.data));
      this.ws.onclose = (event) => this.handleClose(event);
      this.ws.onerror = (e) => log.error("WebSocket error", { error: String(e) });

      log.info("Connecting to Discord Gateway...");
    } catch (error) {
      log.error("Failed to connect to gateway", { error: String(error) });
      setTimeout(() => this.connect(), 5000);
    }
  }

  private send(op: number, d: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ op, d }));
    }
  }

  private handleMessage(payload: { op: number; d: unknown; s?: number; t?: string }) {
    const { op, d, s, t } = payload;
    if (s) this.sequence = s;

    switch (op) {
      case OP.HELLO:
        this.startHeartbeat((d as { heartbeat_interval: number }).heartbeat_interval);
        // Decide whether to IDENTIFY or RESUME
        if (this.sessionId && this.sequence !== null) {
          this.resume();
        } else {
          this.identify();
        }
        break;
      case OP.HEARTBEAT_ACK:
        this.heartbeatAcked = true;
        log.debug("Heartbeat acknowledged");
        break;
      case OP.HEARTBEAT:
        // Discord is asking us to heartbeat immediately
        this.send(OP.HEARTBEAT, this.sequence);
        break;
      case OP.DISPATCH:
        this.handleDispatch(t!, d);
        break;
      case OP.RECONNECT:
        log.warn("Reconnect requested by Discord");
        this.reconnect();
        break;
      case OP.INVALID_SESSION:
        const resumable = d as boolean;
        log.warn("Invalid session", { resumable });
        if (resumable) {
          setTimeout(() => this.resume(), 1000 + Math.random() * 4000);
        } else {
          // Clear session state and re-identify
          this.sessionId = null;
          this.sequence = null;
          setTimeout(() => this.identify(), 1000 + Math.random() * 4000);
        }
        break;
    }
  }

  private handleDispatch(event: string, data: unknown) {
    if (event === "READY") {
      const ready = data as { session_id: string; resume_gateway_url?: string };
      this.sessionId = ready.session_id;
      if (ready.resume_gateway_url) {
        this.resumeGatewayUrl = ready.resume_gateway_url;
      }
      log.info("Discord bot ready!", { sessionId: this.sessionId });
    } else if (event === "RESUMED") {
      log.info("Session resumed successfully");
    } else if (event === "MESSAGE_CREATE") {
      this.handleMessageCreate(data as DiscordMessage);
    }
  }

  private async handleMessageCreate(msg: DiscordMessage) {
    if (msg.author.bot) return;
    if (!msg.content.startsWith(CONFIG.prefix)) return;

    // Rate limiting
    if (isRateLimited(msg.author.id)) {
      log.debug("Rate limited", { userId: msg.author.id });
      return;
    }

    const parts = msg.content.slice(CONFIG.prefix.length).trim().split(/\s+/);
    const cmd = parts[0]?.toLowerCase();
    const args = parts.slice(1);

    if (!cmd || !commands[cmd]) return;

    if (!hasPermission(msg)) {
      await this.sendMessage(msg.channel_id, "❌ You don't have permission.");
      return;
    }

    log.info("Command received", { 
      command: cmd, 
      user: msg.author.username, 
      userId: msg.author.id 
    });
    
    try {
      const response = await commands[cmd](args, msg);
      await this.sendMessage(msg.channel_id, response);
    } catch (error) {
      log.error("Command error", { command: cmd, error: String(error) });
      await this.sendMessage(msg.channel_id, "❌ An error occurred.");
    }
  }

  private async sendMessage(channelId: string, content: string) {
    try {
      const response = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bot ${CONFIG.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content }),
      });
      
      if (!response.ok) {
        log.warn("Failed to send message", { 
          status: response.status, 
          channelId 
        });
      }
    } catch (error) {
      log.error("Send message error", { error: String(error) });
    }
  }

  private identify() {
    log.info("Identifying with Discord...");
    this.send(OP.IDENTIFY, {
      token: CONFIG.token,
      intents: INTENTS.GUILDS | INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT,
      properties: { os: "linux", browser: "dcf-gsn", device: "dcf-gsn" },
    });
  }

  private resume() {
    log.info("Resuming Discord session...", { sessionId: this.sessionId });
    this.send(OP.RESUME, {
      token: CONFIG.token,
      session_id: this.sessionId,
      seq: this.sequence,
    });
  }

  private startHeartbeat(interval: number) {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    
    this.heartbeatAcked = true;
    
    // First heartbeat should be after jitter
    const jitter = Math.random() * interval;
    setTimeout(() => {
      this.sendHeartbeat();
      
      // Then regular intervals
      this.heartbeatInterval = setInterval(() => {
        if (!this.heartbeatAcked) {
          log.warn("Heartbeat not acknowledged, reconnecting...");
          this.reconnect();
          return;
        }
        this.sendHeartbeat();
      }, interval);
    }, jitter);
  }

  private sendHeartbeat() {
    this.heartbeatAcked = false;
    this.send(OP.HEARTBEAT, this.sequence);
    log.debug("Heartbeat sent", { sequence: this.sequence });
  }

  private handleClose(event: CloseEvent) {
    log.warn("WebSocket closed", { 
      code: event.code, 
      reason: event.reason,
      wasClean: event.wasClean 
    });
    
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }

    // Reconnect based on close code
    // 4014 = Disallowed intents - don't retry
    // 4004 = Auth failed - don't retry
    if (event.code === 4014 || event.code === 4004) {
      log.error("Fatal close code, not reconnecting", { code: event.code });
      return;
    }

    // For other codes, try to resume
    setTimeout(() => this.tryResume(), 1000 + Math.random() * 4000);
  }

  private async tryResume() {
    if (!this.sessionId || !this.resumeGatewayUrl) {
      log.info("No session to resume, connecting fresh");
      await this.connect();
      return;
    }

    log.info("Attempting to resume session...");
    
    try {
      this.ws = new WebSocket(`${this.resumeGatewayUrl}?v=10&encoding=json`);
      this.ws.onmessage = (event) => this.handleMessage(JSON.parse(event.data));
      this.ws.onclose = (event) => this.handleClose(event);
      this.ws.onerror = (e) => log.error("WebSocket error", { error: String(e) });
    } catch (error) {
      log.error("Resume connection failed", { error: String(error) });
      this.sessionId = null;
      this.sequence = null;
      setTimeout(() => this.connect(), 5000);
    }
  }

  private reconnect() {
    this.ws?.close();
  }
}

// ============================================================================
// HEALTH SERVER
// ============================================================================
async function startHealthServer() {
  Deno.serve({ port: 3000 }, (req) => {
    const url = new URL(req.url);
    
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ 
        status: "ok", 
        service: "gsn-discord-bot",
        rateLimitEntries: rateLimits.size,
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    
    if (url.pathname === "/metrics") {
      return new Response(JSON.stringify({
        rate_limit_entries: rateLimits.size,
      }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    
    return new Response("Not Found", { status: 404 });
  });
  log.info("Health server started", { port: 3000 });
}

// ============================================================================
// MAIN
// ============================================================================
async function main() {
  if (!CONFIG.token) {
    log.error("DISCORD_TOKEN required");
    Deno.exit(1);
  }

  log.info("Starting DeMoD GSN Discord Bot with DCF integration...");
  log.info("Configuration", {
    dcfIdUrl: CONFIG.dcfIdUrl,
    selectorUrl: CONFIG.selectorUrl,
    dcfPublicUrl: CONFIG.dcfPublicUrl,
    rateLimitMs: CONFIG.rateLimitMs,
  });

  if (!CONFIG.dcfInternalKey) {
    log.warn("DCF_ID_INTERNAL_KEY not set - some API calls may fail");
  }

  await startHealthServer();

  const gateway = new DiscordGateway();
  await gateway.connect();
}

main();

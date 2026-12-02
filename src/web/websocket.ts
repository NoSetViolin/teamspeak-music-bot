import { WebSocketServer, WebSocket } from "ws";
import type { BotManager } from "../bot/manager.js";
import type { BotInstance } from "../bot/instance.js";
import type { Logger } from "../logger.js";

const MAX_BUFFERED_BYTES = 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;

export interface WebSocketController {
  cleanup: () => void;
  /**
   * Re-apply the current guest-mode policy to every already-open guest socket.
   * If guest mode is disabled, in-flight guest sockets are force-closed; otherwise
   * each guest socket is live re-scoped so out-of-scope bots stop streaming.
   */
  refreshGuestPolicy: (cfg: { enabled: boolean; bots: "all" | string[] }) => void;
}

export function setupWebSocket(
  wss: WebSocketServer,
  botManager: BotManager,
  logger: Logger
): WebSocketController {
  // The value records whether the client has answered the last heartbeat.
  const clients = new Map<WebSocket, boolean>();

  function terminateClient(client: WebSocket): void {
    if (!clients.delete(client)) return;
    client.terminate();
  }

  function send(client: WebSocket, message: string): void {
    if (client.readyState !== WebSocket.OPEN) return;
    // Permit a single large snapshot on a drained connection, but never keep
    // appending snapshots once the existing backlog exceeds the limit.
    if (client.bufferedAmount > MAX_BUFFERED_BYTES) {
      terminateClient(client);
      return;
    }
    try {
      client.send(message, (err) => {
        if (!err) return;
        logger.error({ err }, "WebSocket send failed");
        terminateClient(client);
      });
    } catch (err) {
      logger.error({ err }, "WebSocket send failed");
      terminateClient(client);
    }
  }

  /**
   * Whether a given bot is visible to a WebSocket client. Member/admin clients
   * (non-guest) and guests with full scope see everything; scoped guests only
   * see bots in their allowed set.
   */
  function visibleToClient(ws: WebSocket, botId: string): boolean {
    const w = ws as unknown as { isGuest?: boolean; botScope?: "all" | Set<string> };
    if (!w.isGuest || w.botScope === "all" || !w.botScope) return true;
    return w.botScope.has(botId);
  }

  /** Track which bot instances have listeners attached (keyed by id, storing ref) */
  const attachedBots = new Map<string, {
    bot: BotInstance;
    stateChange: () => void;
    connected: () => void;
    disconnected: () => void;
  }>();

  function onConnection(ws: WebSocket): void {
    clients.set(ws, true);
    logger.debug("WebSocket client connected");

    ws.on("close", () => {
      clients.delete(ws);
      logger.debug("WebSocket client disconnected");
    });

    ws.on("error", (err) => {
      logger.error({ err }, "WebSocket error");
      terminateClient(ws);
    });

    ws.on("pong", () => {
      if (clients.has(ws)) clients.set(ws, true);
    });

    const bots = botManager
      .getAllBots()
      .filter((b) => visibleToClient(ws, b.id))
      .map((b) => b.getStatus());
    send(ws, JSON.stringify({ type: "init", bots }));
  }
  wss.on("connection", onConnection);

  const broadcast = (data: object, botId?: string) => {
    const message = JSON.stringify(data);
    for (const client of clients.keys()) {
      if (botId !== undefined && !visibleToClient(client, botId)) continue;
      send(client, message);
    }
  };

  function detachBotListener(id: string): void {
    const existing = attachedBots.get(id);
    if (!existing) return;
    existing.bot.removeListener("stateChange", existing.stateChange);
    existing.bot.removeListener("connected", existing.connected);
    existing.bot.removeListener("disconnected", existing.disconnected);
    attachedBots.delete(id);
  }

  function attachBotListener(bot: BotInstance): void {
    const existing = attachedBots.get(bot.id);
    if (existing) {
      if (existing.bot === bot) return; // already attached to this instance
      // Bot instance was replaced (e.g. startBot re-created it) — re-attach
      detachBotListener(bot.id);
    }

    const onStateChange = () => {
      broadcast({
        type: "stateChange",
        botId: bot.id,
        status: bot.getStatus(),
        queue: bot.getQueue(),
      }, bot.id);
    };

    const onConnected = () => {
      broadcast({
        type: "botConnected",
        botId: bot.id,
        status: bot.getStatus(),
      }, bot.id);
    };

    const onDisconnected = () => {
      broadcast({
        type: "botDisconnected",
        botId: bot.id,
        status: bot.getStatus(),
      }, bot.id);
    };

    bot.on("stateChange", onStateChange);
    bot.on("connected", onConnected);
    bot.on("disconnected", onDisconnected);

    attachedBots.set(bot.id, {
      bot,
      stateChange: onStateChange,
      connected: onConnected,
      disconnected: onDisconnected,
    });
  }

  /** Attach listeners for any new bots that don't have them yet */
  function ensureAllBotsAttached(): void {
    for (const bot of botManager.getAllBots()) {
      attachBotListener(bot);
    }
  }

  // React immediately when a bot instance is created or replaced
  const onBotInstance = (bot: BotInstance) => attachBotListener(bot);
  botManager.on("botInstance", onBotInstance);

  // React when a bot is removed: detach its listener and tell clients to drop it
  const onBotInstanceRemoved = (id: string) => {
    detachBotListener(id);
    broadcast({ type: "botRemoved", botId: id }, id);
  };
  botManager.on("botInstanceRemoved", onBotInstanceRemoved);

  /** Drop attached listeners whose bot is no longer in the manager. */
  function reconcileAttachedBots(): void {
    const liveIds = new Set(botManager.getAllBots().map((b) => b.id));
    for (const id of Array.from(attachedBots.keys())) {
      if (!liveIds.has(id)) detachBotListener(id);
    }
  }

  // Safety net: periodically re-check in case any bot was missed
  const intervalId = setInterval(() => {
    reconcileAttachedBots();
    ensureAllBotsAttached();
  }, 5000);
  ensureAllBotsAttached();

  const heartbeatTimer = setInterval(() => {
    for (const [client, alive] of clients) {
      if (!alive || client.readyState !== WebSocket.OPEN || client.bufferedAmount > MAX_BUFFERED_BYTES) {
        terminateClient(client);
        continue;
      }
      clients.set(client, false);
      try {
        client.ping(undefined, false, (err) => {
          if (err) terminateClient(client);
        });
      } catch {
        terminateClient(client);
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  const cleanup = () => {
    clearInterval(intervalId);
    clearInterval(heartbeatTimer);
    wss.removeListener("connection", onConnection);
    wss.removeListener("close", cleanup);
    for (const client of clients.keys()) terminateClient(client);
    botManager.removeListener("botInstance", onBotInstance);
    botManager.removeListener("botInstanceRemoved", onBotInstanceRemoved);
    // Clean up all attached listeners (detach from stored bot refs, not live map)
    for (const id of Array.from(attachedBots.keys())) {
      detachBotListener(id);
    }
  };
  wss.once("close", cleanup);

  // When the admin changes guestMode (disable / narrow scope), already-open guest
  // sockets must stop streaming immediately — their isGuest/botScope were stamped
  // once at upgrade and would otherwise keep receiving bot state.
  const refreshGuestPolicy = (cfg: { enabled: boolean; bots: "all" | string[] }) => {
    for (const ws of clients.keys()) {
      const w = ws as unknown as { isGuest?: boolean; botScope?: "all" | Set<string> };
      if (!w.isGuest) continue;
      if (!cfg.enabled) {
        try {
          ws.close(1008, "guest mode disabled");
        } catch {
          // socket may already be closing; ignore
        }
      } else {
        w.botScope = cfg.bots === "all" ? "all" : new Set(cfg.bots);
      }
    }
  };

  return { cleanup, refreshGuestPolicy };
}

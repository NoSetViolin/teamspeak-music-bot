import { Router, type Response } from "express";
import type { BotInstance, BotPlaybackSnapshot } from "../../bot/instance.js";
import type { BotManager } from "../../bot/manager.js";
import type { ApiKeyStore } from "../../data/api-keys.js";
import type { PermissionStore } from "../../data/permissions.js";
import type { Logger } from "../../logger.js";
import { extractApiKey } from "../auth/api-key-header.js";
import { requireBotAccess } from "../middleware/requirePermission.js";

const SAMPLE_INTERVAL_MS = 200;
const KEEP_ALIVE_MS = 15_000;

type EndReason = "unauthorized" | "forbidden" | "bot_removed";

interface Client {
  response: Response;
  key: string;
  sent?: { playId?: string; state: BotPlaybackSnapshot["state"]; positionMs: number };
  lastSentAt: number;
}

function encodeEvent(event: string, data: object): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function publicTrack(track: NonNullable<BotPlaybackSnapshot["track"]>) {
  const { playId, durationMs, song } = track;
  const { platform, id } = song;
  const source = id && (platform === "netease" || platform === "qq" || platform === "kugou")
    ? { platform, id }
    : undefined;
  return { playId, title: song.name, artist: song.artist, durationMs, source };
}

export function createMineRadioRouter(
  botManager: BotManager,
  apiKeys: ApiKeyStore,
  permissions: PermissionStore,
  logger: Logger,
): { router: Router; close: () => void } {
  const router = Router();
  const groups = new Map<string, ReturnType<typeof subscribeToBot>>();

  function endReason(client: Client, botId: string, removed: boolean): EndReason | undefined {
    const account = apiKeys.validateAndTouch(client.key);
    if (!account) return "unauthorized";
    if (removed) return "bot_removed";
    if (account.role === "admin") return;
    const access = permissions.getBotAccess(account.userId);
    if (access !== "all" && !access.includes(botId)) return "forbidden";
  }

  function subscribeToBot(initialBot: BotInstance) {
    let bot = initialBot;
    const clients = new Set<Client>();
    let queued = false;
    let forcePosition = false;

    function send(client: Client, frame: string, removed = false): boolean {
      const response = client.response;
      if (response.destroyed || response.writableEnded) return false;
      try {
        const reason = endReason(client, bot.id, removed);
        if (reason) {
          response.end(encodeEvent("end", { reason }));
          return false;
        }
        if (response.write(frame)) return true;
      } catch (err) {
        logger.warn({ err, botId: bot.id }, "MineRadio stream write failed");
      }
      response.destroy();
      return false;
    }

    function updateClient(client: Client, snapshot: BotPlaybackSnapshot, now: number, force: boolean): void {
      const { state, positionMs, track } = snapshot;
      const playId = track?.playId;
      const previous = client.sent;
      const keepAlive = now - client.lastSentAt >= KEEP_ALIVE_MS;
      let frame: string;
      if (!previous || playId !== previous.playId || (!track && state !== previous.state)) {
        frame = encodeEvent("snapshot", { track: track ? publicTrack(track) : null, state, positionMs });
      } else if (track && (
        state !== previous.state || force ||
        (state !== "playing" && positionMs !== previous.positionMs) ||
        (state === "playing" && keepAlive)
      )) {
        frame = encodeEvent("position", { state, positionMs });
      } else if (keepAlive) {
        if (send(client, ": keepalive\n\n")) client.lastSentAt = now;
        return;
      } else {
        return;
      }
      if (send(client, frame)) {
        client.sent = { playId, state, positionMs };
        client.lastSentAt = now;
      }
    }

    function update(force = false): void {
      if (!clients.size) return;
      const snapshot = bot.getPlaybackSnapshot();
      const now = performance.now();
      for (const client of clients) updateClient(client, snapshot, now, force);
    }

    function queueUpdate(force = false): void {
      forcePosition ||= force;
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        const force = forcePosition;
        queued = false;
        forcePosition = false;
        update(force);
      });
    }

    const onState = () => queueUpdate();
    const onPosition = () => queueUpdate(true);

    function listen(target: BotInstance, attach: boolean): void {
      const method = attach ? "on" : "off";
      target[method]("stateChange", onState);
      target[method]("connected", onState);
      target[method]("disconnected", onState);
      target[method]("playbackPositionChange", onPosition);
    }

    listen(bot, true);
    const timer = setInterval(update, SAMPLE_INTERVAL_MS);
    timer.unref();

    function close(removed = false): void {
      clearInterval(timer);
      listen(bot, false);
      groups.delete(bot.id);
      for (const client of clients) {
        if (removed) send(client, "", true);
        else client.response.end();
      }
      clients.clear();
    }

    return {
      add(client: Client) {
        clients.add(client);
        client.response.once("close", () => {
          if (clients.delete(client) && !clients.size) close();
        });
        updateClient(client, bot.getPlaybackSnapshot(), performance.now(), false);
      },
      replace(replacement: BotInstance) {
        if (bot === replacement) return;
        listen(bot, false);
        bot = replacement;
        listen(bot, true);
        queueUpdate();
      },
      close,
    };
  }

  router.head("/:botId/events", (_req, res) => {
    res.set("Allow", "GET").sendStatus(405);
  });
  router.get("/:botId/events", (req, res, next) => {
    if (req.authMethod === "api-key") next();
    else res.status(401).json({ error: "api key required" });
  }, requireBotAccess("botId"), (req, res) => {
    const botId = req.params.botId;
    const bot = botManager.getBot(botId);
    if (!bot) {
      res.status(404).json({ error: "Bot not found" });
      return;
    }
    const key = extractApiKey(req);
    if (!key) {
      res.status(401).json({ error: "api key required" });
      return;
    }

    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    let group = groups.get(botId);
    if (!group) {
      group = subscribeToBot(bot);
      groups.set(botId, group);
    }
    group.add({ response: res, key, lastSentAt: 0 });
  });

  const onBotInstance = (bot: BotInstance) => groups.get(bot.id)?.replace(bot);
  const onBotRemoved = (botId: string) => groups.get(botId)?.close(true);
  botManager.on("botInstance", onBotInstance);
  botManager.on("botInstanceRemoved", onBotRemoved);

  return {
    router,
    close() {
      botManager.off("botInstance", onBotInstance);
      botManager.off("botInstanceRemoved", onBotRemoved);
      for (const group of groups.values()) group.close();
    },
  };
}

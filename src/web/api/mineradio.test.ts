import { EventEmitter, once } from "node:events";
import { createServer, get, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import pino from "pino";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotInstance, BotPlaybackSnapshot } from "../../bot/instance.js";
import type { BotManager } from "../../bot/manager.js";
import { createApiKeyStore, type CreatedApiKey } from "../../data/api-keys.js";
import { getDefaultConfig } from "../../data/config.js";
import { createDatabase, type BotDatabase } from "../../data/database.js";
import { createPermissionStore } from "../../data/permissions.js";
import { createSessionStore } from "../../data/sessions.js";
import { createUserStore } from "../../data/users.js";
import { SESSION_COOKIE_NAME } from "../auth/validateSession.js";
import { createRequireAuth } from "../middleware/requireAuth.js";
import { createMineRadioRouter } from "./mineradio.js";

const prefix = "/api/integrations/mineradio/v1/bots";
const eventsPath = `${prefix}/allowed/events`;
const idle = { state: "idle", positionMs: 0, track: null } as const;
const offline = { ...idle, state: "offline" } as const;
const playing = {
  state: "playing",
  positionMs: 1_200,
  track: {
    playId: "first-play",
    durationMs: 212_450,
    song: {
      name: "歌名 | 第一行\n第二行",
      artist: "歌手",
      platform: "kugou",
      id: "hash|123|456",
      duration: 214,
      album: "Private album",
      coverUrl: "https://example.test/cover",
      url: "https://example.test/private-audio",
      requestedBy: "private-user",
    },
  },
} satisfies BotPlaybackSnapshot;

function makeBot(id: string, initial: BotPlaybackSnapshot) {
  let snapshot = initial;
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    getPlaybackSnapshot: () => snapshot,
    setSnapshot(value: BotPlaybackSnapshot, event?: string) {
      snapshot = value;
      if (event) emitter.emit(event);
    },
  });
}

async function* readFrames(response: IncomingMessage) {
  let pending = "";
  for await (const chunk of response.setEncoding("utf8")) {
    pending += chunk;
    let boundary = pending.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);
      if (frame.startsWith(":")) yield frame;
      else {
        const [event, data] = frame.split("\n");
        yield { event: event.slice(7), data: JSON.parse(data.slice(6)) };
      }
      boundary = pending.indexOf("\n\n");
    }
  }
}

describe("MineRadio playback events", () => {
  let db: BotDatabase;
  let server: Server;
  let bot: ReturnType<typeof makeBot>;
  let bots: Map<string, ReturnType<typeof makeBot>>;
  let manager: EventEmitter;
  let service: ReturnType<typeof createMineRadioRouter>;
  let apiKeys: ReturnType<typeof createApiKeyStore>;
  let permissions: ReturnType<typeof createPermissionStore>;
  let key: CreatedApiKey;
  let userId: string;
  let session: string;

  beforeEach(async () => {
    db = createDatabase(":memory:");
    const user = await createUserStore(db.db).createUser("mineradio", "test-password", "member");
    userId = user.id;
    const sessions = createSessionStore(db.db);
    session = sessions.createSession(userId).token;
    apiKeys = createApiKeyStore(db.db);
    key = apiKeys.create(userId, "dashboard")!;
    permissions = createPermissionStore(db.db);
    permissions.setPermissions(userId, { capabilities: [], bots: ["allowed", "absent"] });
    bot = makeBot("allowed", playing);
    bots = new Map([[bot.id, bot], ["private", makeBot("private", idle)]]);
    manager = Object.assign(new EventEmitter(), { getBot: (id: string) => bots.get(id) });

    const app = express();
    const config = getDefaultConfig();
    app.use("/api", createRequireAuth(sessions, permissions, () => config.guestMode, apiKeys));
    service = createMineRadioRouter(manager as unknown as BotManager, apiKeys, permissions, pino({ level: "silent" }));
    app.use(prefix, service.router);
    server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  });

  afterEach(async () => {
    service.close();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    vi.useRealTimers();
    db.close();
  });

  async function connect() {
    const port = (server.address() as AddressInfo).port;
    const httpRequest = get(`http://127.0.0.1:${port}${eventsPath}`, {
      headers: { Authorization: `Bearer ${key.rawKey}` },
    });
    const [response] = await once(httpRequest, "response") as [IncomingMessage];
    expect(response.statusCode).toBe(200);
    return { response, frames: readFrames(response) };
  }

  it("requires a valid API key, checking the account's bot scope before bot existence", async () => {
    await request(server).get(eventsPath).expect(401);
    await request(server).get(eventsPath).set("Cookie", `${SESSION_COOKIE_NAME}=${session}`).expect(401);
    await request(server).get(eventsPath).set("X-API-Key", "invalid").expect(401);
    await request(server).get(`${prefix}/private/events`).set("X-API-Key", key.rawKey).expect(403);
    await request(server).get(`${prefix}/absent/events`).set("X-API-Key", key.rawKey).expect(404);
    await request(server).head(eventsPath).set("X-API-Key", key.rawKey).expect(405);
    expect(bot.listenerCount("stateChange")).toBe(0);
  });

  it("sends compact snapshots and positions and skips unrelated state changes", async () => {
    const { response, frames } = await connect();
    expect(response.headers).toMatchObject({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-store, no-transform",
      "x-accel-buffering": "no",
    });
    expect((await frames.next()).value).toEqual({
      event: "snapshot",
      data: {
        track: {
          playId: "first-play", title: playing.track.song.name, artist: "歌手", durationMs: 212_450,
          source: { platform: "kugou", id: "hash|123|456" },
        },
        state: "playing",
        positionMs: 1_200,
      },
    });
    bot.setSnapshot({ ...playing, positionMs: 1_300 }, "stateChange");
    const calibration = frames.next();
    let calibrated = false;
    void calibration.then(() => { calibrated = true; });
    await vi.advanceTimersByTimeAsync(14_800);
    expect(calibrated).toBe(false);
    bot.setSnapshot({ ...playing, positionMs: 16_200 });
    await vi.advanceTimersByTimeAsync(200);
    expect((await calibration).value).toEqual({ event: "position", data: { state: "playing", positionMs: 16_200 } });

    bot.setSnapshot({ ...playing, state: "paused", positionMs: 16_200 }, "stateChange");
    expect((await frames.next()).value).toEqual({ event: "position", data: { state: "paused", positionMs: 16_200 } });
    bot.setSnapshot({ ...playing, state: "paused", positionMs: 4_000 }, "playbackPositionChange");
    expect((await frames.next()).value).toEqual({ event: "position", data: { state: "paused", positionMs: 4_000 } });
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await frames.next()).value).toBe(": keepalive");

    bot.setSnapshot({ ...playing, state: "buffering", positionMs: 4_000 });
    await vi.advanceTimersByTimeAsync(200);
    expect((await frames.next()).value).toEqual({ event: "position", data: { state: "buffering", positionMs: 4_000 } });
    bot.setSnapshot({ ...playing, positionMs: 4_020 });
    await vi.advanceTimersByTimeAsync(200);
    expect((await frames.next()).value).toEqual({ event: "position", data: { state: "playing", positionMs: 4_020 } });

    const repeat = { ...playing, track: { ...playing.track, playId: "repeat" }, positionMs: 0 };
    bot.setSnapshot(repeat, "stateChange");
    expect((await frames.next()).value).toMatchObject({ event: "snapshot", data: { track: { playId: "repeat" } } });
    bot.setSnapshot(idle, "stateChange");
    expect((await frames.next()).value).toEqual({ event: "snapshot", data: idle });
    bot.setSnapshot(offline, "disconnected");
    expect((await frames.next()).value).toEqual({ event: "snapshot", data: offline });
    bot.setSnapshot(repeat, "connected");
    expect((await frames.next()).value).toMatchObject({ event: "snapshot", data: { track: { playId: "repeat" } } });

    const reconnect = await connect();
    expect((await reconnect.frames.next()).value).toMatchObject({
      event: "snapshot", data: { track: { playId: "repeat" }, positionMs: 0 },
    });
    expect(bot.listenerCount("stateChange")).toBe(1);
  });

  it("terminates a revoked key at the heartbeat and removes the idle subscription", async () => {
    const { frames } = await connect();
    await frames.next();
    apiKeys.delete(key.key.id);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await frames.next()).value).toEqual({ event: "end", data: { reason: "unauthorized" } });
    expect((await frames.next()).done).toBe(true);
    expect(bot.listenerCount("stateChange")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops sending playback immediately when the account loses access", async () => {
    const { frames } = await connect();
    await frames.next();
    permissions.setPermissions(userId, { capabilities: [], bots: [] });
    bot.setSnapshot(idle, "stateChange");
    expect((await frames.next()).value).toEqual({ event: "end", data: { reason: "forbidden" } });
    expect((await frames.next()).done).toBe(true);
  });

  it("reattaches to replacement bots and ends the stream when the bot is removed", async () => {
    const { frames } = await connect();
    await frames.next();
    const replacement = makeBot(bot.id, offline);
    bots.set(bot.id, replacement);
    manager.emit("botInstance", replacement);
    expect((await frames.next()).value).toEqual({ event: "snapshot", data: offline });
    expect(bot.listenerCount("stateChange")).toBe(0);
    expect(replacement.listenerCount("stateChange")).toBe(1);

    bots.delete(bot.id);
    permissions.pruneBot(bot.id);
    manager.emit("botInstanceRemoved", bot.id);
    expect((await frames.next()).value).toEqual({ event: "end", data: { reason: "bot_removed" } });
    expect((await frames.next()).done).toBe(true);
    expect(replacement.listenerCount("stateChange")).toBe(0);
  });
});

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type WebSocketServer } from "ws";
import type { BotManager } from "../bot/manager.js";
import type { Logger } from "../logger.js";
import { setupWebSocket, type WebSocketController } from "./websocket.js";

function makeClient() {
  const client = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send: vi.fn((_message: string, callback?: (error?: Error) => void) => callback?.()),
    ping: vi.fn((_data?: unknown, _mask?: boolean, callback?: (error?: Error) => void) => callback?.()),
    terminate: vi.fn(() => {}),
  });
  client.terminate.mockImplementation(() => {
    client.readyState = WebSocket.CLOSED;
    client.emit("close");
  });
  return client;
}

describe("WebSocket connection lifecycle", () => {
  let wss: EventEmitter;
  let bot: EventEmitter;
  let manager: EventEmitter;
  let controller: WebSocketController;
  let logger: { debug: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.useFakeTimers();
    wss = new EventEmitter();
    bot = Object.assign(new EventEmitter(), {
      id: "bot1", getStatus: () => ({ id: "bot1" }), getQueue: () => [],
    });
    manager = Object.assign(new EventEmitter(), { getAllBots: () => [bot] });
    logger = { debug: vi.fn(), error: vi.fn() };
    controller = setupWebSocket(
      wss as unknown as WebSocketServer,
      manager as unknown as BotManager,
      logger as unknown as Logger,
    );
  });

  afterEach(() => {
    controller.cleanup();
    vi.useRealTimers();
  });

  it("terminates a backlogged client while continuing to update healthy clients", () => {
    const slow = makeClient();
    const healthy = makeClient();
    wss.emit("connection", slow);
    wss.emit("connection", healthy);
    slow.bufferedAmount = 1024 * 1024 + 1;

    bot.emit("stateChange");
    bot.emit("stateChange");

    expect(slow.terminate).toHaveBeenCalledTimes(1);
    expect(slow.send).toHaveBeenCalledTimes(1);
    expect(healthy.terminate).not.toHaveBeenCalled();
    expect(healthy.send).toHaveBeenCalledTimes(3);
    expect(JSON.parse(healthy.send.mock.calls[2][0])).toMatchObject({ type: "stateChange", botId: "bot1" });
  });

  it("accepts one large snapshot on a connection without an existing backlog", () => {
    const client = makeClient();
    client.send.mockImplementation((_message, callback) => {
      client.bufferedAmount = 2 * 1024 * 1024;
      callback?.();
    });
    wss.emit("connection", client);
    expect(client.terminate).not.toHaveBeenCalled();
    client.bufferedAmount = 0;
    bot.emit("stateChange");
    expect(client.send).toHaveBeenCalledTimes(2);
  });

  it("pings idle clients and terminates a client that misses the next heartbeat", () => {
    const client = makeClient();
    wss.emit("connection", client);
    vi.advanceTimersByTime(30_000);
    expect(client.ping).toHaveBeenCalledTimes(1);
    expect(client.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000);
    expect(client.terminate).toHaveBeenCalledTimes(1);
    expect(client.ping).toHaveBeenCalledTimes(1);
  });

  it("keeps clients alive when they answer heartbeat pings", () => {
    const client = makeClient();
    wss.emit("connection", client);
    for (let tick = 0; tick < 3; tick++) {
      vi.advanceTimersByTime(30_000);
      client.emit("pong");
    }
    expect(client.ping).toHaveBeenCalledTimes(3);
    expect(client.terminate).not.toHaveBeenCalled();
  });

  it("cleans a backlog on a heartbeat even when no state changes occur", () => {
    const client = makeClient();
    wss.emit("connection", client);
    client.bufferedAmount = 1024 * 1024 + 1;
    vi.advanceTimersByTime(30_000);
    expect(client.terminate).toHaveBeenCalledTimes(1);
    expect(client.ping).not.toHaveBeenCalled();
  });

  it.each(["throw", "callback"])("terminates a connection after a send %s failure", (failure) => {
    const client = makeClient();
    wss.emit("connection", client);
    client.send.mockImplementation((_message, callback) => {
      const error = new Error("write failed");
      if (failure === "throw") throw error;
      callback?.(error);
    });
    bot.emit("stateChange");
    bot.emit("stateChange");
    expect(client.terminate).toHaveBeenCalledTimes(1);
    expect(client.send).toHaveBeenCalledTimes(2);
  });

  it.each(["throw", "callback"])("terminates a connection after a ping %s failure", (failure) => {
    const client = makeClient();
    wss.emit("connection", client);
    client.ping.mockImplementation((_data, _mask, callback) => {
      const error = new Error("ping failed");
      if (failure === "throw") throw error;
      callback?.(error);
    });
    vi.advanceTimersByTime(60_000);
    expect(client.terminate).toHaveBeenCalledTimes(1);
    expect(client.ping).toHaveBeenCalledTimes(1);
  });

  it("handles an initialization write failure after installing the socket error handler", () => {
    const client = makeClient();
    client.send.mockImplementation(() => { client.emit("error", new Error("init failed")); });
    expect(() => wss.emit("connection", client)).not.toThrow();
    expect(client.terminate).toHaveBeenCalledTimes(1);
  });

  it("removes closed clients from heartbeat and broadcast handling", () => {
    const client = makeClient();
    wss.emit("connection", client);
    client.emit("close");
    bot.emit("stateChange");
    vi.advanceTimersByTime(60_000);
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(client.ping).not.toHaveBeenCalled();
    expect(client.terminate).not.toHaveBeenCalled();
  });

  it("cleans connections, timers and listeners idempotently", () => {
    const client = makeClient();
    wss.emit("connection", client);
    controller.cleanup();
    controller.cleanup();
    client.emit("pong");
    bot.emit("stateChange");
    vi.advanceTimersByTime(60_000);
    expect(client.terminate).toHaveBeenCalledTimes(1);
    expect(client.ping).not.toHaveBeenCalled();
    expect(client.send).toHaveBeenCalledTimes(1);
    expect(wss.listenerCount("connection")).toBe(0);
    expect(manager.listenerCount("botInstance")).toBe(0);
    expect(bot.listenerCount("stateChange")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans the controller when the WebSocket server closes", () => {
    const client = makeClient();
    wss.emit("connection", client);
    wss.emit("close");
    expect(client.terminate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(wss.listenerCount("connection")).toBe(0);
  });
});

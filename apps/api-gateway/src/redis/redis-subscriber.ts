import type { OnApplicationShutdown } from "@nestjs/common";
import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
// From the tokens file, not redis.module.ts: the module imports this class,
// so importing back from it would be a circular import.
import { REDIS } from "./redis.tokens.js";

type Listener = (message: string) => void;

interface Channel {
  listeners: Set<Listener>;
  /** Resolves once Redis has confirmed the SUBSCRIBE. */
  ready: Promise<unknown>;
}

/**
 * ONE dedicated Redis connection in subscriber mode, shared by every open SSE
 * stream in this process, with an in-memory fan-out (channel → listeners).
 *
 * Why a separate connection: once a connection runs SUBSCRIBE it may only run
 * (P)SUBSCRIBE/UNSUBSCRIBE/PING; GET, PUBLISH, BullMQ's commands all fail on it.
 * Why only one: a connection per browser tab would exhaust Redis connections;
 * one connection can hold any number of channel subscriptions.
 */
@Injectable()
export class RedisSubscriber implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisSubscriber.name);
  private readonly connection: Redis;
  private readonly channels = new Map<string, Channel>();

  constructor(@Inject(REDIS) redis: Redis) {
    // Same URL/options as the main client, new TCP connection. ioredis
    // re-subscribes to every channel automatically after a reconnect.
    this.connection = redis.duplicate({ connectionName: "api-gateway:subscriber" });
    this.connection.on("error", (err) => this.logger.error(`subscriber: ${err.message}`));
    this.connection.on("message", (channel: string, message: string) => {
      for (const listener of this.channels.get(channel)?.listeners ?? []) {
        try {
          listener(message);
        } catch (err) {
          this.logger.error(`listener on ${channel} threw`, err as Error);
        }
      }
    });
  }

  /**
   * Starts receiving `channel`'s messages. Resolves only once Redis has
   * confirmed the subscription, so nothing published after this resolves can
   * be missed. Returns the function that stops listening.
   */
  async subscribe(channelName: string, listener: Listener): Promise<() => void> {
    let channel = this.channels.get(channelName);
    if (!channel) {
      // First listener for this channel: SUBSCRIBE in Redis.
      channel = { listeners: new Set(), ready: this.connection.subscribe(channelName) };
      this.channels.set(channelName, channel);
    }
    channel.listeners.add(listener);
    await channel.ready;

    const current = channel;
    return () => {
      current.listeners.delete(listener);
      // Last listener gone: UNSUBSCRIBE, so Redis stops sending us that channel.
      if (current.listeners.size === 0 && this.channels.get(channelName) === current) {
        this.channels.delete(channelName);
        this.connection.unsubscribe(channelName).catch((err: Error) => {
          this.logger.error(`unsubscribe ${channelName}: ${err.message}`);
        });
      }
    };
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    await this.connection.quit();
    this.logger.log(`Redis subscriber connection closed (${signal ?? "shutdown"})`);
  }
}

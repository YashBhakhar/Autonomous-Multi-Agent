import type { OnApplicationShutdown } from "@nestjs/common";
import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
// import from the tokens file to avoid a cycle with redis.module.ts
import { REDIS } from "./redis.tokens.js";

type Listener = (message: string) => void;

interface Channel {
  listeners: Set<Listener>;
  ready: Promise<unknown>;
}

// a subscribed connection can't run normal commands, so it gets its own; one connection
// shared by all SSE streams (fanned out in memory) instead of one per tab.
@Injectable()
export class RedisSubscriber implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisSubscriber.name);
  private readonly connection: Redis;
  private readonly channels = new Map<string, Channel>();

  constructor(@Inject(REDIS) redis: Redis) {
    // ioredis re-subscribes automatically after a reconnect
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

  // resolves only after redis confirms, so nothing published afterwards is missed
  async subscribe(channelName: string, listener: Listener): Promise<() => void> {
    let channel = this.channels.get(channelName);
    if (!channel) {
      channel = { listeners: new Set(), ready: this.connection.subscribe(channelName) };
      this.channels.set(channelName, channel);
    }
    channel.listeners.add(listener);
    await channel.ready;

    const current = channel;
    return () => {
      current.listeners.delete(listener);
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

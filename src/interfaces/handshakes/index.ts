import type { Socket } from "node:net";

/**
 * @description One TCP handshake plugin: its registry name (the config's
 * `handshake` value) and the routine that speaks the protocol before the
 * connection passes through.
 */
export interface HandshakeModule {
  name: string;
  handle(socket: Socket): Promise<void>;
}

const registry = new Map<string, HandshakeModule>();

/**
 * @description Register a handshake plugin under its name; built-ins are
 * registered at module load, plugins may register more.
 */
export function registerHandshake(module: HandshakeModule): void {
  registry.set(module.name, module);
}

/**
 * @description Look up a handshake plugin by config name, or null when no
 * module registered under that name.
 */
export function resolveHandshake(name: string): HandshakeModule | null {
  return registry.get(name) ?? null;
}

/**
 * @description The names of every registered handshake plugin.
 */
export function getRegisteredHandshakes(): string[] {
  return [...registry.keys()];
}

import rawHandshake from "./raw.js";
registerHandshake(rawHandshake);

import mongodbHandshake from "./mongodb.js";
registerHandshake(mongodbHandshake);

import redisHandshake from "./redis.js";
registerHandshake(redisHandshake);

import postgresqlHandshake from "./postgresql.js";
registerHandshake(postgresqlHandshake);

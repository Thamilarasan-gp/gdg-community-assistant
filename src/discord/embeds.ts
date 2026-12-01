import { EmbedBuilder } from 'discord.js';
import { LogEntry } from '../types/logs.js';
import { buildLogEmbedPayload } from './embed-payload.js';

export * from './embed-payload.js';

/**
 * Validates, sanitizes, and formats a structured LogEntry into a discord.js EmbedBuilder.
 */
export function buildLogEmbed(entry: LogEntry): EmbedBuilder {
  return new EmbedBuilder(buildLogEmbedPayload(entry));
}

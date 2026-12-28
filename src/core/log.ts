import { randomUUID } from 'node:crypto';
import { pino, stdTimeFunctions, type Logger } from 'pino';

export const createLog = (level: string): Logger =>
  pino({ level, base: null, timestamp: stdTimeFunctions.isoTime });

export const newCid = (): string => randomUUID();

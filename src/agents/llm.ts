import { ApiError, GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { Logger } from 'pino';
import { z } from 'zod';
import { etDate } from '../core/time.js';

const COOLDOWN = 60_000;

export interface LlmOpts {
  apiKey: string;
  model: string;
  timeoutMs: number;
  dailyCalls: number;
  concurrency?: number;
  baseUrl?: string;
}

export class Llm {
  private ai: GoogleGenAI;
  private day = '';
  private calls = 0;
  private coolUntil = 0;
  private active = 0;
  private queue: (() => void)[] = [];
  private closed = false;

  constructor(
    private log: Logger,
    private opts: LlmOpts,
  ) {
    const { apiKey, baseUrl } = opts;
    this.ai = new GoogleGenAI({ apiKey, ...(baseUrl && { httpOptions: { baseUrl } }) });
  }

  // queued requests give up, so shutdown isn't stuck behind them
  close(): void {
    this.closed = true;
  }

  // null means no usable answer; callers treat it as HOLD
  async ask<T extends z.ZodType>(cid: string, system: string, input: unknown, schema: T): Promise<z.infer<T> | null> {
    // every symbol closes its 5m bar at once
    if (this.active < (this.opts.concurrency ?? 3)) this.active++;
    else await new Promise<void>((go) => this.queue.push(go));
    try {
      return this.closed ? null : await this.send(cid, system, input, schema);
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async send<T extends z.ZodType>(cid: string, system: string, input: unknown, schema: T): Promise<z.infer<T> | null> {
    const log = this.log.child({ cid });
    if (Date.now() < this.coolUntil) return null;
    // client-side abort only: the API rejects server deadlines under 10s
    const signal = AbortSignal.timeout(this.opts.timeoutMs);
    const { $schema: _, ...json } = z.toJSONSchema(schema);
    const t0 = Date.now();

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (!this.spend()) {
        log.warn('daily Gemini call cap reached');
        return null;
      }
      try {
        const res = await this.ai.models.generateContent({
          model: this.opts.model,
          contents: JSON.stringify(input),
          config: {
            systemInstruction: system,
            responseMimeType: 'application/json',
            responseJsonSchema: json,
            maxOutputTokens: 256,
            abortSignal: signal,
            // older models reject thinkingLevel
            ...(this.opts.model.startsWith('gemini-3') && {
              thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            }),
          },
        });
        const out = schema.parse(JSON.parse(res.text ?? ''));
        log.debug({ ms: Date.now() - t0 }, 'gemini ok');
        return out;
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        if (status >= 500 && attempt === 1 && !signal.aborted) continue;
        if (status === 429) this.coolUntil = Date.now() + COOLDOWN;
        log.warn({ status, ms: Date.now() - t0, err: String(err).slice(0, 200) }, 'gemini failed');
        return null;
      }
    }
    return null;
  }

  private spend(): boolean {
    const day = etDate();
    if (day !== this.day) {
      this.day = day;
      this.calls = 0;
    }
    return ++this.calls <= this.opts.dailyCalls;
  }
}

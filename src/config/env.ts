import { z } from 'zod';

const PAPER = 'https://paper-api.alpaca.markets';
const LIVE = 'https://api.alpaca.markets';

const secret = z.string().trim().min(1);

const watchlist = z
  .string()
  .default('SPY,QQQ,NVDA,AAPL')
  .transform((s) => [...new Set(s.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean))])
  .pipe(z.array(z.string().regex(/^[A-Z]{1,5}(\.[A-Z])?$/)).min(1));

const schema = z
  .object({
    ALPACA_API_KEY: secret,
    ALPACA_SECRET_KEY: secret,
    ALPACA_BASE_URL: z
      .string()
      .default(PAPER)
      .transform((u) => u.replace(/\/(v2\/?)?$/, ''))
      .pipe(z.enum([PAPER, LIVE])),
    ALPACA_DATA_FEED: z.enum(['iex', 'sip']).default('iex'),
    STALE_BAR_SEC: z.coerce.number().int().min(90).default(150),
    ALLOW_LIVE_TRADING: z.enum(['true', 'false']).default('false'),
    GEMINI_API_KEY: secret,
    GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
    GEMINI_TIMEOUT_MS: z.coerce.number().int().min(500).default(6_000),
    GEMINI_CONCURRENCY: z.coerce.number().int().min(1).default(3),
    GEMINI_DAILY_CALLS: z.coerce.number().int().positive().default(500),
    WATCHLIST: watchlist,
    ENTRY_SLIPPAGE_BPS: z.coerce.number().min(0).max(50).default(5),
    MAX_DAILY_TRADES: z.coerce.number().int().positive().default(15),
    MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.6),
    STOP_ATR: z.coerce.number().positive().default(1.5),
    TARGET_ATR: z.coerce.number().positive().default(3),
    ENTRY_TTL_SEC: z.coerce.number().int().min(10).default(60),
    DATABASE_PATH: z.string().default('./data/trader.db'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  })
  .refine((e) => e.ALPACA_BASE_URL !== LIVE || e.ALLOW_LIVE_TRADING === 'true', {
    path: ['ALLOW_LIVE_TRADING'],
    message: 'must be "true" to use the live endpoint',
  });

export type Env = z.infer<typeof schema>;

export function loadEnv(src: NodeJS.ProcessEnv = process.env): Env {
  // `KEY=` in .env arrives as "", which should fall back to the default
  const res = schema.safeParse(Object.fromEntries(Object.entries(src).filter(([, v]) => v !== '')));
  if (!res.success) throw new Error(`invalid environment\n${z.prettifyError(res.error)}`);
  return res.data;
}

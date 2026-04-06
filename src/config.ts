import { z } from 'zod';

const configSchema = z.object({
  // ─── Database ───────────────────────────────────────────────────────────────
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (v) => v.startsWith('postgresql://') || v.startsWith('postgres://'),
      'DATABASE_URL must be a valid PostgreSQL connection string (postgresql:// or postgres://)',
    ),

  // ─── Redis ──────────────────────────────────────────────────────────────────
  REDIS_URL: z
    .string()
    .min(1, 'REDIS_URL is required')
    .refine(
      (v) => v.startsWith('redis://') || v.startsWith('rediss://'),
      'REDIS_URL must be a valid Redis connection string (redis:// or rediss://)',
    ),

  // ─── App ────────────────────────────────────────────────────────────────────
  PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(3000),

  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),

  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),

  // ─── Idempotency ────────────────────────────────────────────────────────────
  IDEMPOTENCY_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive('IDEMPOTENCY_TTL_SECONDS must be a positive integer')
    .default(86400),

  // ─── Webhooks ───────────────────────────────────────────────────────────────
  WEBHOOK_MAX_RETRIES: z.coerce
    .number()
    .int()
    .min(1)
    .max(10)
    .default(5),

  WEBHOOK_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(30_000)
    .default(5000),
});

export type Config = z.infer<typeof configSchema>;

function loadConfig(): Readonly<Config> {
  const result = configSchema.safeParse(process.env);

  if (!result.success) {
    const issues = result.error.issues.map(
      (issue) => `  ${issue.path.join('.')}: ${issue.message}`,
    );
    console.error('PayGuard failed to start — invalid environment configuration:');
    console.error(issues.join('\n'));
    process.exit(1);
  }

  return Object.freeze(result.data);
}

export const config = loadConfig();

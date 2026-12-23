import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/**
 * Every setting the API reads, validated once at start-up. Secrets come only
 * from the environment and are never logged or returned by any endpoint.
 */
export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    API_HOST: z.string().default('0.0.0.0'),
    APP_BASE_URL: z.url().default('http://localhost:3000'),
    API_PUBLIC_URL: z.url().default('http://localhost:4000'),
    CORS_ORIGINS: z.string().optional(),
    TRUST_PROXY: bool.default(false),

    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

    DEMO_MODE: bool.default(false),
    ALLOW_DEMO_IN_PRODUCTION: bool.default(false),
    DEMO_AUTH_ENABLED: bool.optional(),
    // Used only to (re)seed the synthetic demo accounts; never a real credential.
    DEMO_ACCOUNT_PASSWORD: z.string().min(8).default('HealthGuard-Demo-2026'),
    PASSWORD_LOGIN_ENABLED: bool.default(true),

    JWT_PRIVATE_KEY: z.string().optional(),
    JWT_PUBLIC_KEY: z.string().optional(),
    JWT_ISSUER: z.string().default('healthguard-api'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().min(3600).max(2_592_000).default(604_800),
    COOKIE_SECURE: bool.optional(),
    IDENTIFIER_HASH_KEY: z.string().optional(),

    AI_PROVIDER: z.enum(['demo', 'anthropic', 'claude']).default('demo'),
    ANTHROPIC_API_KEY: z.string().optional(),
    AI_MODEL: z.string().default('claude-sonnet-5-5'),
    AI_FAST_MODEL: z.string().default('claude-haiku-5-5'),
    AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
    AI_FALLBACK_TO_DEMO: bool.default(true),

    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(300),
    AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20),
    AI_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(10),

    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_DIR: z.string().default('./storage'),

    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    LOG_PRETTY: bool.default(false),
    SWAGGER_ENABLED: bool.optional(),
    // `sandbox-mock` is the labelled in-app simulation (no network). `sandbox`
    // is the real adapter against the ABDM sandbox and is refused in demo mode.
    ABDM_ADAPTER: z.enum(['disabled', 'sandbox-mock', 'sandbox']).default('disabled'),
    ABDM_CLIENT_ID: z.string().optional(),
    ABDM_CLIENT_SECRET: z.string().optional(),
    ABDM_GATEWAY_URL: z.url().default('https://dev.abdm.gov.in'),
    ABDM_ABHA_URL: z.url().default('https://abhasbx.abdm.gov.in'),
    ABDM_CM_ID: z.string().min(1).default('sbx'),
    ABDM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
    // Whether ABDM may post a profile shared at a counter. Off until switched on.
    ABDM_SHARE_INBOUND: z.enum(['off', 'on']).default('off'),
    // The client id ABDM's own gateway calls in with. A shared profile is
    // refused unless its token was issued to this client, so sharing stays
    // off while this is unset. The Milestone 2 callbacks are held to the same
    // check, so they stay off while it is unset too.
    // Empty means not set, as in `.env.example`.
    ABDM_SHARE_CALLER_ID: z
      .string()
      .trim()
      .optional()
      .transform((value) => value || undefined),
    // The `iss` of gateway tokens. Defaults to the gateway's central-registry realm.
    ABDM_GATEWAY_ISSUER: z.url().optional(),
    // The patient app a counter QR code opens. The sandbox host is the default.
    ABDM_PHR_URL: z.url().default('https://phrsbx.abdm.gov.in'),
    // Sent as the token's `expiry`. The specification gives no unit; 3600 assumes seconds.
    ABDM_SHARE_TOKEN_EXPIRY: z.coerce.number().int().min(60).max(86_400).default(3600),
    // Milestone 2. `on` lets ABDM post linking, discovery, consent and data
    // request callbacks to /api/v3. Off until the clinic has a facility id and
    // the callback address is registered with ABDM.
    ABDM_HIP_CALLBACKS: z.enum(['off', 'on']).default('off'),
    // How long an accepted call waits for its callback before it is shown as
    // unanswered. ABDM publishes no timeout; this is this clinic's own window.
    ABDM_CALLBACK_WINDOW_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
    // Base64 of 32 random bytes. Link tokens are encrypted with it before they
    // are stored; without it no link token is asked for.
    ABDM_LINK_TOKEN_KEY: z.string().optional(),
    // How the code for patient-started linking reaches the patient. `none`:
    // it cannot, so such a request is refused. `desk`: a test stand-in for an
    // SMS, where the desk reads the code out. Never in a production build.
    ABDM_LINK_OTP_DELIVERY: z.enum(['none', 'desk']).default('none'),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.DEMO_MODE && !env.ALLOW_DEMO_IN_PRODUCTION) {
      ctx.addIssue({
        code: 'custom',
        path: ['DEMO_MODE'],
        message: 'DEMO_MODE in a production build requires ALLOW_DEMO_IN_PRODUCTION=true',
      });
    }
    if (
      (env.AI_PROVIDER === 'anthropic' || env.AI_PROVIDER === 'claude') &&
      !env.ANTHROPIC_API_KEY &&
      !env.AI_FALLBACK_TO_DEMO
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ANTHROPIC_API_KEY'],
        message: 'AI_PROVIDER=anthropic needs ANTHROPIC_API_KEY (or AI_FALLBACK_TO_DEMO=true)',
      });
    }
    if (env.NODE_ENV === 'production' && env.ABDM_LINK_OTP_DELIVERY === 'desk') {
      ctx.addIssue({
        code: 'custom',
        path: ['ABDM_LINK_OTP_DELIVERY'],
        message: 'ABDM_LINK_OTP_DELIVERY=desk is a test stand-in and cannot run in production',
      });
    }
    if (env.ABDM_LINK_TOKEN_KEY && Buffer.from(env.ABDM_LINK_TOKEN_KEY, 'base64').length !== 32) {
      ctx.addIssue({
        code: 'custom',
        path: ['ABDM_LINK_TOKEN_KEY'],
        message: 'ABDM_LINK_TOKEN_KEY must be base64 of exactly 32 bytes',
      });
    }
    if (env.ABDM_ADAPTER === 'sandbox') {
      if (!env.ABDM_CLIENT_ID || !env.ABDM_CLIENT_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['ABDM_CLIENT_ID'],
          message: 'ABDM_ADAPTER=sandbox needs ABDM_CLIENT_ID and ABDM_CLIENT_SECRET',
        });
      }
      if (env.DEMO_MODE) {
        ctx.addIssue({
          code: 'custom',
          path: ['ABDM_ADAPTER'],
          message:
            'ABDM_ADAPTER=sandbox cannot run with DEMO_MODE=true: demo data is synthetic only',
        });
      }
    }
    if (Boolean(env.JWT_PRIVATE_KEY) !== Boolean(env.JWT_PUBLIC_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_PUBLIC_KEY'],
        message: 'Set both JWT keys or neither',
      });
    }
    if (env.NODE_ENV === 'production' && !env.JWT_PRIVATE_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_PRIVATE_KEY'],
        message: 'JWT keys are required in production',
      });
    }
  });
export type Env = z.infer<typeof EnvSchema>;

export interface AppConfig {
  env: Env;
  isProduction: boolean;
  demoMode: boolean;
  demoAuthEnabled: boolean;
  passwordLoginEnabled: boolean;
  corsOrigins: string[];
  cookieSecure: boolean;
  swaggerEnabled: boolean;
  aiProvider: 'DEMO' | 'ANTHROPIC';
  identifierHashKey: string;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

export function buildConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `  - ${issue.path.join('.')}: ${issue.message}`,
    );
    throw new Error(`Invalid configuration:\n${problems.join('\n')}`);
  }
  const env = parsed.data;
  const isProduction = env.NODE_ENV === 'production';
  return {
    env,
    isProduction,
    demoMode: env.DEMO_MODE,
    demoAuthEnabled: env.DEMO_MODE && (env.DEMO_AUTH_ENABLED ?? true),
    passwordLoginEnabled: env.PASSWORD_LOGIN_ENABLED,
    corsOrigins: (env.CORS_ORIGINS ?? env.APP_BASE_URL)
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    cookieSecure: env.COOKIE_SECURE ?? env.APP_BASE_URL.startsWith('https://'),
    swaggerEnabled: env.SWAGGER_ENABLED ?? (!isProduction || env.DEMO_MODE),
    aiProvider: env.AI_PROVIDER === 'demo' ? 'DEMO' : 'ANTHROPIC',
    // A fixed key is acceptable only for synthetic demo data.
    identifierHashKey: env.IDENTIFIER_HASH_KEY ?? 'healthguard-demo-identifier-hash-key',
  };
}

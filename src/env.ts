import { z } from 'zod'

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  // DynamoDB tables are <TABLE_PREFIX><DOC006 table>, e.g. accs-dev-ccs_identity (accs-architecture adr/0004).
  // The Lambda sets it; required there.
  TABLE_PREFIX: z.string().min(1).optional(),
  // Real CCS personnel (src/faculty-roster.ts) are seeded on every stack, production included. `false` leaves them out.
  SEED_ROSTER: z.enum(['true', 'false']).default('true'),
  // Registered users and credentials: an S3 object when the bucket is set, otherwise a JSON file.
  AUTH_STORE_FILE: z.string().default('/tmp/accs-auth-store.json'),
  AUTH_STORE_BUCKET: z.string().optional(),
  AUTH_STORE_KEY: z.string().default('auth-store.json'),
  // Shared sign-in password of the seeded accounts. Deployed stacks set it (stack parameter SeedPassword);
  // without it, production disables seeded sign-in, local runs and tests use the built-in default in auth.ts, and
  // Lambda with any other NODE_ENV fails at startup.
  SEED_PASSWORD: z.string().min(10).optional(),
  // Sender of password reset emails, a verified Amazon SES identity. Without it, local runs log the code and
  // production leaves resets to an administrator (src/mail.ts).
  MAIL_FROM: z.email().optional(),
  // Address of the ACCS portal, for links in emails. Defaults to the first CORS_ORIGIN.
  APP_URL: z.url().optional(),
  // Private S3 bucket for class material files (#44). Without it, materials can only be links.
  MATERIALS_BUCKET: z.string().min(1).optional(),
  // Media CDN for pictures and videos on posts (src/media-cdn.ts): the CloudFront domain, the ID of its public key, and the
  // name of the SSM SecureString holding the private key. All three or none; without them, posts use signed S3 links.
  MEDIA_CDN_DOMAIN: z.string().min(1).optional(),
  MEDIA_KEY_PAIR_ID: z.string().min(1).optional(),
  MEDIA_PRIVATE_KEY_PARAMETER: z.string().min(1).optional(),
  // The assistant's model layer (src/assistant-ai.ts). Without a key, the rule-based assistant answers alone.
  // A secret: set it on the Lambda or in a local .env, never in the repository.
  OPENAI_API_KEY: z.string().optional().transform((key) => key || undefined),
  OPENAI_MODEL: z.string().min(1).default('gpt-5.4-mini'),
  OPENAI_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),
  // Comma-separated list: every ACCS site (portal, forums, ...) calls the same API with credentials.
  CORS_ORIGIN: z
    .string()
    .default('http://localhost:5173')
    .transform((value) => value.split(',').map((origin) => origin.trim()).filter(Boolean)),
})

export const env = schema.parse(process.env)
export const onLambda = !!process.env.AWS_LAMBDA_FUNCTION_NAME

/**
 * The tables for the proposal's portals (9 December 2026): Request Forms, Lab Equipment, Capstone Archive, CCS News and
 * documents, Alumni. They come with their own infrastructure release, so a stack can run before they exist (`persist.ts`).
 */
export const portalTables = ['ccs_services', 'ccs_laboratory', 'ccs_archive', 'ccs_news', 'ccs_alumni'] as const
export type PortalTable = (typeof portalTables)[number]
// The twelve DOC006 domain tables, then the portal tables.
export type DomainTable = 'ccs_identity' | 'ccs_academic' | 'ccs_community' | 'ccs_messaging' | 'ccs_moderation' | 'ccs_scheduling' | 'ccs_grievance' | 'ccs_evaluation' | 'ccs_discipline' | 'ccs_notification' | 'ccs_assistant' | 'ccs_audit' | PortalTable
export const isPortalTable = (table: DomainTable): table is PortalTable => (portalTables as readonly string[]).includes(table)
export const tableName = (table: DomainTable) => (env.TABLE_PREFIX ? `${env.TABLE_PREFIX}${table}` : undefined)

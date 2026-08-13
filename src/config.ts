import dotenv from 'dotenv';
dotenv.config();

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required env var: ${key}`);
  }
  return value;
}

function optional(key: string): string | undefined {
  const value = process.env[key]?.trim();
  return value || undefined;
}

/** Prefer legacy service role; fall back to new Supabase secret key (`sb_secret_...`). */
function resolveSupabaseSecretKey(): string {
  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (serviceRole) return serviceRole;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (secret) return secret;
  throw new Error(
    'Missing required env var: SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY)'
  );
}

export const config = {
  port: parseInt(process.env.PORT || '4000', 10),
  supabaseUrl: required('SUPABASE_URL'),
  supabaseServiceRoleKey: resolveSupabaseSecretKey(),
  corsOrigin: required('CORS_ORIGIN'),
  twilioAccountSid: optional('TWILIO_ACCOUNT_SID'),
  twilioAuthToken: optional('TWILIO_AUTH_TOKEN'),
};

export type DatabaseCredentialMode = 'legacy' | 'restricted';

/** Explicit selector. Restricted mode never reads the legacy URL. */
export function databaseCredentialMode(): DatabaseCredentialMode {
  const mode = process.env.DATABASE_CREDENTIAL_MODE?.trim();
  if (mode === 'legacy' || mode === 'restricted') return mode;
  throw new Error('DATABASE_CREDENTIAL_MODE must be legacy or restricted');
}

export function servingDatabaseUrl(): string {
  if (databaseCredentialMode() === 'legacy') {
    const url = process.env.SUPABASE_DB_URL?.trim();
    if (!url) throw new Error('Missing SUPABASE_DB_URL');
    return url;
  }
  const url = process.env.SUPABASE_DB_URL_RESTRICTED?.trim();
  if (!url) throw new Error('Missing SUPABASE_DB_URL_RESTRICTED');
  return url;
}

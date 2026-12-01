/**
 * Server-only switch for past-date closing lines.
 * Unset and every value other than "s3_closing" keep the existing PostgreSQL historical reader.
 * This is not CURRENT_PROPS_SOURCE and it is not PROPS_PUBLICATION_MODE.
 */
export type HistoricalPropsSource = 'postgres' | 's3_closing' | 'restoration';

export function historicalPropsSource(env: NodeJS.ProcessEnv = process.env): HistoricalPropsSource {
  if (env.HISTORICAL_PROPS_SOURCE === 's3_closing') return 's3_closing';
  if (env.HISTORICAL_PROPS_SOURCE === 'restoration') return 'restoration';
  return 'postgres';
}

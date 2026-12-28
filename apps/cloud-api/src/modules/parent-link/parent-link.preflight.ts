import { assertParentLinkConfig, type ParentLinkEnv } from './parent-link.config';

export interface PreflightEnv extends ParentLinkEnv {
  INTERNAL_JOB_TOKEN?: string;
}

export interface PreflightResult {
  ok: boolean;
  /** Each says what to change. Never contains a token. */
  problems: string[];
}

const MIN_TOKEN = 32;

/**
 * Answers "is this environment ready to run cloud-api as a child of Centralni admin in
 * production?" from the environment alone. It does not call the parent and changes nothing, so it
 * is safe to run on the server before the first deploy. The same startup rule
 * (assertParentLinkConfig) is reused, so the two can not drift.
 */
export function parentLinkPreflight(env: PreflightEnv): PreflightResult {
  const problems: string[] = [];
  const production = env.NODE_ENV === 'production' || env.APP_ENV === 'production';
  if (!production) problems.push('NODE_ENV or APP_ENV is not "production".');

  const url = env.CENTRAL_ADMIN_URL?.trim();
  const token = env.CENTRAL_ADMIN_SERVICE_TOKEN;
  if (!url) problems.push('CENTRAL_ADMIN_URL is not set (the link would stay unconfigured).');
  if (!token) problems.push('CENTRAL_ADMIN_SERVICE_TOKEN is not set.');
  else if (token.length < MIN_TOKEN) {
    problems.push(`CENTRAL_ADMIN_SERVICE_TOKEN is shorter than ${MIN_TOKEN} characters.`);
  }
  if (url && !url.startsWith('https://')) {
    problems.push('CENTRAL_ADMIN_URL must be https:// in production.');
  }
  try {
    assertParentLinkConfig(env);
  } catch (e) {
    problems.push((e as Error).message);
  }

  const job = env.INTERNAL_JOB_TOKEN;
  if (!job)
    problems.push(
      'INTERNAL_JOB_TOKEN is not set: the feed and licence sweep jobs refuse every call.'
    );
  else if (job.length < MIN_TOKEN) {
    problems.push(`INTERNAL_JOB_TOKEN is shorter than ${MIN_TOKEN} characters.`);
  }
  if (job && token && job === token) {
    problems.push(
      'INTERNAL_JOB_TOKEN equals CENTRAL_ADMIN_SERVICE_TOKEN: they guard different doors.'
    );
  }
  return { ok: problems.length === 0, problems };
}

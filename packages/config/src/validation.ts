import { z } from 'zod';
import type { Platform } from './env.js';

// ─── Validation Result ────────────────────────────────────────────────────────

export interface ValidationResult<T> {
  success: boolean;
  data?: T;
  errors: ConfigError[];
}

export interface ConfigError {
  path: string;
  message: string;
  code: 'missing' | 'invalid' | 'parse_error';
  suggestion?: string;
}

// ─── Error Formatting ─────────────────────────────────────────────────────────

// zod 4 dropped `issue.received`; the offending value is available as `issue.input` when the
// schema is parsed with `reportInput: true` (see validateConfig), so the type name is rebuilt here.
function receivedType(input: unknown): string {
  if (input === null) return 'null';
  if (Array.isArray(input)) return 'array';
  return typeof input;
}

function formatZodError(error: z.ZodError): ConfigError[] {
  return error.issues.map((issue) => {
    const path = issue.path.join('.') || 'root';

    let code: ConfigError['code'] = 'invalid';
    if (issue.code === 'invalid_type' && issue.input === undefined) {
      code = 'missing';
    }

    let suggestion: string | undefined;
    if (issue.code === 'invalid_type') {
      suggestion = `Expected ${issue.expected}, received ${receivedType(issue.input)}`;
    }

    return {
      path,
      message: issue.message,
      code,
      suggestion,
    };
  });
}

// ─── Validation Function ──────────────────────────────────────────────────────

export function validateConfig<T extends z.ZodSchema>(
  schema: T,
  input: Record<string, unknown>,
  options?: {
    failFast?: boolean;
    platform?: Platform;
  }
): ValidationResult<z.infer<T>> {
  const { failFast = true } = options ?? {};

  const result = schema.safeParse(input, { reportInput: true });

  if (result.success) {
    return {
      success: true,
      data: result.data,
      errors: [],
    };
  }

  const errors = formatZodError(result.error);

  if (failFast && errors.some((e) => e.code === 'missing')) {
    const missing = errors.filter((e) => e.code === 'missing');
    throw new ConfigValidationError(missing, options?.platform);
  }

  return {
    success: false,
    errors,
  };
}

// ─── Custom Error Class ───────────────────────────────────────────────────────

export class ConfigValidationError extends Error {
  constructor(
    public readonly errors: ConfigError[],
    public readonly platform?: Platform
  ) {
    const message = formatErrorMessage(errors, platform);
    super(message);
    this.name = 'ConfigValidationError';
  }
}

function formatErrorMessage(errors: ConfigError[], platform?: Platform): string {
  const lines = [
    'Configuration validation failed:',
    '',
    ...errors.map((e) => {
      const prefix = e.code === 'missing' ? 'MISSING' : 'INVALID';
      let line = `  [${prefix}] ${e.path}: ${e.message}`;
      if (e.suggestion) {
        line += `\n           Suggestion: ${e.suggestion}`;
      }
      return line;
    }),
    '',
    platform
      ? `Please check your ${getPlatformEnvHint(platform)}`
      : 'Please check your environment variables.',
  ];

  return lines.join('\n');
}

function getPlatformEnvHint(platform: Platform): string {
  switch (platform) {
    case 'node':
      return '.env file or environment variables.';
    case 'browser':
      return 'build-time environment injection or window.__CONFIG__ object.';
    case 'react-native':
      return 'app.json, .env file, or react-native-config setup.';
  }
}

// ─── Partial Validation (for feature flags) ───────────────────────────────────

export function validatePartialConfig<T extends z.ZodSchema>(
  schema: T,
  input: Record<string, unknown>
): Partial<z.infer<T>> {
  const result: Record<string, unknown> = {};

  const shape = schema instanceof z.ZodObject ? schema.shape : {};

  for (const [key, value] of Object.entries(input)) {
    if (key in shape && value !== undefined) {
      const fieldSchema = shape[key as keyof typeof shape];
      if (fieldSchema) {
        const parseResult = fieldSchema.safeParse(value);
        if (parseResult.success) {
          result[key] = parseResult.data;
        }
      }
    }
  }

  return result as Partial<z.infer<T>>;
}

/**
 * Centralised redaction utilities for DSNs, secrets, auth tokens, and PII.
 * All logs, error responses, discovery outputs, and audit records pass through
 * these helpers before leaving process memory.
 */

const DSN_REGEX = /\b(postgres(?:ql)?):\/\/([^:@/\s]+)(?::[^@/\s]*)?@([^/\s?#]+)(\/[^\s?#]*)?(\?[^\s#]*)?/gi;
const BEARER_REGEX = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const EMAIL_REGEX = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const PEM_REGEX = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

const SENSITIVE_KEY_REGEX = /(password|passwd|secret|token|authorization|cookie|api[-_]?key|private[-_]?key|dsn|connection[-_]?string|ssn|tax[-_]?id|payment[-_]?token|card)/i;

export function redactText(input: string): string {
  return input
    .replace(PEM_REGEX, '[REDACTED_PRIVATE_KEY]')
    .replace(DSN_REGEX, (_m, scheme: string, _user: string, host: string, db = '') => {
      return `${scheme}://[REDACTED]@${host}${db}`;
    })
    .replace(BEARER_REGEX, '$1[REDACTED_TOKEN]')
    .replace(JWT_REGEX, '[REDACTED_JWT]')
    .replace(EMAIL_REGEX, '$1***@$2');
}

export function redactDsn(dsn: string): string {
  try {
    const parsed = new URL(dsn);
    const dbName = parsed.pathname.replace(/^\//, '');
    return `${parsed.protocol}//[REDACTED]@${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}/${dbName}`;
  } catch {
    return '[REDACTED_DSN]';
  }
}

export function redactObject(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_REGEX.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactObject(v, depth + 1);
      }
    }
    return out;
  }
  return '[UNSERIALIZABLE]';
}

export function maskEmailForLog(email: string | null | undefined): string | null {
  if (!email) return null;
  const parts = email.split('@');
  if (parts.length !== 2) return '[REDACTED]';
  const local = parts[0] ?? '';
  const domain = parts[1] ?? '';
  return `${local.slice(0, 1)}***@${domain}`;
}

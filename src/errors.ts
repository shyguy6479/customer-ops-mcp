import { redactText } from './security/redaction.js';

export type AppErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'AMBIGUOUS_MATCH'
  | 'FORBIDDEN'
  | 'WRITE_DISABLED'
  | 'CONFLICT'
  | 'STALE_VERSION'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'DEPENDENCY_UNAVAILABLE'
  | 'INTERNAL_ERROR';

export interface SafeErrorPayload {
  code: AppErrorCode;
  message: string;
  retryable: boolean;
  request_id: string;
  details?: Record<string, unknown>;
}

export class AppError extends Error {
  public readonly code: AppErrorCode;
  public readonly retryable: boolean;
  public readonly details: Record<string, unknown> | undefined;
  public override readonly cause?: unknown;

  constructor(
    code: AppErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.retryable = options?.retryable ?? defaultRetryable(code);
    this.details = options?.details;
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  toSafePayload(requestId: string): SafeErrorPayload {
    const payload: SafeErrorPayload = {
      code: this.code,
      message: redactText(this.message),
      retryable: this.retryable,
      request_id: requestId,
    };
    if (this.details !== undefined) {
      payload.details = this.details;
    }
    return payload;
  }
}

function defaultRetryable(code: AppErrorCode): boolean {
  return code === 'RATE_LIMITED' || code === 'TIMEOUT' || code === 'DEPENDENCY_UNAVAILABLE';
}

interface PgLikeError {
  code?: unknown;
  message?: unknown;
}

/**
 * Maps PostgreSQL driver errors into the stable, non-sensitive AppError taxonomy.
 * Never returns raw SQL strings, credentials, hostnames, stack traces, or row data.
 */
export function mapDbError(err: unknown): AppError {
  if (err instanceof AppError) return err;

  const pgErr = err as PgLikeError | null;
  const sqlState = typeof pgErr?.code === 'string' ? pgErr.code : undefined;

  switch (sqlState) {
    case '57014': // query_canceled (statement_timeout)
    case '55P03': // lock_not_available
      return new AppError('TIMEOUT', 'The database operation exceeded the configured timeout.', {
        retryable: true,
        cause: err,
      });
    case '25006': // read_only_sql_transaction
      return new AppError('WRITE_DISABLED', 'Write operations are blocked by a read-only database transaction.', {
        retryable: false,
        cause: err,
      });
    case '42501': // insufficient_privilege
      return new AppError('FORBIDDEN', 'The configured database role lacks privilege for this operation.', {
        retryable: false,
        cause: err,
      });
    case '23505': // unique_violation
      return new AppError('CONFLICT', 'A conflicting record or idempotency key already exists.', {
        retryable: false,
        cause: err,
      });
    case '23503': // foreign_key_violation
    case '23514': // check_violation
    case '22P02': // invalid_text_representation
    case '22003': // numeric_value_out_of_range
      return new AppError('INVALID_ARGUMENT', 'One or more supplied values failed database validation constraints.', {
        retryable: false,
        cause: err,
      });
    case '40001': // serialization_failure
    case '40P01': // deadlock_detected
      return new AppError('STALE_VERSION', 'Concurrent modification detected; re-read the record and retry.', {
        retryable: true,
        cause: err,
      });
    case '28P01': // invalid_password
    case '28000': // invalid_authorization_specification
      return new AppError('FORBIDDEN', 'PostgreSQL authentication failed for the configured role.', {
        retryable: false,
        cause: err,
      });
    case '3D000': // invalid_catalog_name
      return new AppError('DEPENDENCY_UNAVAILABLE', 'Configured PostgreSQL database does not exist.', {
        retryable: false,
        cause: err,
      });
    case '42P01': // undefined_table
    case '42703': // undefined_column
      return new AppError(
        'DEPENDENCY_UNAVAILABLE',
        'Expected table or column was not found in this database. Run `npm run discover` against the real schema and map src/db/queries/ to its actual tables/columns.',
        { retryable: false, cause: err },
      );
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'CERT_HAS_EXPIRED':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return new AppError(
        'DEPENDENCY_UNAVAILABLE',
        'TLS certificate verification failed when connecting to PostgreSQL (verify sslrootcert / CA chain or provider SSL parameters).',
        { retryable: false, cause: err },
      );
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'EHOSTUNREACH':
      return new AppError('DEPENDENCY_UNAVAILABLE', 'PostgreSQL host is unreachable from this runtime.', {
        retryable: true,
        cause: err,
      });
    case 'ETIMEDOUT':
      return new AppError('TIMEOUT', 'Network connection to PostgreSQL timed out.', {
        retryable: true,
        cause: err,
      });
    default:
      break;
  }

  if (sqlState && (sqlState.startsWith('08') || sqlState.startsWith('53') || sqlState.startsWith('57P'))) {
    return new AppError('DEPENDENCY_UNAVAILABLE', 'Database is temporarily unavailable.', {
      retryable: true,
      cause: err,
    });
  }

  if (err instanceof Error && /self[- ]signed certificate|unable to verify/i.test(err.message)) {
    return new AppError(
      'DEPENDENCY_UNAVAILABLE',
      'TLS certificate verification failed when connecting to PostgreSQL (verify sslrootcert / CA chain or provider SSL parameters).',
      { retryable: false, cause: err },
    );
  }

  if (err instanceof Error && /timeout/i.test(err.message)) {
    return new AppError('TIMEOUT', 'Database connection or query timed out.', {
      retryable: true,
      cause: err,
    });
  }

  return new AppError('INTERNAL_ERROR', 'An unexpected internal error occurred.', {
    retryable: false,
    cause: err,
  });
}

export function httpStatusForError(code: AppErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'FORBIDDEN':
    case 'WRITE_DISABLED':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'AMBIGUOUS_MATCH':
    case 'CONFLICT':
    case 'STALE_VERSION':
      return 409;
    case 'RATE_LIMITED':
      return 429;
    case 'DEPENDENCY_UNAVAILABLE':
      return 503;
    case 'TIMEOUT':
      return 504;
    case 'INTERNAL_ERROR':
      return 500;
  }
}

import { redactObject } from '../security/redaction.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/**
 * Structured JSON logger that writes EXCLUSIVELY to stderr so stdout remains
 * strictly reserved for the MCP stdio JSON-RPC protocol channel.
 */
export function createLogger(minLevel: LogLevel = 'info', sink?: (line: string) => void): Logger {
  const write = sink ?? ((line: string) => process.stderr.write(line + '\n'));
  const threshold = LEVEL_RANK[minLevel];

  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>) => {
    if (LEVEL_RANK[level] < threshold) return;
    const record: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      event,
      ...(fields ? (redactObject(fields) as Record<string, unknown>) : {}),
    };
    write(JSON.stringify(record));
  };

  return {
    debug: (e, f) => emit('debug', e, f),
    info: (e, f) => emit('info', e, f),
    warn: (e, f) => emit('warn', e, f),
    error: (e, f) => emit('error', e, f),
  };
}

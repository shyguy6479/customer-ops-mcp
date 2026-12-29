import { metrics as otelMetrics, trace } from '@opentelemetry/api';

/**
 * Bounded-cardinality metrics registry exposed both as Prometheus text format
 * (on the HTTP /metrics endpoint) and forwarded to any configured OpenTelemetry
 * MeterProvider / TracerProvider via @opentelemetry/api.
 *
 * IMPORTANT: Never pass customer IDs, tenant IDs, ticket IDs, or email values
 * as metric labels.
 */
export const tracer = trace.getTracer('customer-ops-mcp', '1.0.0');
const meter = otelMetrics.getMeter('customer-ops-mcp', '1.0.0');

const otelToolCalls = meter.createCounter('mcp_tool_calls_total');
const otelToolDuration = meter.createHistogram('mcp_tool_duration_seconds');
const otelDbQueryDuration = meter.createHistogram('db_query_duration_seconds');
const otelDbPoolWait = meter.createHistogram('db_pool_wait_seconds');
const otelDbTimeouts = meter.createCounter('db_timeouts_total');
const otelWriteDenials = meter.createCounter('write_denials_total');
const otelAuthDenials = meter.createCounter('auth_denials_total');

export class MetricsRegistry {
  private readonly toolCalls = new Map<string, number>();
  private readonly toolDurationSum = new Map<string, number>();
  private readonly toolDurationCount = new Map<string, number>();
  private dbQuerySum = 0;
  private dbQueryCount = 0;
  private dbPoolWaitSum = 0;
  private dbPoolWaitCount = 0;
  private dbTimeouts = 0;
  private writeDenials = 0;
  private authDenials = 0;

  recordToolCall(tool: string, outcome: string, durationSec: number): void {
    const key = `${tool}|${outcome}`;
    this.toolCalls.set(key, (this.toolCalls.get(key) ?? 0) + 1);
    this.toolDurationSum.set(tool, (this.toolDurationSum.get(tool) ?? 0) + durationSec);
    this.toolDurationCount.set(tool, (this.toolDurationCount.get(tool) ?? 0) + 1);
    otelToolCalls.add(1, { tool, outcome });
    otelToolDuration.record(durationSec, { tool, outcome });
  }

  recordDbQuery(durationSec: number): void {
    this.dbQuerySum += durationSec;
    this.dbQueryCount += 1;
    otelDbQueryDuration.record(durationSec);
  }

  recordDbPoolWait(waitSec: number): void {
    this.dbPoolWaitSum += waitSec;
    this.dbPoolWaitCount += 1;
    otelDbPoolWait.record(waitSec);
  }

  recordDbTimeout(): void {
    this.dbTimeouts += 1;
    otelDbTimeouts.add(1);
  }

  recordWriteDenial(): void {
    this.writeDenials += 1;
    otelWriteDenials.add(1);
  }

  recordAuthDenial(): void {
    this.authDenials += 1;
    otelAuthDenials.add(1);
  }

  snapshot(): Record<string, unknown> {
    const calls: Record<string, number> = {};
    for (const [k, v] of this.toolCalls) calls[k] = v;
    return {
      toolCalls: calls,
      dbQueryCount: this.dbQueryCount,
      dbQueryAvgMs: this.dbQueryCount ? Number(((this.dbQuerySum / this.dbQueryCount) * 1000).toFixed(2)) : 0,
      dbPoolWaitAvgMs: this.dbPoolWaitCount ? Number(((this.dbPoolWaitSum / this.dbPoolWaitCount) * 1000).toFixed(2)) : 0,
      dbTimeouts: this.dbTimeouts,
      writeDenials: this.writeDenials,
      authDenials: this.authDenials,
    };
  }

  renderPrometheus(): string {
    const lines: string[] = [
      '# HELP mcp_tool_calls_total Total MCP tool invocations by tool and outcome.',
      '# TYPE mcp_tool_calls_total counter',
    ];
    for (const [key, value] of this.toolCalls) {
      const [tool, outcome] = key.split('|');
      lines.push(`mcp_tool_calls_total{tool="${tool}",outcome="${outcome}"} ${value}`);
    }
    lines.push('# HELP mcp_tool_duration_seconds Sum/count of MCP tool durations in seconds.');
    lines.push('# TYPE mcp_tool_duration_seconds summary');
    for (const [tool, sum] of this.toolDurationSum) {
      lines.push(`mcp_tool_duration_seconds_sum{tool="${tool}"} ${sum.toFixed(6)}`);
      lines.push(`mcp_tool_duration_seconds_count{tool="${tool}"} ${this.toolDurationCount.get(tool) ?? 0}`);
    }
    lines.push('# HELP db_query_duration_seconds Sum/count of PostgreSQL query durations.');
    lines.push('# TYPE db_query_duration_seconds summary');
    lines.push(`db_query_duration_seconds_sum ${this.dbQuerySum.toFixed(6)}`);
    lines.push(`db_query_duration_seconds_count ${this.dbQueryCount}`);
    lines.push('# HELP db_pool_wait_seconds Sum/count of pool checkout wait times.');
    lines.push('# TYPE db_pool_wait_seconds summary');
    lines.push(`db_pool_wait_seconds_sum ${this.dbPoolWaitSum.toFixed(6)}`);
    lines.push(`db_pool_wait_seconds_count ${this.dbPoolWaitCount}`);
    lines.push('# HELP db_timeouts_total Total database timeouts.');
    lines.push('# TYPE db_timeouts_total counter');
    lines.push(`db_timeouts_total ${this.dbTimeouts}`);
    lines.push('# HELP write_denials_total Total denied write attempts.');
    lines.push('# TYPE write_denials_total counter');
    lines.push(`write_denials_total ${this.writeDenials}`);
    lines.push('# HELP auth_denials_total Total denied authentication/authorization checks.');
    lines.push('# TYPE auth_denials_total counter');
    lines.push(`auth_denials_total ${this.authDenials}`);
    return lines.join('\n') + '\n';
  }
}

export const defaultMetrics = new MetricsRegistry();

import type { AppConfig } from '../config.js';
import type { AuthContext } from '../auth/context.js';
import { AppError } from '../errors.js';
import type { Logger } from '../observability/logger.js';
import { tracer, type MetricsRegistry } from '../observability/metrics.js';
import type { InstrumentedPool } from '../db/pool.js';
import { withReadTransaction } from '../db/read.js';
import { withWriteTransaction } from '../db/write.js';
import {
  queryGetOrganisation,
  querySearchOrganisations,
  type OrgDetail,
  type OrgSummary,
} from '../db/queries/orgs.js';
import { querySearchContacts, type ContactSummary } from '../db/queries/contacts.js';
import { queryGetOrder, queryListOrders, type OrderDetail, type OrderSummary } from '../db/queries/orders.js';
import {
  queryFindOpenInvoices,
  queryGetInvoice,
  type InvoiceDetail,
  type InvoiceSummary,
} from '../db/queries/invoices.js';
import {
  queryGetTicket,
  queryListTickets,
  queryLockTicketForUpdate,
  queryUpdateTicketStatus,
  type TicketDetail,
  type TicketSummary,
} from '../db/queries/tickets.js';
import { queryListAuditEvents, type AuditEventSummary } from '../db/queries/audit.js';
import {
  defaultAuditWriter,
  recordAttemptOutcome,
  type AuditWriter,
} from '../audit/auditService.js';
import {
  hashCanonical,
  requirePermission,
  resolveAllowedOrgIds,
  signScopedToken,
  tenantScopeHash,
  verifyScopedToken,
} from '../security/tenant.js';
import { RateLimiter } from '../security/rateLimit.js';
import {
  normalizeTicketStatus,
  STATUS_TO_CODE,
  type CanonicalTicketStatus,
  type NormalizedOrderState,
} from '../domain/normalizers.js';
import { CONFORMANCE_NOTE, isTransitionAllowed } from '../domain/ticketStatusPolicy.js';
import { runTimedQuery } from '../db/pool.js';

export interface PageResult<T> {
  items: T[];
  page_size: number;
  has_more: boolean;
  next_cursor: string | null;
}

export interface RequestHistoryEntry {
  timestamp: string;
  request_id: string;
  trace_id: string;
  tool: string;
  actor_id: string;
  duration_ms: number;
  outcome: string;
  row_count: number;
  db_queries: number;
  write_operation: boolean;
  error_code: string | null;
}

export interface TicketStatusPreview {
  ticket_id: string;
  org_id: string;
  actor_id: string;
  current_status: CanonicalTicketStatus | 'unknown';
  current_raw_status: string | null;
  current_status_code: number | null;
  status_conflict: boolean;
  proposed_status: CanonicalTicketStatus;
  proposed_status_code: number;
  transition_allowed: boolean;
  expected_updated_at_token: string;
  writes_enabled: boolean;
  confirmation_token: string | null;
  confirmation_expires_at: string | null;
  note: string;
}

export interface TicketStatusUpdateResult {
  ticket_id: string;
  org_id: string;
  previous_status: string | null;
  new_status: CanonicalTicketStatus;
  new_status_code: number;
  updated_at: string;
  updated_at_token: string;
  audit_event_id: string;
  request_id: string;
  replayed: boolean;
}

export interface OpsServiceDeps {
  config: AppConfig;
  readPool: InstrumentedPool;
  writePool: InstrumentedPool | null;
  logger: Logger;
  metrics: MetricsRegistry;
  auditWriter?: AuditWriter;
  rateLimiter?: RateLimiter;
}

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const CURSOR_TTL_SECONDS = 900; // 15 min
const CONFIRM_TTL_SECONDS = 300; // 5 min
const HISTORY_LIMIT = 200;

export function clampPageSize(pageSize?: number): number {
  if (pageSize === undefined) return DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new AppError('INVALID_ARGUMENT', `page_size must be an integer between 1 and ${MAX_PAGE_SIZE}.`);
  }
  return pageSize;
}

/**
 * Shared domain service boundary used by BOTH MCP tools and the optional
 * human-facing integration console. Enforces permissions, server-derived tenant
 * scope, rate limiting, structured telemetry, timeouts, and atomic write audits.
 */
export class OpsService {
  private readonly config: AppConfig;
  private readonly readPool: InstrumentedPool;
  private readonly writePool: InstrumentedPool | null;
  private readonly logger: Logger;
  private readonly metrics: MetricsRegistry;
  private readonly auditWriter: AuditWriter;
  private readonly rateLimiter: RateLimiter;
  private readonly recentHistory: RequestHistoryEntry[] = [];

  constructor(deps: OpsServiceDeps) {
    this.config = deps.config;
    this.readPool = deps.readPool;
    this.writePool = deps.writePool;
    this.logger = deps.logger;
    this.metrics = deps.metrics;
    this.auditWriter = deps.auditWriter ?? defaultAuditWriter;
    this.rateLimiter = deps.rateLimiter ?? new RateLimiter(deps.config.rateLimitMaxPerMinute);
  }

  getStatus(): {
    serverName: string;
    serverVersion: string;
    writesEnabled: boolean;
    hasWritePool: boolean;
    readTargetRedacted: string;
    writeTargetRedacted: string | null;
    statementTimeoutMs: number;
    recentHistory: RequestHistoryEntry[];
    metrics: Record<string, unknown>;
  } {
    return {
      serverName: this.config.serverName,
      serverVersion: this.config.serverVersion,
      writesEnabled: this.config.writesEnabled,
      hasWritePool: this.writePool !== null,
      readTargetRedacted: this.readPool.redactedTarget,
      writeTargetRedacted: this.writePool ? this.writePool.redactedTarget : null,
      statementTimeoutMs: this.config.dbStatementTimeoutMs,
      recentHistory: [...this.recentHistory].reverse(),
      metrics: this.metrics.snapshot(),
    };
  }

  private async execute<T>(
    auth: AuthContext,
    tool: string,
    writeOperation: boolean,
    fn: (counter: { count: number }) => Promise<{ value: T; rowCount: number }>,
  ): Promise<T> {
    const start = performance.now();
    const counter = { count: 0 };
    return tracer.startActiveSpan(`mcp.tool.${tool}`, async (span) => {
      try {
        this.rateLimiter.consume(auth.principalId, tool);
        const { value, rowCount } = await fn(counter);
        const durationSec = (performance.now() - start) / 1000;
        this.metrics.recordToolCall(tool, 'ok', durationSec);
        this.pushHistory({
          timestamp: new Date().toISOString(),
          request_id: auth.requestId,
          trace_id: auth.traceId,
          tool,
          actor_id: auth.principalId,
          duration_ms: Math.round(durationSec * 1000),
          outcome: 'ok',
          row_count: rowCount,
          db_queries: counter.count,
          write_operation: writeOperation,
          error_code: null,
        });
        this.logger.info('mcp.tool_call', {
          request_id: auth.requestId,
          trace_id: auth.traceId,
          tool,
          actor_id: auth.principalId,
          tenant_scope_hash: tenantScopeHash(auth.tenantScopes),
          duration_ms: Math.round(durationSec * 1000),
          outcome: 'ok',
          row_count: rowCount,
          db_queries: counter.count,
          write_operation: writeOperation,
        });
        span.setAttribute('mcp.tool.name', tool);
        span.setAttribute('mcp.tool.outcome', 'ok');
        span.end();
        return value;
      } catch (err) {
        const appErr =
          err instanceof AppError
            ? err
            : new AppError('INTERNAL_ERROR', 'An unexpected internal error occurred.', { cause: err });
        const durationSec = (performance.now() - start) / 1000;
        this.metrics.recordToolCall(tool, appErr.code, durationSec);
        this.pushHistory({
          timestamp: new Date().toISOString(),
          request_id: auth.requestId,
          trace_id: auth.traceId,
          tool,
          actor_id: auth.principalId,
          duration_ms: Math.round(durationSec * 1000),
          outcome: 'error',
          row_count: 0,
          db_queries: counter.count,
          write_operation: writeOperation,
          error_code: appErr.code,
        });
        this.logger.warn('mcp.tool_call', {
          request_id: auth.requestId,
          trace_id: auth.traceId,
          tool,
          actor_id: auth.principalId,
          tenant_scope_hash: tenantScopeHash(auth.tenantScopes),
          duration_ms: Math.round(durationSec * 1000),
          outcome: 'error',
          error_code: appErr.code,
          db_queries: counter.count,
          write_operation: writeOperation,
        });
        span.setAttribute('mcp.tool.name', tool);
        span.setAttribute('mcp.tool.outcome', appErr.code);
        span.end();
        throw appErr;
      }
    });
  }

  private pushHistory(entry: RequestHistoryEntry): void {
    this.recentHistory.push(entry);
    if (this.recentHistory.length > HISTORY_LIMIT) {
      this.recentHistory.shift();
    }
  }

  private authDeny = (): void => {
    this.metrics.recordAuthDenial();
  };

  async searchOrganisations(
    auth: AuthContext,
    input: { query?: string | undefined; include_inactive?: boolean | undefined; page_size?: number | undefined; cursor?: string | undefined },
  ): Promise<PageResult<OrgSummary>> {
    return this.execute(auth, 'search_organisations', false, async (counter) => {
      requirePermission(auth, 'orgs:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, undefined, this.authDeny);
      const limit = clampPageSize(input.page_size);
      const includeInactive = input.include_inactive ?? false;
      const fh = hashCanonical({ q: input.query ?? null, includeInactive });
      let afterOrgId: string | undefined;
      if (input.cursor) {
        const parsed = verifyScopedToken(
          this.config.cursorSigningSecret,
          input.cursor,
          { op: 'search_organisations', auth, filterHash: fh },
          this.authDeny,
        );
        afterOrgId = typeof parsed.data.after_org_id === 'string' ? parsed.data.after_org_id : undefined;
      }

      const res = await withReadTransaction(this.readPool, this.metrics, (client) =>
        querySearchOrganisations(client, this.metrics, counter, {
          allowedOrgIds,
          query: input.query,
          includeInactive,
          limit,
          afterOrgId,
        }),
      );
      const nextCursor =
        res.hasMore && res.nextAfterOrgId
          ? signScopedToken(this.config.cursorSigningSecret, {
              v: 1,
              op: 'search_organisations',
              sub: auth.principalId,
              tsh: tenantScopeHash(auth.tenantScopes),
              exp: Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
              fh,
              data: { after_org_id: res.nextAfterOrgId },
            })
          : null;
      return {
        rowCount: res.items.length,
        value: { items: res.items, page_size: limit, has_more: res.hasMore, next_cursor: nextCursor },
      };
    });
  }

  async getOrganisation(auth: AuthContext, input: { org_id: string }): Promise<OrgDetail> {
    return this.execute(auth, 'get_organisation', false, async (counter) => {
      requirePermission(auth, 'orgs:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, input.org_id, this.authDeny);
      const org = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryGetOrganisation(client, this.metrics, counter, { allowedOrgIds, orgId: input.org_id }),
      );
      if (!org) throw new AppError('NOT_FOUND', `Organisation '${input.org_id}' was not found.`);
      return { value: org, rowCount: 1 };
    });
  }

  async searchContacts(
    auth: AuthContext,
    input: {
      org_id?: string | undefined;
      email?: string | undefined;
      name_prefix?: string | undefined;
      include_deleted?: boolean | undefined;
      page_size?: number | undefined;
      cursor?: string | undefined;
    },
  ): Promise<PageResult<ContactSummary>> {
    return this.execute(auth, 'search_contacts', false, async (counter) => {
      requirePermission(auth, 'contacts:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, input.org_id, this.authDeny);
      const limit = clampPageSize(input.page_size);
      const includeDeleted = input.include_deleted ?? false;
      const fh = hashCanonical({
        org_id: input.org_id ?? null,
        email: input.email?.trim().toLowerCase() ?? null,
        name_prefix: input.name_prefix?.trim().toLowerCase() ?? null,
        includeDeleted,
      });
      let afterContactId: string | undefined;
      if (input.cursor) {
        const parsed = verifyScopedToken(
          this.config.cursorSigningSecret,
          input.cursor,
          { op: 'search_contacts', auth, filterHash: fh },
          this.authDeny,
        );
        afterContactId = typeof parsed.data.after_contact_id === 'string' ? parsed.data.after_contact_id : undefined;
      }

      const res = await withReadTransaction(this.readPool, this.metrics, (client) =>
        querySearchContacts(client, this.metrics, counter, {
          allowedOrgIds,
          email: input.email,
          namePrefix: input.name_prefix,
          includeDeleted,
          limit,
          afterContactId,
        }),
      );
      const nextCursor =
        res.hasMore && res.nextAfterContactId
          ? signScopedToken(this.config.cursorSigningSecret, {
              v: 1,
              op: 'search_contacts',
              sub: auth.principalId,
              tsh: tenantScopeHash(auth.tenantScopes),
              exp: Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
              fh,
              data: { after_contact_id: res.nextAfterContactId },
            })
          : null;
      return {
        rowCount: res.items.length,
        value: { items: res.items, page_size: limit, has_more: res.hasMore, next_cursor: nextCursor },
      };
    });
  }

  async listOrders(
    auth: AuthContext,
    input: {
      org_id?: string | undefined;
      state?: NormalizedOrderState | undefined;
      page_size?: number | undefined;
      cursor?: string | undefined;
    },
  ): Promise<PageResult<OrderSummary>> {
    return this.execute(auth, 'list_orders', false, async (counter) => {
      requirePermission(auth, 'orders:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, input.org_id, this.authDeny);
      const limit = clampPageSize(input.page_size);
      const fh = hashCanonical({ org_id: input.org_id ?? null, state: input.state ?? null });
      let afterOrderDate: string | undefined;
      let afterOrderNo: string | undefined;
      if (input.cursor) {
        const parsed = verifyScopedToken(
          this.config.cursorSigningSecret,
          input.cursor,
          { op: 'list_orders', auth, filterHash: fh },
          this.authDeny,
        );
        afterOrderDate = typeof parsed.data.order_date === 'string' ? parsed.data.order_date : undefined;
        afterOrderNo = typeof parsed.data.order_no === 'string' ? parsed.data.order_no : undefined;
      }

      const res = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryListOrders(client, this.metrics, counter, {
          allowedOrgIds,
          state: input.state,
          afterOrderDate,
          afterOrderNo,
          limit,
        }),
      );
      const nextCursor =
        res.hasMore && res.nextCursorData
          ? signScopedToken(this.config.cursorSigningSecret, {
              v: 1,
              op: 'list_orders',
              sub: auth.principalId,
              tsh: tenantScopeHash(auth.tenantScopes),
              exp: Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
              fh,
              data: res.nextCursorData,
            })
          : null;
      return {
        rowCount: res.items.length,
        value: { items: res.items, page_size: limit, has_more: res.hasMore, next_cursor: nextCursor },
      };
    });
  }

  async getOrder(auth: AuthContext, input: { order_no: string }): Promise<OrderDetail> {
    return this.execute(auth, 'get_order', false, async (counter) => {
      requirePermission(auth, 'orders:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, undefined, this.authDeny);
      const order = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryGetOrder(client, this.metrics, counter, { allowedOrgIds, orderNo: input.order_no }),
      );
      if (!order) throw new AppError('NOT_FOUND', `Order '${input.order_no}' was not found.`);
      return { value: order, rowCount: 1 };
    });
  }

  async findOpenInvoices(
    auth: AuthContext,
    input: {
      org_id?: string | undefined;
      due_after?: string | undefined;
      due_before?: string | undefined;
      include_sentinel_dates?: boolean | undefined;
      page_size?: number | undefined;
      cursor?: string | undefined;
    },
  ): Promise<PageResult<InvoiceSummary>> {
    return this.execute(auth, 'find_open_invoices', false, async (counter) => {
      requirePermission(auth, 'invoices:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, input.org_id, this.authDeny);
      const limit = clampPageSize(input.page_size);
      const includeSentinelDates = input.include_sentinel_dates ?? true;
      const fh = hashCanonical({
        org_id: input.org_id ?? null,
        due_after: input.due_after ?? null,
        due_before: input.due_before ?? null,
        includeSentinelDates,
      });
      let afterDueDate: string | undefined;
      let afterInvoiceId: string | undefined;
      if (input.cursor) {
        const parsed = verifyScopedToken(
          this.config.cursorSigningSecret,
          input.cursor,
          { op: 'find_open_invoices', auth, filterHash: fh },
          this.authDeny,
        );
        afterDueDate = typeof parsed.data.due_dt === 'string' ? parsed.data.due_dt : undefined;
        afterInvoiceId = typeof parsed.data.invoice_id === 'string' ? parsed.data.invoice_id : undefined;
      }

      const res = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryFindOpenInvoices(client, this.metrics, counter, {
          allowedOrgIds,
          dueAfter: input.due_after,
          dueBefore: input.due_before,
          includeSentinelDates,
          afterDueDate,
          afterInvoiceId,
          limit,
        }),
      );
      const nextCursor =
        res.hasMore && res.nextCursorData
          ? signScopedToken(this.config.cursorSigningSecret, {
              v: 1,
              op: 'find_open_invoices',
              sub: auth.principalId,
              tsh: tenantScopeHash(auth.tenantScopes),
              exp: Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
              fh,
              data: res.nextCursorData,
            })
          : null;
      return {
        rowCount: res.items.length,
        value: { items: res.items, page_size: limit, has_more: res.hasMore, next_cursor: nextCursor },
      };
    });
  }

  async getInvoice(auth: AuthContext, input: { invoice_id: string }): Promise<InvoiceDetail> {
    return this.execute(auth, 'get_invoice', false, async (counter) => {
      requirePermission(auth, 'invoices:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, undefined, this.authDeny);
      const invoice = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryGetInvoice(client, this.metrics, counter, { allowedOrgIds, invoiceId: input.invoice_id }),
      );
      if (!invoice) throw new AppError('NOT_FOUND', `Invoice '${input.invoice_id}' was not found.`);
      return { value: invoice, rowCount: 1 };
    });
  }

  async listTickets(
    auth: AuthContext,
    input: {
      org_id?: string | undefined;
      status?: CanonicalTicketStatus | undefined;
      page_size?: number | undefined;
      cursor?: string | undefined;
    },
  ): Promise<PageResult<TicketSummary>> {
    return this.execute(auth, 'list_tickets', false, async (counter) => {
      requirePermission(auth, 'tickets:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, input.org_id, this.authDeny);
      const limit = clampPageSize(input.page_size);
      const fh = hashCanonical({ org_id: input.org_id ?? null, status: input.status ?? null });
      let afterUpdatedAtToken: string | undefined;
      let afterTicketId: string | undefined;
      if (input.cursor) {
        const parsed = verifyScopedToken(
          this.config.cursorSigningSecret,
          input.cursor,
          { op: 'list_tickets', auth, filterHash: fh },
          this.authDeny,
        );
        afterUpdatedAtToken =
          typeof parsed.data.updated_at_token === 'string' ? parsed.data.updated_at_token : undefined;
        afterTicketId = typeof parsed.data.ticket_id === 'string' ? parsed.data.ticket_id : undefined;
      }

      const res = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryListTickets(client, this.metrics, counter, {
          allowedOrgIds,
          status: input.status,
          afterUpdatedAtToken,
          afterTicketId,
          limit,
        }),
      );
      const nextCursor =
        res.hasMore && res.nextCursorData
          ? signScopedToken(this.config.cursorSigningSecret, {
              v: 1,
              op: 'list_tickets',
              sub: auth.principalId,
              tsh: tenantScopeHash(auth.tenantScopes),
              exp: Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
              fh,
              data: res.nextCursorData,
            })
          : null;
      return {
        rowCount: res.items.length,
        value: { items: res.items, page_size: limit, has_more: res.hasMore, next_cursor: nextCursor },
      };
    });
  }

  async getTicket(auth: AuthContext, input: { ticket_id: string }): Promise<TicketDetail> {
    return this.execute(auth, 'get_ticket', false, async (counter) => {
      requirePermission(auth, 'tickets:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, undefined, this.authDeny);
      const ticket = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryGetTicket(client, this.metrics, counter, { allowedOrgIds, ticketId: input.ticket_id }),
      );
      if (!ticket) throw new AppError('NOT_FOUND', `Ticket '${input.ticket_id}' was not found.`);
      return { value: ticket, rowCount: 1 };
    });
  }

  async listAuditEvents(
    auth: AuthContext,
    input: { org_id?: string | undefined; target_id?: string | undefined; page_size?: number | undefined; cursor?: string | undefined },
  ): Promise<PageResult<AuditEventSummary>> {
    return this.execute(auth, 'list_audit_events', false, async (counter) => {
      requirePermission(auth, 'audit:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, input.org_id, this.authDeny);
      const limit = clampPageSize(input.page_size);
      const fh = hashCanonical({ org_id: input.org_id ?? null, target_id: input.target_id ?? null });
      let afterOccurredAt: string | undefined;
      let afterAuditEventId: string | undefined;
      if (input.cursor) {
        const parsed = verifyScopedToken(
          this.config.cursorSigningSecret,
          input.cursor,
          { op: 'list_audit_events', auth, filterHash: fh },
          this.authDeny,
        );
        afterOccurredAt = typeof parsed.data.occurred_at === 'string' ? parsed.data.occurred_at : undefined;
        afterAuditEventId = typeof parsed.data.audit_event_id === 'string' ? parsed.data.audit_event_id : undefined;
      }

      const res = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryListAuditEvents(client, this.metrics, counter, {
          allowedOrgIds,
          targetId: input.target_id,
          afterOccurredAt,
          afterAuditEventId,
          limit,
        }),
      );
      const nextCursor =
        res.hasMore && res.nextCursorData
          ? signScopedToken(this.config.cursorSigningSecret, {
              v: 1,
              op: 'list_audit_events',
              sub: auth.principalId,
              tsh: tenantScopeHash(auth.tenantScopes),
              exp: Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
              fh,
              data: res.nextCursorData,
            })
          : null;
      return {
        rowCount: res.items.length,
        value: { items: res.items, page_size: limit, has_more: res.hasMore, next_cursor: nextCursor },
      };
    });
  }

  /**
   * Read-only preview contract for consequential ticket status updates.
   * Returns exact before/after state and a short-lived HMAC-bound confirmation token
   * tied to (principalId, tenantScopeHash, ticketId, newStatus, expectedUpdatedAtToken).
   * Never grants authorization by itself.
   */
  async previewTicketStatusUpdate(
    auth: AuthContext,
    input: { ticket_id: string; new_status: CanonicalTicketStatus },
  ): Promise<TicketStatusPreview> {
    return this.execute(auth, 'preview_ticket_status_update', false, async (counter) => {
      requirePermission(auth, 'tickets:read', this.authDeny);
      const allowedOrgIds = resolveAllowedOrgIds(auth, undefined, this.authDeny);
      const ticket = await withReadTransaction(this.readPool, this.metrics, (client) =>
        queryGetTicket(client, this.metrics, counter, { allowedOrgIds, ticketId: input.ticket_id }),
      );
      if (!ticket) throw new AppError('NOT_FOUND', `Ticket '${input.ticket_id}' was not found.`);

      const allowed = isTransitionAllowed(ticket.status, input.new_status);
      const expEpoch = Math.floor(Date.now() / 1000) + CONFIRM_TTL_SECONDS;
      const canConfirm = allowed && this.config.writesEnabled && auth.permissions.includes('tickets:write_status');
      const confirmationToken = canConfirm
        ? signScopedToken(this.config.cursorSigningSecret, {
            v: 1,
            op: 'ticket_status_update_confirm',
            sub: auth.principalId,
            tsh: tenantScopeHash(auth.tenantScopes),
            exp: expEpoch,
            data: {
              ticket_id: ticket.ticket_id,
              new_status: input.new_status,
              expected_updated_at_token: ticket.updated_at_token,
            },
          })
        : null;

      return {
        rowCount: 1,
        value: {
          ticket_id: ticket.ticket_id,
          org_id: ticket.org_id,
          actor_id: auth.principalId,
          current_status: ticket.status,
          current_raw_status: ticket.raw_status,
          current_status_code: ticket.status_code,
          status_conflict: ticket.status_conflict,
          proposed_status: input.new_status,
          proposed_status_code: STATUS_TO_CODE[input.new_status],
          transition_allowed: allowed,
          expected_updated_at_token: ticket.updated_at_token,
          writes_enabled: this.config.writesEnabled,
          confirmation_token: confirmationToken,
          confirmation_expires_at: confirmationToken ? new Date(expEpoch * 1000).toISOString() : null,
          note: this.config.writesEnabled
            ? CONFORMANCE_NOTE
            : 'Deployment is currently read-only (MCP_WRITES_ENABLED=false). No mutation can execute.',
        },
      };
    });
  }

  /**
   * Narrow write tool: updates ticket status + status_code, appends ticket_events,
   * writes integration_mcp.audit_event, and stores integration_mcp.idempotency_key
   * inside ONE atomic PostgreSQL transaction.
   */
  async updateTicketStatus(
    auth: AuthContext,
    input: {
      ticket_id: string;
      new_status: CanonicalTicketStatus;
      expected_updated_at_token: string;
      idempotency_key: string;
      reason?: string | undefined;
      confirmation_token?: string | undefined;
    },
  ): Promise<TicketStatusUpdateResult> {
    return this.execute(auth, 'update_ticket_status', true, async (counter) => {
      // 1. Write-enablement gate (fail closed)
      if (!this.config.writesEnabled || !this.writePool) {
        this.metrics.recordWriteDenial();
        recordAttemptOutcome(this.logger, {
          auth,
          operation: 'update_ticket_status',
          targetType: 'ticket',
          targetId: input.ticket_id,
          outcome: 'denied',
          errorCode: 'WRITE_DISABLED',
          writeOperation: true,
        });
        throw new AppError(
          'WRITE_DISABLED',
          'Write operations are disabled on this deployment (MCP_WRITES_ENABLED is not true).',
        );
      }

      // 2. Authorization gate (server-derived permission)
      try {
        requirePermission(auth, 'tickets:write_status', this.authDeny);
      } catch (err) {
        recordAttemptOutcome(this.logger, {
          auth,
          operation: 'update_ticket_status',
          targetType: 'ticket',
          targetId: input.ticket_id,
          outcome: 'denied',
          errorCode: 'FORBIDDEN',
          writeOperation: true,
        });
        throw err;
      }

      const allowedOrgIds = resolveAllowedOrgIds(auth, undefined, this.authDeny);
      const tsh = tenantScopeHash(auth.tenantScopes);
      const requestHash = hashCanonical({
        ticket_id: input.ticket_id,
        new_status: input.new_status,
        expected_updated_at_token: input.expected_updated_at_token,
        reason: input.reason ?? null,
      });

      // 3. Optional confirmation token check (never substitutes for auth!)
      if (input.confirmation_token) {
        const verified = verifyScopedToken(
          this.config.cursorSigningSecret,
          input.confirmation_token,
          { op: 'ticket_status_update_confirm', auth },
          this.authDeny,
        );
        if (
          verified.data.ticket_id !== input.ticket_id ||
          verified.data.new_status !== input.new_status ||
          verified.data.expected_updated_at_token !== input.expected_updated_at_token
        ) {
          recordAttemptOutcome(this.logger, {
            auth,
            operation: 'update_ticket_status',
            targetType: 'ticket',
            targetId: input.ticket_id,
            outcome: 'denied',
            errorCode: 'CONFLICT',
            writeOperation: true,
          });
          throw new AppError('CONFLICT', 'confirmation_token does not match the proposed ticket mutation.');
        }
      }

      try {
        const txResult = await withWriteTransaction(
          this.config.writesEnabled,
          this.writePool,
          this.metrics,
          async (client) => {
            // 4. Idempotency lookup scoped to (principal, tenant_scope_hash, op, target, key)
            const idemRes = await runTimedQuery<{
              request_hash: string;
              response_json: TicketStatusUpdateResult;
            }>(
              client,
              `
              SELECT request_hash, response_json
              FROM integration_mcp.idempotency_key
              WHERE principal_id = $1
                AND tenant_scope_hash = $2
                AND operation = 'update_ticket_status'
                AND target_id = $3
                AND idempotency_key = $4
              `,
              [auth.principalId, tsh, input.ticket_id, input.idempotency_key],
              this.metrics,
              counter,
            );
            const existing = idemRes.rows[0];
            if (existing) {
              if (existing.request_hash !== requestHash) {
                throw new AppError(
                  'CONFLICT',
                  'idempotency_key was already used with a different mutation payload.',
                );
              }
              return { ...existing.response_json, replayed: true };
            }

            // 5. Lock ticket row & verify tenant ownership (non-enumerating NOT_FOUND on cross-tenant)
            const locked = await queryLockTicketForUpdate(client, this.metrics, counter, {
              allowedOrgIds,
              ticketId: input.ticket_id,
            });
            if (!locked) {
              throw new AppError('NOT_FOUND', `Ticket '${input.ticket_id}' was not found.`);
            }

            // 6. Optimistic concurrency check (microsecond exact CAS token)
            if (locked.updated_at_token !== input.expected_updated_at_token) {
              throw new AppError(
                'STALE_VERSION',
                'Ticket was modified since it was last read; re-fetch with get_ticket and retry.',
                { details: { expected: input.expected_updated_at_token, current: locked.updated_at_token } },
              );
            }

            // 7. Transition invariant validation
            const currentNorm = normalizeTicketStatus(locked.status, locked.status_code);
            if (!isTransitionAllowed(currentNorm.canonicalStatus, input.new_status)) {
              throw new AppError(
                'INVALID_ARGUMENT',
                `Transition from '${currentNorm.canonicalStatus}' to '${input.new_status}' is not allowed.`,
              );
            }

            // 8. Perform domain mutation + ticket_events append
            const updated = await queryUpdateTicketStatus(client, this.metrics, counter, {
              allowedOrgIds,
              ticketId: input.ticket_id,
              newStatus: input.new_status,
              oldStatus: locked.status,
              actorLabel: `mcp:${auth.principalId}`,
            });

            // 9. Mandatory atomic success audit row in the SAME transaction
            const auditEventId = await this.auditWriter.insertSuccessAuditEvent(client, {
              auth,
              tenantId: locked.account_id,
              operation: 'update_ticket_status',
              targetType: 'ticket',
              targetId: input.ticket_id,
              idempotencyKey: input.idempotency_key,
              serverVersion: this.config.serverVersion,
              changeMetadata: {
                fields_changed: ['status', 'status_code', 'updated_at'],
                from_status: locked.status,
                from_status_code: locked.status_code,
                to_status: input.new_status,
                to_status_code: STATUS_TO_CODE[input.new_status],
                had_status_conflict: currentNorm.statusConflict,
                reason_provided: Boolean(input.reason?.trim()),
                reason_length: input.reason?.trim().length ?? 0,
              },
            });

            const responsePayload: TicketStatusUpdateResult = {
              ticket_id: input.ticket_id,
              org_id: locked.account_id,
              previous_status: locked.status,
              new_status: input.new_status,
              new_status_code: STATUS_TO_CODE[input.new_status],
              updated_at: updated.updatedAtIso,
              updated_at_token: updated.updatedAtToken,
              audit_event_id: auditEventId,
              request_id: auth.requestId,
              replayed: false,
            };

            // 10. Persist idempotency record atomically with domain write + audit event
            await runTimedQuery(
              client,
              `
              INSERT INTO integration_mcp.idempotency_key (
                principal_id,
                tenant_scope_hash,
                operation,
                target_id,
                idempotency_key,
                request_hash,
                response_json,
                audit_event_id,
                created_at
              )
              VALUES ($1, $2, 'update_ticket_status', $3, $4, $5, $6::jsonb, $7::uuid, clock_timestamp())
              `,
              [
                auth.principalId,
                tsh,
                input.ticket_id,
                input.idempotency_key,
                requestHash,
                JSON.stringify(responsePayload),
                auditEventId,
              ],
              this.metrics,
              counter,
            );

            return responsePayload;
          },
        );

        if (txResult.replayed) {
          recordAttemptOutcome(this.logger, {
            auth,
            operation: 'update_ticket_status',
            targetType: 'ticket',
            targetId: input.ticket_id,
            outcome: 'replay',
            writeOperation: true,
          });
        }
        return { value: txResult, rowCount: 1 };
      } catch (err) {
        const appErr = err instanceof AppError ? err : new AppError('INTERNAL_ERROR', 'Write transaction failed.');
        recordAttemptOutcome(this.logger, {
          auth,
          operation: 'update_ticket_status',
          targetType: 'ticket',
          targetId: input.ticket_id,
          outcome:
            appErr.code === 'CONFLICT'
              ? 'conflict'
              : appErr.code === 'STALE_VERSION'
                ? 'stale_version'
                : 'failed',
          errorCode: appErr.code,
          writeOperation: true,
        });
        throw appErr;
      }
    });
  }
}

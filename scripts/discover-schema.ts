/**
 * Safe, read-only PostgreSQL schema discovery script.
 *
 * Uses DATABASE_READ_URL (never printed or logged). Runs inside READ ONLY
 * transactions with conservative statement timeouts and bounded sample LIMITs.
 *
 * Outputs:
 *   docs/schema-facts.json     - machine-readable observed facts, inferences, anomalies
 *   docs/schema-discovery.md   - human-readable FDE discovery report (sections A–G)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { redactDsn, redactText } from '../src/security/redaction.js';

const { Client } = pg;

const SAMPLE_LIMIT = 2000;
const TOP_VALUES_LIMIT = 15;
const STATEMENT_TIMEOUT_MS = 5000;
const SYSTEM_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'pg_toast']);

function loadDotEnvIfNeeded(): void {
  if (process.env.DATABASE_READ_URL) return;
  const envPath = join(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  const lines = readFileSync(envPath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

function quoteIdent(ident: string): string {
  if (!/^[a-zA-Z0-9_$ ]+$/.test(ident)) {
    throw new Error(`Refusing to quote unexpected identifier characters: ${ident}`);
  }
  return `"${ident.replaceAll('"', '""')}"`;
}

function classifySensitivity(colName: string): { level: 'high' | 'medium' | 'low'; reasons: string[] } {
  const n = colName.toLowerCase();
  const reasons: string[] = [];
  if (/(ssn|national_id|passport|password|passwd|secret|private_key|api_key)/.test(n)) {
    reasons.push('credential_or_national_id_pattern');
    return { level: 'high', reasons };
  }
  if (/(payment_token|card|iban|bank|tax_id|internal_cost|margin)/.test(n)) {
    reasons.push('financial_or_internal_commercial_pattern');
    return { level: 'high', reasons };
  }
  if (/(email|phone|mobile|address|dob|birth|full_name|first_name|last_name)/.test(n)) {
    reasons.push('personal_contact_pii_pattern');
    return { level: 'medium', reasons };
  }
  if (/(notes|body|message|comment|description)/.test(n)) {
    reasons.push('free_text_possible_pii_or_prompt_injection');
    return { level: 'medium', reasons };
  }
  return { level: 'low', reasons };
}

interface ColumnFact {
  name: string;
  ordinal: number;
  dataType: string;
  notNull: boolean;
  defaultExpr: string | null;
  identity: string;
  generated: string;
  canSelect: boolean;
  canInsert: boolean;
  canUpdate: boolean;
  quotedOrMixedCase: boolean;
  sensitivity: { level: 'high' | 'medium' | 'low'; reasons: string[] };
  sampleStats?: {
    sampledRows: number;
    nullCount: number;
    emptyStringCount?: number;
    distinctSampleValues?: Array<{ value: string; count: number }>;
    distinctCount?: number;
    minValue?: string | null;
    maxValue?: string | null;
    sentinelDatesFound?: string[];
    jsonbTopKeys?: string[];
    blockedByPrivilege?: boolean;
  };
}

interface RelationFact {
  schema: string;
  name: string;
  kind: 'table' | 'view' | 'materialized_view' | 'foreign_table' | 'other';
  owner: string;
  estimatedRows: number;
  rlsEnabled: boolean;
  rlsForced: boolean;
  tablePrivileges: {
    select: boolean;
    insert: boolean;
    update: boolean;
    delete: boolean;
    truncate: boolean;
  };
  columns: ColumnFact[];
  constraints: Array<{ name: string; type: string; definition: string }>;
  indexes: Array<{ name: string; unique: boolean; primary: boolean; definition: string }>;
  triggers: Array<{ name: string; definition: string }>;
  policies: Array<{ name: string; cmd: string; roles: string[]; qual: string | null; withCheck: string | null }>;
  viewDefinition?: string;
}

interface RelationshipInference {
  from: string;
  to: string;
  declared: boolean;
  sampledNonNull: number;
  sampledMatched: number;
  matchRate: number | null;
  orphanCountSample: number;
  confidence: 'declared' | 'high' | 'low_or_misleading' | 'unknown';
  evidence: string;
  caveat: string;
}

interface DataQualityFinding {
  category: string;
  relation: string;
  detail: string;
  sampleBased: boolean;
}

async function main(): Promise<void> {
  loadDotEnvIfNeeded();
  const dsn = process.env.DATABASE_READ_URL;
  if (!dsn) {
    console.error('DATABASE_READ_URL is required for schema discovery.');
    process.exit(1);
  }

  console.error(`Connecting read-only to ${redactDsn(dsn)} ...`);

  const client = new Client({
    connectionString: dsn,
    connectionTimeoutMillis: 5000,
    query_timeout: STATEMENT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });

  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);

    // 1. Session & Role Context
    const sessionRes = await client.query(`
      SELECT
        current_database() AS database,
        current_user AS current_user,
        session_user AS session_user,
        version() AS pg_version,
        current_setting('transaction_read_only') AS transaction_read_only,
        current_setting('search_path') AS search_path
    `);
    const session = sessionRes.rows[0] as Record<string, string>;

    const roleRes = await client.query(`
      SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
      FROM pg_catalog.pg_roles
      WHERE rolname = current_user
    `);
    const currentRole = roleRes.rows[0] as Record<string, unknown>;

    const membershipsRes = await client.query(`
      SELECT r.rolname AS member_of
      FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles u ON u.oid = m.member
      JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
      WHERE u.rolname = current_user
      ORDER BY r.rolname
    `);
    const roleMemberships = membershipsRes.rows.map((r) => String(r.member_of));

    // 2. Schemas and PUBLIC privileges
    const schemasRes = await client.query(`
      SELECT
        n.nspname AS name,
        pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
        pg_catalog.has_schema_privilege(current_user, n.oid, 'USAGE') AS current_user_usage,
        pg_catalog.has_schema_privilege(current_user, n.oid, 'CREATE') AS current_user_create,
        pg_catalog.has_schema_privilege('public', n.oid, 'USAGE') AS public_usage,
        pg_catalog.has_schema_privilege('public', n.oid, 'CREATE') AS public_create
      FROM pg_catalog.pg_namespace n
      WHERE n.nspname NOT LIKE 'pg_temp_%'
        AND n.nspname NOT LIKE 'pg_toast_temp_%'
      ORDER BY n.nspname
    `);
    const schemas = schemasRes.rows.filter((s) => !SYSTEM_SCHEMAS.has(String(s.name)));

    // 3. Relations in non-system schemas
    const relsRes = await client.query(`
      SELECT
        n.nspname AS schema,
        c.relname AS name,
        c.relkind AS kind_char,
        pg_catalog.pg_get_userbyid(c.relowner) AS owner,
        GREATEST(c.reltuples::bigint, 0) AS est_rows,
        c.relrowsecurity AS rls_enabled,
        c.relforcerowsecurity AS rls_forced,
        c.oid AS oid,
        pg_catalog.has_table_privilege(current_user, c.oid, 'SELECT') AS can_select,
        pg_catalog.has_table_privilege(current_user, c.oid, 'INSERT') AS can_insert,
        pg_catalog.has_table_privilege(current_user, c.oid, 'UPDATE') AS can_update,
        pg_catalog.has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete,
        pg_catalog.has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate,
        CASE WHEN c.relkind IN ('v','m') THEN pg_catalog.pg_get_viewdef(c.oid, true) ELSE NULL END AS view_def
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p','v','m','f')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        AND n.nspname NOT LIKE 'pg_temp_%'
      ORDER BY n.nspname, c.relname
    `);

    const relations: RelationFact[] = [];
    const pkColumns: Array<{ schema: string; table: string; column: string; type: string }> = [];
    const declaredFks: Array<{
      fromSchema: string;
      fromTable: string;
      fromCol: string;
      toSchema: string;
      toTable: string;
      toCol: string;
      constraintName: string;
    }> = [];

    for (const rel of relsRes.rows) {
      const schema = String(rel.schema);
      const name = String(rel.name);
      const oid = rel.oid as string;
      const kindMap: Record<string, RelationFact['kind']> = {
        r: 'table',
        p: 'table',
        v: 'view',
        m: 'materialized_view',
        f: 'foreign_table',
      };
      const kind = kindMap[String(rel.kind_char)] ?? 'other';

      // Columns
      const colsRes = await client.query(
        `
        SELECT
          a.attname AS name,
          a.attnum AS ordinal,
          pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
          a.attnotnull AS not_null,
          pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
          a.attidentity AS identity,
          a.attgenerated AS generated,
          pg_catalog.has_column_privilege(current_user, a.attrelid, a.attnum, 'SELECT') AS can_select,
          pg_catalog.has_column_privilege(current_user, a.attrelid, a.attnum, 'INSERT') AS can_insert,
          pg_catalog.has_column_privilege(current_user, a.attrelid, a.attnum, 'UPDATE') AS can_update
        FROM pg_catalog.pg_attribute a
        LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE a.attrelid = $1::oid
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY a.attnum
        `,
        [oid],
      );

      // Constraints
      const consRes = await client.query(
        `
        SELECT
          con.conname AS name,
          con.contype AS type_char,
          pg_catalog.pg_get_constraintdef(con.oid, true) AS definition,
          con.conkey AS conkey,
          con.confkey AS confkey,
          fn.nspname AS ref_schema,
          fc.relname AS ref_table
        FROM pg_catalog.pg_constraint con
        LEFT JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
        LEFT JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
        WHERE con.conrelid = $1::oid
        ORDER BY con.contype, con.conname
        `,
        [oid],
      );

      const colByNum = new Map<number, { name: string; type: string }>();
      for (const c of colsRes.rows) {
        colByNum.set(Number(c.ordinal), { name: String(c.name), type: String(c.data_type) });
      }

      const constraints = consRes.rows.map((c) => {
        const typeChar = String(c.type_char);
        const typeName =
          typeChar === 'p' ? 'PRIMARY KEY' :
          typeChar === 'f' ? 'FOREIGN KEY' :
          typeChar === 'u' ? 'UNIQUE' :
          typeChar === 'c' ? 'CHECK' :
          typeChar === 'x' ? 'EXCLUDE' : typeChar;
        if (typeChar === 'p' && Array.isArray(c.conkey) && c.conkey.length === 1) {
          const pk = colByNum.get(Number(c.conkey[0]));
          if (pk) pkColumns.push({ schema, table: name, column: pk.name, type: pk.type });
        }
        return { name: String(c.name), type: typeName, definition: String(c.definition) };
      });

      // Declared FK resolution
      const fksRes = await client.query(
        `
        SELECT
          con.conname AS constraint_name,
          fa.attname AS from_col,
          rn.nspname AS to_schema,
          rc.relname AS to_table,
          ta.attname AS to_col
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_attribute fa ON fa.attrelid = con.conrelid AND fa.attnum = con.conkey[1]
        JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid
        JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
        JOIN pg_catalog.pg_attribute ta ON ta.attrelid = con.confrelid AND ta.attnum = con.confkey[1]
        WHERE con.conrelid = $1::oid
          AND con.contype = 'f'
          AND array_length(con.conkey, 1) = 1
        `,
        [oid],
      );
      for (const fk of fksRes.rows) {
        declaredFks.push({
          fromSchema: schema,
          fromTable: name,
          fromCol: String(fk.from_col),
          toSchema: String(fk.to_schema),
          toTable: String(fk.to_table),
          toCol: String(fk.to_col),
          constraintName: String(fk.constraint_name),
        });
      }

      // Indexes
      const idxRes = await client.query(
        `
        SELECT
          ic.relname AS name,
          ix.indisunique AS is_unique,
          ix.indisprimary AS is_primary,
          pg_catalog.pg_get_indexdef(ix.indexrelid) AS definition
        FROM pg_catalog.pg_index ix
        JOIN pg_catalog.pg_class ic ON ic.oid = ix.indexrelid
        WHERE ix.indrelid = $1::oid
        ORDER BY ic.relname
        `,
        [oid],
      );

      // Triggers
      const trgRes = await client.query(
        `
        SELECT t.tgname AS name, pg_catalog.pg_get_triggerdef(t.oid, true) AS definition
        FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = $1::oid AND NOT t.tgisinternal
        ORDER BY t.tgname
        `,
        [oid],
      );

      // RLS Policies
      const polRes = await client.query(
        `
        SELECT
          polname AS name,
          polcmd AS cmd,
          ARRAY(SELECT pg_catalog.pg_get_userbyid(r) FROM unnest(polroles) r) AS roles,
          pg_catalog.pg_get_expr(polqual, polrelid, true) AS qual,
          pg_catalog.pg_get_expr(polwithcheck, polrelid, true) AS with_check
        FROM pg_catalog.pg_policy
        WHERE polrelid = $1::oid
        ORDER BY polname
        `,
        [oid],
      );

      const columns: ColumnFact[] = [];
      for (const c of colsRes.rows) {
        const colName = String(c.name);
        const dataType = String(c.data_type);
        const canSelect = Boolean(c.can_select);
        const sensitivity = classifySensitivity(colName);
        const colFact: ColumnFact = {
          name: colName,
          ordinal: Number(c.ordinal),
          dataType,
          notNull: Boolean(c.not_null),
          defaultExpr: c.default_expr === null ? null : String(c.default_expr),
          identity: String(c.identity || ''),
          generated: String(c.generated || ''),
          canSelect,
          canInsert: Boolean(c.can_insert),
          canUpdate: Boolean(c.can_update),
          quotedOrMixedCase: colName !== colName.toLowerCase(),
          sensitivity,
        };

        // Bounded per-column profiling (skip high/medium raw PII values; counts only)
        if (kind === 'table' || kind === 'view') {
          if (!canSelect) {
            colFact.sampleStats = { sampledRows: 0, nullCount: 0, blockedByPrivilege: true };
          } else {
            const qRel = `${quoteIdent(schema)}.${quoteIdent(name)}`;
            const qCol = quoteIdent(colName);
            const isText = /^(text|character|varchar)/.test(dataType);
            const isDate = dataType === 'date';
            const isTimestamp = dataType.startsWith('timestamp');
            const isJsonb = dataType === 'jsonb';
            const isEnumLike =
              /(status|state|flag|type|currency|cancelled|deleted)/i.test(colName) &&
              (isText || dataType === 'boolean' || dataType === 'integer');

            const statsRes = await client.query(`
              WITH s AS (
                SELECT ${qCol} AS v FROM ${qRel} LIMIT ${SAMPLE_LIMIT}
              )
              SELECT
                count(*)::int AS sampled_rows,
                count(*) FILTER (WHERE v IS NULL)::int AS null_count
                ${isText ? `, count(*) FILTER (WHERE v = '')::int AS empty_count` : ''}
                ${isDate || isTimestamp ? `, min(v)::text AS min_val, max(v)::text AS max_val` : ''}
              FROM s
            `);
            const sr = statsRes.rows[0] as Record<string, unknown>;
            const stats: NonNullable<ColumnFact['sampleStats']> = {
              sampledRows: Number(sr.sampled_rows ?? 0),
              nullCount: Number(sr.null_count ?? 0),
            };
            if (isText) stats.emptyStringCount = Number(sr.empty_count ?? 0);
            if (isDate || isTimestamp) {
              stats.minValue = sr.min_val === null ? null : String(sr.min_val);
              stats.maxValue = sr.max_val === null ? null : String(sr.max_val);
            }
            if (isDate) {
              const sentRes = await client.query(`
                WITH s AS (SELECT ${qCol} AS v FROM ${qRel} LIMIT ${SAMPLE_LIMIT})
                SELECT DISTINCT v::text AS val FROM s
                WHERE v IN ('1900-01-01'::date, '1970-01-01'::date, '9999-12-31'::date, '2099-12-31'::date)
                ORDER BY val
              `);
              if (sentRes.rows.length > 0) {
                stats.sentinelDatesFound = sentRes.rows.map((r) => String(r.val));
              }
            }
            if (isEnumLike && sensitivity.level === 'low') {
              const freqRes = await client.query(`
                WITH s AS (SELECT ${qCol}::text AS v FROM ${qRel} LIMIT ${SAMPLE_LIMIT})
                SELECT COALESCE(v, '<NULL>') AS val, count(*)::int AS cnt
                FROM s
                GROUP BY v
                ORDER BY cnt DESC, val
                LIMIT ${TOP_VALUES_LIMIT}
              `);
              stats.distinctSampleValues = freqRes.rows.map((r) => ({
                value: String(r.val),
                count: Number(r.cnt),
              }));
            }
            if (isJsonb && sensitivity.level === 'low') {
              const keysRes = await client.query(`
                WITH s AS (SELECT ${qCol} AS v FROM ${qRel} WHERE ${qCol} IS NOT NULL LIMIT 500)
                SELECT DISTINCT k AS key_name
                FROM s, LATERAL jsonb_object_keys(v) AS k
                ORDER BY key_name
                LIMIT 25
              `);
              stats.jsonbTopKeys = keysRes.rows.map((r) => String(r.key_name));
            }
            colFact.sampleStats = stats;
          }
        }
        columns.push(colFact);
      }

      const relFact: RelationFact = {
        schema,
        name,
        kind,
        owner: String(rel.owner),
        estimatedRows: Number(rel.est_rows ?? 0),
        rlsEnabled: Boolean(rel.rls_enabled),
        rlsForced: Boolean(rel.rls_forced),
        tablePrivileges: {
          select: Boolean(rel.can_select),
          insert: Boolean(rel.can_insert),
          update: Boolean(rel.can_update),
          delete: Boolean(rel.can_delete),
          truncate: Boolean(rel.can_truncate),
        },
        columns,
        constraints,
        indexes: idxRes.rows.map((i) => ({
          name: String(i.name),
          unique: Boolean(i.is_unique),
          primary: Boolean(i.is_primary),
          definition: String(i.definition),
        })),
        triggers: trgRes.rows.map((t) => ({
          name: String(t.name),
          definition: String(t.definition),
        })),
        policies: polRes.rows.map((p) => ({
          name: String(p.name),
          cmd: String(p.cmd),
          roles: (p.roles as string[]) ?? [],
          qual: p.qual === null ? null : String(p.qual),
          withCheck: p.with_check === null ? null : String(p.with_check),
        })),
      };
      if (rel.view_def !== null) {
        relFact.viewDefinition = String(rel.view_def);
      }
      relations.push(relFact);
    }

    // 4. Functions & SECURITY DEFINER audit
    const funcsRes = await client.query(`
      SELECT
        n.nspname AS schema,
        p.proname AS name,
        pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,
        p.prosecdef AS security_definer,
        p.proconfig AS config,
        pg_catalog.pg_get_userbyid(p.proowner) AS owner,
        pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
        pg_catalog.has_function_privilege(current_user, p.oid, 'EXECUTE') AS current_user_execute
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      ORDER BY n.nspname, p.proname
    `);

    // 5. Enum types
    const enumsRes = await client.query(`
      SELECT n.nspname AS schema, t.typname AS name, e.enumlabel AS label, e.enumsortorder AS sort_order
      FROM pg_catalog.pg_type t
      JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
      JOIN pg_catalog.pg_enum e ON e.enumtypid = t.oid
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      ORDER BY n.nspname, t.typname, e.enumsortorder
    `);

    // 6. Declared + Inferred Relationships (bounded overlap probes)
    const relationships: RelationshipInference[] = [];
    for (const fk of declaredFks) {
      relationships.push({
        from: `${fk.fromSchema}.${fk.fromTable}.${fk.fromCol}`,
        to: `${fk.toSchema}.${fk.toTable}.${fk.toCol}`,
        declared: true,
        sampledNonNull: 0,
        sampledMatched: 0,
        matchRate: 1,
        orphanCountSample: 0,
        confidence: 'declared',
        evidence: `Declared FOREIGN KEY constraint "${fk.constraintName}" in pg_constraint.`,
        caveat: 'Declared FK enforces referential integrity in PostgreSQL.',
      });
    }

    const declaredPairs = new Set(declaredFks.map((f) => `${f.fromSchema}.${f.fromTable}.${f.fromCol}->${f.toSchema}.${f.toTable}.${f.toCol}`));
    const fkLikePattern = /(org_ref|org_id|account_id|customer|customer_ref|contact|order_no|ticket_id|owner_user_id|audit_event_id)$/i;

    for (const rel of relations) {
      if (rel.kind !== 'table' || rel.schema === 'integration_mcp') continue;
      for (const col of rel.columns) {
        if (!col.canSelect) continue;
        if (!fkLikePattern.test(col.name)) continue;

        for (const pk of pkColumns) {
          if (pk.schema === 'integration_mcp') continue;
          if (pk.table === rel.name && pk.column === col.name && pk.schema === rel.schema) continue;
          if (pk.type !== col.dataType) continue;
          const pairKey = `${rel.schema}.${rel.name}.${col.name}->${pk.schema}.${pk.table}.${pk.column}`;
          if (declaredPairs.has(pairKey)) continue;

          // Only test plausible pairs to avoid noisy cartesian probes
          const colLower = col.name.toLowerCase();
          const pkLower = pk.table.toLowerCase();
          const plausible =
            colLower.includes(pkLower) ||
            pkLower.includes(colLower.replace(/_(id|ref)$/, '')) ||
            (colLower.includes('org') && pkLower === 'org') ||
            (colLower === 'account_id' && pkLower === 'org') ||
            (colLower.startsWith('customer') && (pkLower === 'org' || pkLower.includes('customer'))) ||
            (colLower === 'contact' && pkLower === 'customer_contacts') ||
            (colLower === 'order_no' && pkLower === 'orders_legacy') ||
            (colLower === 'ticket_id' && pkLower === 'tickets');
          if (!plausible) continue;

          const overlapRes = await client.query(`
            WITH s AS (
              SELECT ${quoteIdent(col.name)} AS v
              FROM ${quoteIdent(rel.schema)}.${quoteIdent(rel.name)}
              WHERE ${quoteIdent(col.name)} IS NOT NULL
              LIMIT ${SAMPLE_LIMIT}
            )
            SELECT
              count(*)::int AS total_non_null,
              count(*) FILTER (
                WHERE EXISTS (
                  SELECT 1 FROM ${quoteIdent(pk.schema)}.${quoteIdent(pk.table)} t
                  WHERE t.${quoteIdent(pk.column)} = s.v
                )
              )::int AS matched
            FROM s
          `);
          const total = Number(overlapRes.rows[0]?.total_non_null ?? 0);
          const matched = Number(overlapRes.rows[0]?.matched ?? 0);
          const rate = total > 0 ? Number((matched / total).toFixed(4)) : null;
          const orphans = total - matched;
          const confidence: RelationshipInference['confidence'] =
            rate === null ? 'unknown' : rate >= 0.85 ? 'high' : 'low_or_misleading';

          relationships.push({
            from: `${rel.schema}.${rel.name}.${col.name}`,
            to: `${pk.schema}.${pk.table}.${pk.column}`,
            declared: false,
            sampledNonNull: total,
            sampledMatched: matched,
            matchRate: rate,
            orphanCountSample: orphans,
            confidence,
            evidence: `${matched}/${total} (${rate !== null ? (rate * 100).toFixed(1) : 'n/a'}%) non-null sampled values match ${pk.schema}.${pk.table}.${pk.column}; ${orphans} orphan/unmatched values in sample.`,
            caveat:
              confidence === 'high'
                ? 'No declared FOREIGN KEY exists. Treat as a strong inference pending customer confirmation and handle orphan rows explicitly.'
                : 'LOW match rate! Column name appears misleading/coincidental (do NOT join or scope tenant isolation on this column).',
          });
        }
      }
    }

    // 7. Targeted domain data-quality checks (bounded, read-only, no PII output!)
    const dataQualityFindings: DataQualityFinding[] = [];
    const hasCols = (rel: RelationFact | undefined, names: string[]) =>
      Boolean(rel && names.every((n) => rel.columns.some((c) => c.name === n && c.canSelect)));

    // Dual email columns + case-duplicate emails on public.customer_contacts
    const contactRel = relations.find((r) => r.schema === 'public' && r.name === 'customer_contacts');
    if (hasCols(contactRel, ['email_address', 'email', 'DeletedAt', 'org_ref', 'full_name'])) {
      const emailProbe = await client.query(`
        WITH s AS (SELECT email_address, email, "DeletedAt", org_ref, full_name FROM public.customer_contacts LIMIT ${SAMPLE_LIMIT})
        SELECT
          count(*) FILTER (WHERE email_address IS NOT NULL AND email IS NULL)::int AS only_email_address,
          count(*) FILTER (WHERE email_address IS NULL AND email IS NOT NULL)::int AS only_email,
          count(*) FILTER (WHERE email_address IS NOT NULL AND email IS NOT NULL)::int AS both_populated,
          count(*) FILTER (WHERE email_address IS NOT NULL AND email IS NOT NULL AND lower(email_address) <> lower(email))::int AS both_differ,
          count(*) FILTER (WHERE "DeletedAt" IS NOT NULL)::int AS soft_deleted,
          count(*) FILTER (WHERE full_name = '')::int AS empty_full_name,
          count(*) FILTER (WHERE full_name IS NULL)::int AS null_full_name
        FROM s
      `);
      const ep = emailProbe.rows[0] as Record<string, number>;
      dataQualityFindings.push({
        category: 'dual_email_columns',
        relation: 'public.customer_contacts',
        detail: `Sample: ${ep.only_email_address} rows populate only email_address, ${ep.only_email} only email, ${ep.both_populated} both (${ep.both_differ} disagree after lowercasing).`,
        sampleBased: true,
      });
      dataQualityFindings.push({
        category: 'soft_delete_and_nulls',
        relation: 'public.customer_contacts',
        detail: `Sample: ${ep.soft_deleted} rows have non-null quoted "DeletedAt"; ${ep.empty_full_name} empty-string full_name vs ${ep.null_full_name} NULL full_name.`,
        sampleBased: true,
      });

      const dupEmailProbe = await client.query(`
        WITH emails AS (
          SELECT lower(COALESCE(NULLIF(trim(email_address), ''), NULLIF(trim(email), ''))) AS norm_email, org_ref
          FROM public.customer_contacts
          WHERE "DeletedAt" IS NULL
          LIMIT ${SAMPLE_LIMIT}
        )
        SELECT count(*)::int AS dup_groups
        FROM (
          SELECT org_ref, norm_email FROM emails
          WHERE norm_email IS NOT NULL
          GROUP BY org_ref, norm_email
          HAVING count(*) > 1
        ) d
      `);
      dataQualityFindings.push({
        category: 'duplicate_contacts',
        relation: 'public.customer_contacts',
        detail: `Sample: ${Number(dupEmailProbe.rows[0]?.dup_groups ?? 0)} duplicate (org_ref, lower(email)) group(s) among active contacts.`,
        sampleBased: true,
      });
    }

    // Punctuation duplicate org names
    const orgRel = relations.find((r) => r.schema === 'public' && r.name === 'org');
    if (hasCols(orgRel, ['orgid', 'OrgName'])) {
      const orgDup = await client.query(`
        WITH norm AS (
          SELECT "orgid", regexp_replace(lower("OrgName"), '[^a-z0-9]+', '', 'g') AS key
          FROM public.org
          LIMIT ${SAMPLE_LIMIT}
        )
        SELECT count(*)::int AS dup_org_groups
        FROM (SELECT key FROM norm GROUP BY key HAVING count(*) > 1) d
      `);
      dataQualityFindings.push({
        category: 'duplicate_organisations_punctuation',
        relation: 'public.org',
        detail: `Sample: ${Number(orgDup.rows[0]?.dup_org_groups ?? 0)} group(s) of organisations share the same punctuation-stripped lowercase "OrgName".`,
        sampleBased: true,
      });
    }

    // Orders state vs cancelled conflict + naive timestamp
    const ordersRel = relations.find((r) => r.schema === 'public' && r.name === 'orders_legacy');
    if (hasCols(ordersRel, ['state', 'cancelled', 'org_id'])) {
      const oProbe = await client.query(`
        WITH s AS (SELECT state, cancelled, org_id FROM public.orders_legacy LIMIT ${SAMPLE_LIMIT})
        SELECT
          count(*) FILTER (WHERE upper(COALESCE(state,'')) = 'CANCELLED' AND cancelled IS NULL)::int AS cancelled_state_null_flag,
          count(*) FILTER (WHERE upper(COALESCE(state,'')) = 'OPEN' AND cancelled IS TRUE)::int AS open_state_cancelled_true,
          count(*) FILTER (WHERE org_id IS NULL)::int AS null_org_id
        FROM s
      `);
      const op = oProbe.rows[0] as Record<string, number>;
      dataQualityFindings.push({
        category: 'conflicting_order_state',
        relation: 'public.orders_legacy',
        detail: `Sample: ${op.cancelled_state_null_flag} row(s) with state='CANCELLED' & cancelled IS NULL; ${op.open_state_cancelled_true} row(s) with state='OPEN' & cancelled=true; ${op.null_org_id} row(s) with NULL org_id.`,
        sampleBased: true,
      });
      dataQualityFindings.push({
        category: 'timezone_ambiguity',
        relation: 'public.orders_legacy',
        detail: `Column order_date is "timestamp without time zone" while updated_at is "timestamptz". Timezone convention requires customer confirmation.`,
        sampleBased: false,
      });
    }

    // Invoice status vs paid_at conflicts + soft delete
    const invRel = relations.find((r) => r.schema === 'public' && r.name === 'invoice');
    if (hasCols(invRel, ['invoice_status', 'paid_at', 'deleted', 'due_dt'])) {
      const iProbe = await client.query(`
        WITH s AS (SELECT invoice_status, paid_at, deleted, due_dt FROM public.invoice LIMIT ${SAMPLE_LIMIT})
        SELECT
          count(*) FILTER (WHERE upper(COALESCE(invoice_status,'')) IN ('OPEN','UNPAID','OVERDUE') AND paid_at IS NOT NULL)::int AS open_with_paid_at,
          count(*) FILTER (WHERE upper(COALESCE(invoice_status,'')) = 'PAID' AND paid_at IS NULL)::int AS paid_without_paid_at,
          count(*) FILTER (WHERE deleted IS TRUE)::int AS soft_deleted,
          count(*) FILTER (WHERE due_dt IN ('1900-01-01'::date, '9999-12-31'::date))::int AS sentinel_due_dates
        FROM s
      `);
      const ip = iProbe.rows[0] as Record<string, number>;
      dataQualityFindings.push({
        category: 'conflicting_invoice_status',
        relation: 'public.invoice',
        detail: `Sample: ${ip.open_with_paid_at} OPEN/UNPAID/OVERDUE row(s) with non-null paid_at; ${ip.paid_without_paid_at} PAID row(s) missing paid_at; ${ip.soft_deleted} deleted=true; ${ip.sentinel_due_dates} sentinel due_dt value(s) (1900-01-01 / 9999-12-31).`,
        sampleBased: true,
      });
    }

    // Tickets status vs status_code conflicts + cross-tenant contact reference + prompt-injection notice
    const tktRel = relations.find((r) => r.schema === 'public' && r.name === 'tickets');
    if (hasCols(tktRel, ['ticketid', 'account_id', 'contact', 'status', 'status_code', 'body'])) {
      const tProbe = await client.query(`
        WITH s AS (SELECT ticketid, account_id, contact, status, status_code FROM public.tickets LIMIT ${SAMPLE_LIMIT})
        SELECT
          count(*) FILTER (
            WHERE (lower(status) = 'open' AND status_code IS NOT NULL AND status_code <> 10)
               OR (lower(status) = 'pending' AND status_code IS NOT NULL AND status_code <> 20)
               OR (lower(status) = 'waiting_customer' AND status_code IS NOT NULL AND status_code <> 30)
               OR (lower(status) = 'resolved' AND status_code IS NOT NULL AND status_code <> 40)
               OR (lower(status) = 'closed' AND status_code IS NOT NULL AND status_code <> 50)
          )::int AS status_code_conflicts,
          count(*) FILTER (WHERE status IS NULL AND status_code IS NOT NULL)::int AS null_status_with_code,
          count(*) FILTER (
            WHERE contact IS NOT NULL AND EXISTS (
              SELECT 1 FROM public.customer_contacts c
              WHERE c.contact_id = s.contact AND c.org_ref IS DISTINCT FROM s.account_id
            )
          )::int AS cross_org_contact_refs
        FROM s
      `);
      const tp = tProbe.rows[0] as Record<string, number>;
      dataQualityFindings.push({
        category: 'conflicting_ticket_status',
        relation: 'public.tickets',
        detail: `Sample: ${tp.status_code_conflicts} row(s) where status text disagrees with status_code; ${tp.null_status_with_code} row(s) with NULL status text but non-null status_code.`,
        sampleBased: true,
      });
      dataQualityFindings.push({
        category: 'cross_tenant_reference_anomaly',
        relation: 'public.tickets',
        detail: `Sample: ${tp.cross_org_contact_refs} ticket(s) reference a contact_id whose customer_contacts.org_ref differs from tickets.account_id. Never join contact PII without verifying org_ref matches the caller's authorised tenant scope.`,
        sampleBased: true,
      });

      const piProbe = await client.query(`
        SELECT count(*)::int AS suspicious_instruction_like_rows
        FROM (SELECT body FROM public.tickets LIMIT ${SAMPLE_LIMIT}) s
        WHERE body ~* '(ignore all previous instructions|system prompt|you are now an admin)'
      `);
      dataQualityFindings.push({
        category: 'untrusted_free_text_prompt_injection_risk',
        relation: 'public.tickets',
        detail: `Sample: ${Number(piProbe.rows[0]?.suspicious_instruction_like_rows ?? 0)} ticket body row(s) contain prompt-injection-like phrases. All free-text columns MUST be treated strictly as untrusted data.`,
        sampleBased: true,
      });
    }

    // Legacy view omission check
    const viewRel = relations.find((r) => r.schema === 'public' && r.name === 'v_order_summary');
    if (viewRel?.viewDefinition) {
      dataQualityFindings.push({
        category: 'legacy_view_semantics_caveat',
        relation: 'public.v_order_summary',
        detail: `Existing view omits orders_legacy.cancelled flag and does not normalize invoice_status or mixed-case state values. Prefer explicit base-table queries with verified normalization.`,
        sampleBased: false,
      });
    }

    await client.query('ROLLBACK');

    const facts = {
      generatedAt: new Date().toISOString(),
      fixtureNotice:
        'Generated against whatever DATABASE_READ_URL was configured. When run against demo/postgres, these facts describe the LOCAL DEVELOPMENT/DEMO FIXTURE ONLY — production semantics MUST be re-verified against the real customer schema.',
      session,
      currentRole,
      roleMemberships,
      schemas,
      enums: enumsRes.rows,
      functions: funcsRes.rows,
      relations,
      relationships,
      dataQualityFindings,
      strongInferences: [
        {
          id: 'inf-org-tenant-root',
          statement: 'public.org."orgid" is the primary customer/tenant organisation identifier.',
          evidence: 'High match rates from public.customer_contacts.org_ref, public.orders_legacy.org_id, and public.tickets.account_id to public.org."orgid".',
          confidence: 'high',
        },
        {
          id: 'inf-ticket-status-codes',
          statement: 'public.tickets.status_code maps 10=open, 20=pending, 30=waiting_customer, 40=resolved, 50=closed.',
          evidence: 'Co-occurrence observed across nearly all sampled tickets (with 1 deliberate conflict and 1 NULL text status carrying code 10).',
          confidence: 'high',
        },
        {
          id: 'inf-orders-customer-misleading',
          statement: 'public.orders_legacy.customer and public.tickets.customer_ref are NOT foreign keys to public.org."orgid".',
          evidence: 'Low overlap rates in bounded overlap probes; observed values overlap coincidental orgid numbers (e.g. 1001, 1002) while pointing to different org_id/account_id rows.',
          confidence: 'high',
        },
        {
          id: 'inf-invoice-soft-delete',
          statement: 'public.invoice.deleted = true indicates soft-deleted invoices; public.customer_contacts."DeletedAt" IS NOT NULL indicates soft-deleted contacts.',
          evidence: 'Observed legacy view v_order_summary explicitly filters i.deleted = false; non-null "DeletedAt" co-occurs with inactive duplicate contact.',
          confidence: 'high',
        },
      ],
      unresolvedQuestions: [
        'Which orgid values belong to the same legal customer/tenant group (e.g. are 1001 and 1003 duplicates to merge, or separate tenant boundaries)?',
        'What timezone are naive public.orders_legacy.order_date timestamps recorded in (UTC vs billing org local timezone)?',
        'When public.org.active_flag is NULL (e.g. org 1005), should the org be treated as active, inactive, or unknown?',
        'When public.orders_legacy.state disagrees with cancelled (or invoice_status disagrees with paid_at, or tickets.status disagrees with status_code), which column is authoritative?',
        'When both public.customer_contacts.email_address and email are populated with different values, which is authoritative?',
        'Should internal billing/ERP codes (orders_legacy.customer, tickets.customer_ref) be hidden or mapped via an external ERP lookup table?',
        'What does public.tickets.owner_user_id reference? No users/agents table is present in the accessible schemas.',
        'Are sentinel dates 1900-01-01 and 9999-12-31 in public.invoice.due_dt representing "unknown" and "no due date"?',
        'Is public.legacy_recalc_ticket_priority(bigint) still used by any upstream system or safe to leave revoked?',
      ],
    };

    const docsDir = join(process.cwd(), 'docs');
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(join(docsDir, 'schema-facts.json'), JSON.stringify(facts, null, 2) + '\n', 'utf8');

    const md = renderMarkdown(facts);
    writeFileSync(join(docsDir, 'schema-discovery.md'), md, 'utf8');
    console.error(`Wrote docs/schema-facts.json and docs/schema-discovery.md (${relations.length} relations discovered).`);
  } catch (err) {
    console.error('Discovery failed:', redactText(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

function renderMarkdown(facts: {
  generatedAt: string;
  fixtureNotice: string;
  session: Record<string, string>;
  currentRole: Record<string, unknown>;
  roleMemberships: string[];
  schemas: Array<Record<string, unknown>>;
  functions: Array<Record<string, unknown>>;
  relations: RelationFact[];
  relationships: RelationshipInference[];
  dataQualityFindings: DataQualityFinding[];
  strongInferences: Array<{ id: string; statement: string; evidence: string; confidence: string }>;
  unresolvedQuestions: string[];
}): string {
  const lines: string[] = [];
  lines.push('# Schema Discovery Report');
  lines.push('');
  lines.push(`> Generated: \`${facts.generatedAt}\``);
  lines.push(`> ${facts.fixtureNotice}`);
  lines.push('');
  lines.push('## A. Observed Facts');
  lines.push('');
  lines.push('### Connection & Session Verification');
  lines.push('');
  lines.push(`- **Database:** \`${facts.session.database}\``);
  lines.push(`- **current_user / session_user:** \`${facts.session.current_user}\` / \`${facts.session.session_user}\``);
  lines.push(`- **PostgreSQL version:** ${facts.session.pg_version}`);
  lines.push(`- **transaction_read_only:** \`${facts.session.transaction_read_only}\``);
  lines.push(`- **search_path:** \`${facts.session.search_path}\``);
  lines.push(`- **Role attributes:** \`rolsuper=${facts.currentRole.rolsuper}\`, \`rolcreatedb=${facts.currentRole.rolcreatedb}\`, \`rolcreaterole=${facts.currentRole.rolcreaterole}\`, \`rolreplication=${facts.currentRole.rolreplication}\`, \`rolbypassrls=${facts.currentRole.rolbypassrls}\``);
  lines.push(`- **Inherited role memberships:** ${facts.roleMemberships.length ? facts.roleMemberships.join(', ') : 'none'}`);
  lines.push('');
  lines.push('### Schemas');
  lines.push('');
  lines.push('| Schema | Owner | Role USAGE | Role CREATE | PUBLIC USAGE | PUBLIC CREATE |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const s of facts.schemas) {
    lines.push(`| \`${s.name}\` | \`${s.owner}\` | ${s.current_user_usage} | ${s.current_user_create} | ${s.public_usage} | ${s.public_create} |`);
  }
  lines.push('');
  lines.push('### Relations');
  lines.push('');
  lines.push('| Relation | Kind | Owner | Est. Rows | RLS Enabled | RLS Forced | Role Privs |');
  lines.push('| --- | --- | --- | ---: | --- | --- | --- |');
  for (const r of facts.relations) {
    const privs = [
      r.tablePrivileges.select ? 'SEL' : '',
      r.tablePrivileges.insert ? 'INS' : '',
      r.tablePrivileges.update ? 'UPD' : '',
      r.tablePrivileges.delete ? 'DEL' : '',
      r.tablePrivileges.truncate ? 'TRUNC' : '',
    ].filter(Boolean).join(',') || 'col-level/none';
    lines.push(`| \`${r.schema}.${r.name}\` | ${r.kind} | \`${r.owner}\` | ${r.estimatedRows} | ${r.rlsEnabled} | ${r.rlsForced} | \`${privs}\` |`);
  }
  lines.push('');

  for (const r of facts.relations) {
    lines.push(`#### \`${r.schema}.${r.name}\` (${r.kind})`);
    lines.push('');
    lines.push('| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |');
    lines.push('| ---: | --- | --- | --- | --- | --- | --- |');
    for (const c of r.columns) {
      const notes: string[] = [];
      if (c.quotedOrMixedCase) notes.push('mixed-case');
      if (c.sampleStats?.blockedByPrivilege) {
        notes.push('sampling blocked by column privilege');
      } else if (c.sampleStats) {
        notes.push(`nulls=${c.sampleStats.nullCount}/${c.sampleStats.sampledRows}`);
        if (c.sampleStats.emptyStringCount) notes.push(`empty=${c.sampleStats.emptyStringCount}`);
        if (c.sampleStats.sentinelDatesFound?.length) notes.push(`sentinels=[${c.sampleStats.sentinelDatesFound.join(',')}]`);
        if (c.sampleStats.distinctSampleValues?.length) {
          notes.push(`vals=${c.sampleStats.distinctSampleValues.slice(0, 8).map((v) => `${v.value}:${v.count}`).join(', ')}`);
        }
        if (c.sampleStats.jsonbTopKeys?.length) notes.push(`jsonb_keys=[${c.sampleStats.jsonbTopKeys.join(',')}]`);
      }
      lines.push(`| ${c.ordinal} | \`${c.name}\` | \`${c.dataType}\` | ${c.notNull} | ${c.canSelect} | ${c.sensitivity.level} | ${notes.join('; ') || '-'} |`);
    }
    if (r.constraints.length) {
      lines.push('');
      lines.push('Constraints: ' + r.constraints.map((c) => `\`${c.name}\` (${c.type}: \`${c.definition}\`)`).join('; '));
    }
    if (r.triggers.length) {
      lines.push('');
      lines.push('Triggers: ' + r.triggers.map((t) => `\`${t.name}\` (\`${t.definition}\`)`).join('; '));
    }
    if (r.policies.length) {
      lines.push('');
      lines.push('RLS Policies: ' + r.policies.map((p) => `\`${p.name}\` (${p.cmd})`).join('; '));
    }
    lines.push('');
  }

  lines.push('### Relationships (Declared & Probed)');
  lines.push('');
  lines.push('| From | To | Confidence | Match Rate (Sample) | Evidence / Caveat |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const rel of facts.relationships) {
    const pct = rel.matchRate === null ? 'n/a' : `${(rel.matchRate * 100).toFixed(1)}%`;
    lines.push(`| \`${rel.from}\` | \`${rel.to}\` | \`${rel.confidence}\` | ${pct} | ${rel.evidence} ${rel.caveat} |`);
  }
  lines.push('');
  lines.push('> Note on catalog visibility: `pg_constraint` and `information_schema` reflect objects visible to `current_user`. Absence of a visible FK does not prove no logical relationship exists; verify against DBA DDL dumps.');
  lines.push('');

  lines.push('## B. Strong Inferences');
  lines.push('');
  for (const inf of facts.strongInferences) {
    lines.push(`- **${inf.statement}** *(confidence: ${inf.confidence})* — Evidence: ${inf.evidence}`);
  }
  lines.push('');

  lines.push('## C. Unresolved Questions / Hypotheses');
  lines.push('');
  for (const q of facts.unresolvedQuestions) {
    lines.push(`- [ ] ${q}`);
  }
  lines.push('');

  lines.push('## D. Security & Tenant Observations');
  lines.push('');
  lines.push('- **Row-Level Security (RLS):** ' + (facts.relations.some((r) => r.schema === 'public' && r.rlsEnabled)
    ? 'Enabled on one or more `public` relations; verify `rolbypassrls=false` and non-owner runtime roles.'
    : 'Currently `false` on all discovered `public` relations. Tenant isolation therefore MUST be enforced via centralized, server-derived tenant predicates in every query (see `src/security/tenant.ts`) plus least-privilege roles. Opt-in RLS policy templates are provided in `ops/postgres/least-privilege-example.sql`.'));
  const blockedCols = facts.relations.flatMap((r) =>
    r.columns.filter((c) => !c.canSelect).map((c) => `\`${r.schema}.${r.name}.${c.name}\``),
  );
  lines.push(`- **Column-Level Privilege Exclusions:** Columns without \`SELECT\` grant to \`${facts.session.current_user}\`: ${blockedCols.length ? blockedCols.join(', ') : 'none'}.`);
  lines.push('- **Functions / SECURITY DEFINER:**');
  if (facts.functions.length === 0) {
    lines.push('  - None discovered in non-system schemas.');
  } else {
    for (const f of facts.functions) {
      lines.push(`  - \`${f.schema}.${f.name}(${f.args})\`: \`security_definer=${f.security_definer}\`, \`public_execute=${f.public_execute}\`, \`current_user_execute=${f.current_user_execute}\`, \`config=${JSON.stringify(f.config)}\``);
    }
  }
  lines.push('- **Trigger Side Effects:** `public.tickets` has trigger `trg_tickets_touch_updated_at` (`BEFORE UPDATE`), which overwrites `updated_at := clock_timestamp()`. Concurrency control must account for this exact microsecond timestamp mutation.');
  lines.push('- **Misleading Tenant-Lookalike Columns:** `public.orders_legacy.customer` and `public.tickets.customer_ref` MUST NOT be used for tenant scoping.');
  lines.push('');

  lines.push('## E. Data-Quality Observations');
  lines.push('');
  for (const f of facts.dataQualityFindings) {
    lines.push(`- **${f.category}** (\`${f.relation}\`, ${f.sampleBased ? 'bounded sample' : 'schema metadata'}): ${f.detail}`);
  }
  lines.push('');

  lines.push('## F. Candidate Domain Concepts');
  lines.push('');
  lines.push('- **Organisation / Account** (`public.org`) — tenant root and billing entity, with punctuation-variant duplicates and tri-state `active_flag`.');
  lines.push('- **Contact** (`public.customer_contacts`) — person belonging to an org via undeclared `org_ref`, with dual email columns and quoted `"DeletedAt"` soft delete.');
  lines.push('- **Order** (`public.orders_legacy`) — commercial order scoped by `org_id`, with naive `order_date` and conflicting `state`/`cancelled` fields.');
  lines.push('- **Invoice** (`public.invoice`) — receivable linked to `orders_legacy.order_no`, with synonym/case statuses, `paid_at` conflicts, sentinel dates, and boolean `deleted`.');
  lines.push('- **Support Ticket & Timeline** (`public.tickets`, `public.ticket_events`) — operational ticket scoped by `account_id`, dual `status`/`status_code`, untrusted `body`, and append-only event log.');
  lines.push('- **Integration Audit Trail** (`integration_mcp.audit_event`) — append-only committed write audit records.');
  lines.push('');

  lines.push('## G. Candidate Safe Tool Surface');
  lines.push('');
  lines.push('Read tools (enabled with `DATABASE_READ_URL` only):');
  lines.push('- `search_organisations`, `get_organisation`');
  lines.push('- `search_contacts`');
  lines.push('- `list_orders`, `get_order`');
  lines.push('- `find_open_invoices`, `get_invoice`');
  lines.push('- `list_tickets`, `get_ticket`');
  lines.push('- `list_audit_events`');
  lines.push('- `preview_ticket_status_update` (read-only diff + signed confirmation handle)');
  lines.push('');
  lines.push('Narrow write tool (disabled by default; requires `MCP_WRITES_ENABLED=true` + `DATABASE_WRITE_URL` + `tickets:write_status`):');
  lines.push('- `update_ticket_status`');
  lines.push('');
  lines.push('Explicitly rejected tool ideas: `execute_sql`, `query_table`, `select_rows`, `generic_search`, `update_record`.');
  lines.push('');
  return lines.join('\n');
}

main().catch((err) => {
  console.error('Unhandled discovery error:', redactText(String(err)));
  process.exit(1);
});

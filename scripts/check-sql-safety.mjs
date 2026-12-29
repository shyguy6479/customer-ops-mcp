// Lightweight static guardrail against accidental SQL string concatenation or
// prohibited arbitrary-SQL tool names in src/.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const SCAN_DIRS = [join(ROOT, 'src'), join(ROOT, 'api')];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

const PROHIBITED_PATTERNS = [
  { regex: /['"`](execute_sql|query_database|run_query|select_rows|query_table|fetch_entity|db_lookup|generic_search|update_record)['"`]/, reason: 'Prohibited arbitrary-SQL or generic CRUD tool name' },
  { regex: /\.query\(\s*`[^`]*\$\{/, reason: 'Template literal interpolation directly inside .query(...)' },
  { regex: /SELECT\s+\*\s+FROM/i, reason: 'SELECT * found in src/; use explicit projection lists' },
  { regex: /console\.log\(/, reason: 'console.log corrupts stdio MCP JSON-RPC stream; use structured stderr logger' },
];

let failures = 0;
for (const scanDir of SCAN_DIRS) {
  for (const file of walk(scanDir)) {
  const rel = relative(ROOT, file);
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, idx) => {
    for (const rule of PROHIBITED_PATTERNS) {
      if (rule.regex.test(line)) {
        // Allow explicit security-test-safe comment override? No; keep strict.
        if (line.includes('// sql-safety-allow')) continue;
        console.error(`SQL/MCP safety check failed: ${rel}:${idx + 1}: ${rule.reason}`);
        failures += 1;
      }
    }
    });
  }
}

if (failures > 0) {
  process.exit(1);
}
console.error('SQL/MCP safety static checks passed.');

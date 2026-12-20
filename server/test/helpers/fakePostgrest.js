// In-memory stand-in for a PostgREST API (only what src/pgstore.js and src/lender/leadDb.js send).
const UNIQUE = {
  app_admins: [['email']], workspaces: [['uuid']], app_users: [['id'], ['email']], app_jobs: [['id']],
  app_search_leads: [['seq']], app_usage: [['workspace_uuid', 'day']],
  lender_leads: [['workspace_uuid', 'id']], lender_lead_runs: [['workspace_uuid', 'name']], lender_rep_batches: [['workspace_uuid', 'id']],
  paid_api_settings: [['provider']], paid_api_usage: [['provider', 'day']], paid_api_cache: [['provider', 'key']],
  // sql/011 (Connected apps + sending); leave them out with createFakePostgrest(host, { without: [...] })
  connect_campaigns: [['id']], connect_recipients: [['id'], ['campaign_id', 'email']], connect_send_log: [['id']], connect_audit_log: [['id']],
};

// Columns of each table (sql/001-004): writes with any other column fail like PostgREST does (PGRST204).
const COLUMNS = {
  app_admins: 'email password_hash created_at',
  workspaces: 'uuid name daily_quota created_at updated_at',
  app_users: 'id workspace_uuid email name role generated password_hash password_enc created_at',
  app_jobs: 'id workspace_uuid type created_by category location target options run_dir status stats error created_at finished_at',
  app_search_leads: 'seq workspace_uuid job_id created_at data',
  app_usage: 'workspace_uuid day leads',
};

function parseList(s) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '\\') { cur += s[++i]; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}
const unq = (v) => (v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v);
const str = (v) => (v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));

function match(row, col, expr) {
  const i = expr.indexOf('.'); const op = expr.slice(0, i); const val = expr.slice(i + 1);
  const v = row[col];
  if (op === 'not') return !match(row, col, val);
  switch (op) {
    case 'eq': return str(v) === unq(val);
    case 'neq': return str(v) !== unq(val);
    case 'is': return val === 'null' ? v == null : String(v) === val;
    case 'in': return parseList(val.slice(1, -1)).includes(str(v));
    case 'lt': return Number.isNaN(Number(val)) ? String(v) < val : Number(v) < Number(val);
    case 'lte': return Number.isNaN(Number(val)) ? String(v) <= val : Number(v) <= Number(val);
    case 'gt': return Number.isNaN(Number(val)) ? String(v) > val : Number(v) > Number(val);
    case 'gte': return Number.isNaN(Number(val)) ? String(v) >= val : Number(v) >= Number(val);
    default: throw new Error(`fake postgrest: op ${op}`);
  }
}

// select=... is only applied when it has a JSON path (alias:data->key); otherwise whole rows come back.
function project(row, select) {
  if (!select || !select.includes('->')) return { ...row };
  const out = {};
  for (const part of select.split(',')) {
    const [alias, expr] = part.includes(':') ? part.split(':') : [null, part];
    const m = expr.match(/^([a-z_0-9]+)(?:->>?([a-zA-Z_0-9]+))?$/);
    if (!m) throw new Error(`fake postgrest: select ${part}`);
    const v = m[2] ? (row[m[1]] && typeof row[m[1]] === 'object' ? row[m[1]][m[2]] ?? null : null) : row[m[1]];
    out[alias || m[2] || m[1]] = v === undefined ? null : JSON.parse(JSON.stringify(v));
  }
  return out;
}

export function createFakePostgrest(host = 'db.example.test', { without = [] } = {}) {
  const tables = {};
  const t = (name) => (tables[name] ||= []);
  const reply = (status, body, headers = {}) => ({ ok: status < 400, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => (body === undefined ? '' : JSON.stringify(body)) });
  const dup = (name, row, except) => (UNIQUE[name] || []).some((keys) => t(name).some((r) => r !== except && keys.every((k) => str(r[k]) === str(row[k]))));

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    if (!u.hostname.endsWith(host)) throw new Error(`fake postgrest: unexpected host ${u.hostname}`);
    const path = u.pathname.replace(/^\/rest\/v1\//, '');
    const method = init.method || 'GET';
    const prefer = init.headers?.Prefer || '';
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (init.body === undefined && init.headers?.['Content-Type']) return reply(400, { code: 'FST_ERR_CTP_EMPTY_JSON_BODY' });

    if (path === 'rpc/lg_consume_quota') {
      const { p_ws, p_day, p_quota } = body;
      let r = t('app_usage').find((x) => x.workspace_uuid === p_ws && x.day === p_day);
      if (!r) { r = { workspace_uuid: p_ws, day: p_day, leads: 0 }; t('app_usage').push(r); }
      if (p_quota > 0 && r.leads >= p_quota) return reply(200, false);
      r.leads += 1;
      return reply(200, true);
    }

    if (path === 'rpc/lg_paid_usage_add') {
      const { p_provider, p_day, p_calls, p_cost, p_skipped } = body;
      let r = t('paid_api_usage').find((x) => x.provider === p_provider && x.day === p_day);
      if (!r) { r = { provider: p_provider, day: p_day, calls: 0, cost_usd: 0, skipped: 0 }; t('paid_api_usage').push(r); }
      r.calls += p_calls; r.cost_usd += p_cost; r.skipped += p_skipped;
      return reply(204, undefined);
    }
    const name = path;
    if (!(name in UNIQUE) || without.includes(name)) return reply(404, { code: 'PGRST205', message: `relation "${name}" does not exist` });
    const cols = COLUMNS[name]?.split(' ');
    const badCol = cols && body && (Array.isArray(body) ? body : [body]).flatMap(Object.keys).find((k) => !cols.includes(k));
    if (badCol) return reply(400, { code: 'PGRST204', message: `Could not find the '${badCol}' column of '${name}' in the schema cache` });
    const params = [...u.searchParams.entries()];
    const filters = params.filter(([k]) => !['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k));
    // or=(col.op.val,col.op.val): any of them
    const one = (r, [c, e]) => (c === 'or' ? parseList(e.slice(1, -1)).some((part) => { const i = part.indexOf('.'); return match(r, part.slice(0, i), part.slice(i + 1)); }) : match(r, c, e));
    let rows = t(name).filter((r) => filters.every((f) => one(r, f)));

    if (method === 'GET') {
      const order = u.searchParams.get('order');
      if (order) {
        const keys = order.split(',').map((x) => { const [c, d] = x.split('.'); return [c, d === 'desc' ? -1 : 1]; });
        rows = [...rows].sort((a, b) => { for (const [c, d] of keys) { if (str(a[c]) < str(b[c])) return -d; if (str(a[c]) > str(b[c])) return d; } return 0; });
      }
      const total = rows.length;
      const limit = Number(u.searchParams.get('limit')) || rows.length;
      const offset = Number(u.searchParams.get('offset')) || 0;
      const out = rows.slice(offset, offset + limit).map((r) => project(r, u.searchParams.get('select')));
      return reply(200, out, prefer.includes('count=exact') ? { 'content-range': `0-${Math.max(out.length - 1, 0)}/${total}` } : {});
    }
    if (method === 'POST') {
      const list = Array.isArray(body) ? body : [body];
      const merge = prefer.includes('merge-duplicates');
      for (const row of list) {
        const keys = (UNIQUE[name] || [])[0];
        const existing = t(name).find((r) => keys.every((k) => str(r[k]) === str(row[k])));
        if (existing && merge) { Object.assign(existing, row); continue; }
        if (dup(name, row)) return reply(409, { code: '23505', message: 'duplicate key value violates unique constraint' });
        t(name).push({ ...row });
      }
      return reply(201, prefer.includes('return=representation') ? list : undefined);
    }
    if (method === 'PATCH') {
      for (const r of rows) { const next = { ...r, ...body }; if (dup(name, next, r)) return reply(409, { code: '23505' }); Object.assign(r, body); }
      return reply(200, prefer.includes('return=representation') ? rows.map((r) => ({ ...r })) : undefined);
    }
    if (method === 'DELETE') {
      tables[name] = t(name).filter((r) => !rows.includes(r));
      return reply(204, undefined);
    }
    return reply(405, {});
  }
  return { fetchImpl, tables };
}

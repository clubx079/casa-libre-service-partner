// API client. Two separate sessions can exist side by side: the super admin and a workspace user.

const KEYS = { admin: 'leadgen.admin', user: 'leadgen.user' }

export const session = {
  get(kind) {
    try { return JSON.parse(localStorage.getItem(KEYS[kind]) || 'null') } catch { return null }
  },
  set(kind, value) {
    try { localStorage.setItem(KEYS[kind], JSON.stringify(value)) } catch { /* storage blocked */ }
  },
  clear(kind) {
    try { localStorage.removeItem(KEYS[kind]) } catch { /* storage blocked */ }
  },
}

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status }
}

async function request(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status})`, res.status)
  return data
}

export const login = (kind, email, password) => request('/auth/login', { method: 'POST', body: { kind, email, password } })

export function adminApi(token) {
  const r = (path, opts) => request(`/admin${path}`, { ...opts, token })
  return {
    system: () => r('/system'),
    workspaces: () => r('/workspaces'),
    workspace: (uuid) => r(`/workspaces/${uuid}`),
    createWorkspace: (body) => r('/workspaces', { method: 'POST', body }),
    updateWorkspace: (uuid, body) => r(`/workspaces/${uuid}`, { method: 'PATCH', body }),
    resetPassword: (uuid) => r(`/workspaces/${uuid}/reset-password`, { method: 'POST' }),
    deleteWorkspace: (uuid) => r(`/workspaces/${uuid}`, { method: 'DELETE' }),
    paidApis: () => r('/paid-apis'),
    savePaidApi: (provider, body) => r(`/paid-apis/${provider}`, { method: 'PUT', body }),
  }
}

/** Everything under /api/workspaces/:uuid. */
export function workspaceApi(uuid, token) {
  const base = `/workspaces/${uuid}`
  const r = (path, opts) => request(`${base}${path}`, { ...opts, token })
  return {
    info: () => r(''),
    // Paid APIs limits (Settings page). Same data as the admin portal; only owners can save.
    paidApis: () => r('/paid-apis'),
    savePaidApi: (provider, body) => r(`/paid-apis/${provider}`, { method: 'PUT', body }),
    // Email Campaigns Tool: inbox warm-up and health from Instantly (warm-up only)
    instantly: (refresh) => r(`/email/instantly${refresh ? '?refresh=1' : ''}`),
    mail: ({ account = '', folder = 'inbox', q = '', after = '' } = {}) => r(`/email/instantly/mail?${new URLSearchParams({ account, folder, q, after })}`),
    mailThread: (threadId) => r(`/email/instantly/mail/thread/${encodeURIComponent(threadId)}`),
    mailUnread: () => r('/email/instantly/mail/unread'),
    instantlyCampaigns: (refresh) => r(`/email/instantly/campaigns${refresh ? '?refresh=1' : ''}`),
    instantlyCampaignEmails: (id) => r(`/email/instantly/campaigns/${encodeURIComponent(id)}/emails`),
    instantlyVitals: (refresh) => r(`/email/instantly/vitals${refresh ? '?refresh=1' : ''}`, { method: 'POST' }),
    instantlyWarmup: (emails, on) => r('/email/instantly/warmup', { method: 'POST', body: { emails, on } }),
    instantlySettings: (emails, settings) => r('/email/instantly/settings', { method: 'POST', body: { emails, settings } }),
    instantlyAction: (email, action) => r(`/email/instantly/accounts/${encodeURIComponent(email)}/${action}`, { method: 'POST' }),
    // Connected apps (API keys for other apps), their audit log, sending logins + master switch (server/src/connect)
    connectKeys: () => r('/connect/keys'),
    createConnectKey: (body) => r('/connect/keys', { method: 'POST', body }),
    updateConnectKey: (id, body) => r(`/connect/keys/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    revokeConnectKey: (id) => r(`/connect/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    connectAudit: (key = '') => r(`/connect/audit?${new URLSearchParams({ key, limit: '100' })}`),
    connectSending: () => r('/connect/sending'),
    saveConnectCreds: (email, body) => r(`/connect/sending/creds/${encodeURIComponent(email)}`, { method: 'PUT', body }),
    setConnectMaster: (enabled) => r('/connect/sending/master', { method: 'PUT', body: { enabled } }),
    saveGmailAccount: (serviceAccount) => r('/connect/sending/gmail', { method: 'PUT', body: { serviceAccount } }),
    removeGmailAccount: () => r('/connect/sending/gmail', { method: 'DELETE' }),
    checkGmail: (inboxes) => r('/connect/sending/gmail/check', { method: 'POST', body: { inboxes } }),
    trackingAddresses: () => r('/connect/tracking'),
    checkTracking: () => r('/connect/tracking/check', { method: 'POST' }),
    emailResults: () => r('/connect/results'),
    emailSent: (query = {}) => r(`/connect/results/sent?${new URLSearchParams(query)}`),
    jobs: () => r('/jobs'),
    job: (id) => r(`/jobs/${id}`),
    leads: (id) => r(`/jobs/${id}/leads`),
    lead: (id, leadId) => r(`/jobs/${id}/leads/${encodeURIComponent(leadId)}`),
    // Re-research a finished search's saved leads in place (workspace admins); no daily quota used.
    reenrich: (id) => r(`/jobs/${id}/reenrich`, { method: 'POST' }),
    reenrichMany: (jobIds) => r('/jobs/reenrich', { method: 'POST', body: { jobIds } }),
    createJob: (body) => r('/jobs', { method: 'POST', body }),
    cancel: (id) => r(`/jobs/${id}/cancel`, { method: 'POST' }),
    remove: (id) => r(`/jobs/${id}`, { method: 'DELETE' }),
    exportUrl: (id) => `/api${base}/jobs/${id}/export.csv?token=${encodeURIComponent(token)}`,
    events: (id) => new EventSource(`/api${base}/jobs/${id}/events?token=${encodeURIComponent(token)}`),
    users: () => r('/users'),
    addUser: (body) => r('/users', { method: 'POST', body }),
    resetUserPassword: (id) => r(`/users/${id}/reset-password`, { method: 'POST' }),
    removeUser: (id) => r(`/users/${id}`, { method: 'DELETE' }),
    // Lender lead engine runs
    lenderJobs: () => r('/lender/jobs'),
    lenderJob: (id) => r(`/lender/jobs/${id}`),
    createLenderJob: (body) => r('/lender/jobs', { method: 'POST', body }),
    cancelLender: (id) => r(`/lender/jobs/${id}/cancel`, { method: 'POST' }),
    lenderGrokImport: (id, answer) => r(`/lender/jobs/${id}/grok-import`, { method: 'POST', body: { answer } }),
    lenderFileUrl: (id, file) => `/api${base}/lender/jobs/${id}/${file}?token=${encodeURIComponent(token)}`,
    lenderSync: (id) => r(`/lender/jobs/${id}/sync`, { method: 'POST' }),
    // Daily lead schedule (server/src/lender/schedule)
    lenderSchedule: () => r('/lender/schedule'),
    saveLenderSchedule: (body) => r('/lender/schedule', { method: 'PUT', body }),
    runLenderSchedule: () => r('/lender/schedule/run', { method: 'POST' }),
    stopLenderSchedule: () => r('/lender/schedule/stop', { method: 'POST' }),
    enrichCoverage: () => r('/lender/enrich/coverage'),
    // Grok discovery ("find new lenders" jobs for the Grok bot)
    grokDiscovery: () => r('/lender/grok-discovery'),
    startGrokDiscovery: (body) => r('/lender/grok-discovery', { method: 'POST', body }),
    grokDiscoveryRun: (id) => r(`/lender/grok-discovery/${id}`),
    grokDiscoveryImport: (id, answer) => r(`/lender/grok-discovery/${id}/import`, { method: 'POST', body: { answer } }),
    // Lender leads (Lead Finder DB, this workspace)
    lenderLeads: () => r('/lender/leads'),
    lenderLead: (id) => r(`/lender/leads/${encodeURIComponent(id)}`),
    saveLenderLead: (id, body) => r(`/lender/leads/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
    lenderBatches: () => r('/lender/batches?grades=ABC'),
    createLenderBatch: (body) => r('/lender/batches', { method: 'POST', body }),
    lenderBatchUrl: (id, file) => `/api${base}/lender/batches/${encodeURIComponent(id)}/${file}?token=${encodeURIComponent(token)}`,
    exportLenderLeads: async (ids) => {
      const res = await fetch(`/api${base}/lender/leads/export`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ ids }),
      })
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new ApiError(d.error || `Export failed (${res.status})`, res.status) }
      return { blob: await res.blob(), name: (res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'lender-leads.csv' }
    },
  }
}

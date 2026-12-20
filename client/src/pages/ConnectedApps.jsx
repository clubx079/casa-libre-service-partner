import { useCallback, useEffect, useState } from 'react'
import { Badge, Button, Card, ErrorBanner, Field, inputClass } from '../ui.jsx'
import { dateTime } from '../format.js'
import { Toggle } from './email/shared.jsx'

// Settings > Connected apps: API keys for other apps (Casa-Libre admin, AiroLend) with scopes and permissions,
// the audit log of their calls, and the sending system's logins + master switch (server/src/connect).

const list = (s) => String(s || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean)
const PROVIDERS = [['claude', 'Claude', 'US$'], ['dataforseo', 'DataForSEO', 'US$'], ['millionverifier', 'MillionVerifier', 'checks']]
const emptyForm = (ws) => ({ name: '', consumer: 'Casa-Libre admin', workspaces: ws ? [ws] : [], domains: '', inboxes: '', lists: '*', permissions: { inboxes: false, rules: false, campaigns: false, leads: false, send: false }, ceilings: {}, rateLimitPerMinute: 120 })

function KeyForm({ data, uuid, initial, onSaved, onCancel, api }) {
  const [f, setF] = useState(initial || emptyForm(uuid))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const set = (patch) => { setF((x) => ({ ...x, ...patch })); setError(null) }
  const ceil = (id, k, v) => set({ ceilings: { ...f.ceilings, [id]: { ...(f.ceilings[id] || {}), [k]: v } } })
  const save = async () => {
    setBusy(true); setError(null)
    try {
      const body = {
        name: f.name, consumer: f.consumer, rateLimitPerMinute: Number(f.rateLimitPerMinute),
        scopes: { workspaces: f.workspaces, domains: list(f.domains), inboxes: list(f.inboxes), lists: list(f.lists) },
        permissions: f.permissions, budgetCeilings: f.ceilings,
      }
      const out = initial?.id ? await api.updateConnectKey(initial.id, body) : await api.createConnectKey(body)
      onSaved(out)
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  return (
    <div className="space-y-4 rounded-[12px] border border-line p-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Name"><input className={inputClass} value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="Casa-Libre admin" /></Field>
        <Field label="App">
          <select className={inputClass} value={f.consumer} onChange={(e) => set({ consumer: e.target.value })}>
            {data.consumers.map((c) => <option key={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="Workspaces" hint="Which workspaces the app may see.">
          <div className="space-y-1">
            {data.grantable.map((w) => (
              <label key={w.uuid} className="flex items-center gap-2 text-[13px]">
                <input type="checkbox" checked={f.workspaces.includes(w.uuid)} onChange={(e) => set({ workspaces: e.target.checked ? [...f.workspaces, w.uuid] : f.workspaces.filter((x) => x !== w.uuid) })} />
                {w.name}
              </label>
            ))}
          </div>
        </Field>
        <Field label="Requests per minute"><input type="number" min="10" max="1200" className={`${inputClass} font-mono`} value={f.rateLimitPerMinute} onChange={(e) => set({ rateLimitPerMinute: e.target.value })} /></Field>
        <Field label="Inbox domains" hint="Comma separated, e.g. casalibreinmuebles.com, holacasalibre.com. * = all."><input className={inputClass} value={f.domains} onChange={(e) => set({ domains: e.target.value })} /></Field>
        <Field label="Single inboxes" hint="Extra inbox addresses outside those domains (optional)."><input className={inputClass} value={f.inboxes} onChange={(e) => set({ inboxes: e.target.value })} /></Field>
        <Field label="Lead lists" hint="Run names the app may read, or * for every list."><input className={inputClass} value={f.lists} onChange={(e) => set({ lists: e.target.value })} /></Field>
      </div>
      <div>
        <p className="mb-2 text-[12px] font-semibold text-ink">Permissions (reading is always allowed)</p>
        <div className="grid gap-3 md:grid-cols-2">
          {['inboxes', 'rules', 'campaigns', 'send'].map((p) => (
            <Toggle key={p} on={Boolean(f.permissions[p])} onChange={(v) => set({ permissions: { ...f.permissions, [p]: v } })} label={p === 'send' ? 'Send' : p[0].toUpperCase() + p.slice(1)} hint={data.permissions[p]} />
          ))}
        </div>
      </div>
      <div>
        <p className="text-[12px] font-semibold text-ink">Budget ceilings for this key (optional)</p>
        <p className="mb-2 text-[11px] text-muted">Through the API a budget can always be lowered. It can be raised only up to these numbers; empty = the app can never raise it.</p>
        <div className="grid gap-3 md:grid-cols-4">
          {PROVIDERS.map(([id, label, unit]) => (
            <div key={id} className="space-y-1">
              <p className="text-[11px] text-secondary">{label} ({unit})</p>
              <input type="number" min="0" className={`${inputClass} font-mono`} placeholder="daily" value={f.ceilings[id]?.dailyLimit ?? ''} onChange={(e) => ceil(id, 'dailyLimit', e.target.value)} />
              <input type="number" min="0" className={`${inputClass} font-mono`} placeholder="monthly" value={f.ceilings[id]?.monthlyLimit ?? ''} onChange={(e) => ceil(id, 'monthlyLimit', e.target.value)} />
            </div>
          ))}
          <div className="space-y-1">
            <p className="text-[11px] text-secondary">Daily schedule</p>
            <input type="number" min="0" className={`${inputClass} font-mono`} placeholder="US$ per day" value={f.ceilings.schedule?.maxSpendUsd ?? ''} onChange={(e) => ceil('schedule', 'maxSpendUsd', e.target.value)} />
            <input type="number" min="0" className={`${inputClass} font-mono`} placeholder="email checks per day" value={f.ceilings.schedule?.maxEmailChecks ?? ''} onChange={(e) => ceil('schedule', 'maxEmailChecks', e.target.value)} />
          </div>
        </div>
      </div>
      {error && <p role="alert" className="text-[12px] text-bad">{error}</p>}
      <div className="flex gap-2">
        <Button variant="primary" loading={busy} onClick={save}>{initial?.id ? 'Save key' : 'Create key'}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}

const formOf = (k) => ({
  id: k.id, name: k.name, consumer: k.consumer, workspaces: k.scopes.workspaces, domains: k.scopes.domains.join(', '), inboxes: k.scopes.inboxes.join(', '),
  lists: k.scopes.lists.join(', '), permissions: { ...k.permissions }, ceilings: k.budgetCeilings || {}, rateLimitPerMinute: k.rateLimitPerMinute,
})

function SendingCard({ api, canEdit }) {
  const [d, setD] = useState(null)
  const [error, setError] = useState(null)
  const [f, setF] = useState({ email: '', type: 'smtp', host: 'smtp.gmail.com', port: 465, user: '', password: '' })
  const [msg, setMsg] = useState(null)
  const load = useCallback(() => { api.connectSending().then((x) => { setD(x); setError(null) }).catch((e) => setError(e.message)) }, [api])
  useEffect(() => { load() }, [load])
  const saveCreds = async () => {
    setMsg(null)
    try { await api.saveConnectCreds(f.email, f); setF({ ...f, password: '' }); setMsg({ ok: true, text: 'Saved. The password is stored encrypted and never shown again.' }); load() } catch (e) { setMsg({ ok: false, text: e.message }) }
  }
  const [saText, setSaText] = useState('')
  const [checks, setChecks] = useState(null)
  const saveSa = async () => {
    setMsg(null)
    try { await api.saveGmailAccount(saText); setSaText(''); setMsg({ ok: true, text: 'Service account saved. Its private key is stored encrypted and never shown again.' }); load() } catch (e) { setMsg({ ok: false, text: e.message }) }
  }
  const removeSa = async () => {
    if (!window.confirm('Remove the Google service account? Inboxes set to Gmail must be switched first.')) return
    try { await api.removeGmailAccount(); load() } catch (e) { setMsg({ ok: false, text: e.message }) }
  }
  const checkGmail = async () => {
    setChecks(null)
    const list = Object.entries(d.creds || {}).filter(([, c]) => c.type === 'gmail').map(([e]) => e)
    const inboxes = list.length ? list : (f.email ? [f.email] : [])
    if (!inboxes.length) { setMsg({ ok: false, text: 'Type an inbox in the form below, or set one to Gmail first.' }); return }
    try { setChecks((await api.checkGmail(inboxes)).results) } catch (e) { setMsg({ ok: false, text: e.message }) }
  }
  const [track, setTrack] = useState(null)
  const [trackBusy, setTrackBusy] = useState(false)
  useEffect(() => { api.trackingAddresses().then((x) => setTrack(x.domains)).catch(() => {}) }, [api])
  const checkTracking = async () => {
    setTrackBusy(true)
    try { setTrack((await api.checkTracking()).domains) } catch (e) { setMsg({ ok: false, text: e.message }) } finally { setTrackBusy(false) }
  }
  const master = async (on) => {
    if (on && !window.confirm('Switch sending ON for this workspace? Active campaigns start sending from inboxes that pass every rule.')) return
    try { await api.setConnectMaster(on); load() } catch (e) { setError(e.message) }
  }
  if (!d) return error ? <ErrorBanner>{error}</ErrorBanner> : null
  const creds = Object.entries(d.creds || {})
  return (
    <Card title="Sending system" note="Our own sender (Google Workspace logins). Instantly is only used for warm-up and health.">
      <div className="space-y-4">
        {error && <ErrorBanner>{error}</ErrorBanner>}
        {d.dbSetup !== 'ready' && <ErrorBanner>{d.dbSetup}: campaigns and the send log need it.</ErrorBanner>}
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[13px] font-semibold">Master Sending switch:</span>
          {d.master.enabled ? <Badge tone="ok">On</Badge> : <Badge tone="neutral">Off</Badge>}
          {canEdit && <Button variant="small" onClick={() => master(!d.master.enabled)}>{d.master.enabled ? 'Switch off' : 'Switch on'}</Button>}
          {d.tick?.localSafe && <span className="text-[11px] text-muted">This copy runs with LOCAL_SAFE=1: it never sends.</span>}
          {d.master.updatedAt && <span className="text-[11px] text-muted">Changed {dateTime(d.master.updatedAt)} by {d.master.updatedBy}</span>}
        </div>
        <p className="text-[11px] text-muted">Test sends go only to: {d.testRecipients.join(', ')}</p>
        <div className="rounded-[12px] border border-line p-3">
          <p className="mb-1 text-[12px] font-semibold">Send through Gmail (like Instantly)</p>
          <p className="mb-2 text-[11px] text-muted">The email is made inside each inbox's own Gmail and lands in its Sent folder, with no server address in it. Needs a Google Cloud service account with the Gmail API on, and in each Google Workspace's Admin console: Security, API controls, Domain-wide delegation, add its client ID with the scope https://www.googleapis.com/auth/gmail.send.</p>
          {d.gmail ? (
            <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
              <Badge tone="ok">Service account set</Badge>
              <span className="font-mono">{d.gmail.clientEmail}</span>
              <span className="text-muted">client ID <span className="font-mono">{d.gmail.clientId}</span></span>
              {d.gmail.updatedAt && <span className="text-[11px] text-muted">Saved {dateTime(d.gmail.updatedAt)}{d.gmail.updatedBy ? ` by ${d.gmail.updatedBy}` : ''}</span>}
              {canEdit && <Button variant="small" onClick={checkGmail}>Check inboxes</Button>}
              {canEdit && <Button variant="ghost" onClick={removeSa}>Remove</Button>}
            </div>
          ) : <p className="text-[12px] text-muted">No service account yet.</p>}
          {checks && (
            <ul className="mt-2 space-y-1 text-[12px]">
              {checks.map((c) => <li key={c.inbox}><span className="font-mono">{c.inbox}</span>: {c.ok ? <span className="text-ok">Google allows sending as this inbox.</span> : <span className="text-bad">{c.error}</span>}</li>)}
            </ul>
          )}
          {canEdit && (
            <div className="mt-2 space-y-2">
              <textarea className={`${inputClass} h-20 font-mono text-[11px]`} value={saText} onChange={(e) => setSaText(e.target.value)} placeholder={d.gmail ? 'Paste a new JSON key to replace it' : 'Paste the whole JSON key file of the service account'} />
              <Button variant="small" onClick={saveSa} disabled={!saText.trim()}>Save service account</Button>
            </div>
          )}
        </div>
        <div className="rounded-[12px] border border-line p-3">
          <p className="mb-1 text-[12px] font-semibold">Open and click tracking addresses</p>
          <p className="mb-2 text-[11px] text-muted">Every email is tracked (opens and clicks) through its own domain's address, track.&lt;domain&gt;, like Instantly's custom tracking domains, so the links in the mail match the sender. For each domain: add the DNS record below (DNS only, grey cloud), then add the address to the Lead Gen app's domains in AiroStack. An inbox that tracks does not send until its address passes the check.</p>
          {track?.length ? (
            <ul className="space-y-1.5 text-[12.5px]">
              {track.map((t) => (
                <li key={t.domain} className="flex flex-wrap items-center gap-2">
                  <span className="font-mono">{t.host}</span>
                  {t.ok ? <Badge tone="ok">Working</Badge> : <Badge tone="warn">Not working yet</Badge>}
                  <span className="text-[11px] text-muted">DNS: {t.dns.type} <span className="font-mono">{t.dns.name}</span> → <span className="font-mono">{t.dns.value || 'the Lead Gen host'}</span></span>
                  {!t.ok && t.error && <span className="w-full text-[11px] text-bad">{t.error}</span>}
                  {t.checkedAt && <span className="text-[11px] text-muted">checked {dateTime(t.checkedAt)}</span>}
                </li>
              ))}
            </ul>
          ) : <p className="text-[12px] text-muted">No sending domains yet.</p>}
          {canEdit && <div className="mt-2"><Button variant="small" onClick={checkTracking} disabled={trackBusy}>{trackBusy ? 'Checking…' : 'Check addresses now'}</Button></div>}
        </div>
        <div>
          <p className="mb-1 text-[12px] font-semibold">Inbox logins</p>
          {creds.length ? (
            <ul className="space-y-1 text-[12.5px]">
              {creds.map(([email, c]) => <li key={email} className="flex flex-wrap items-center gap-2"><span className="font-mono">{email}</span><Badge tone="ok">Connected</Badge><span className="text-muted">{c.type === 'gmail' ? `Gmail (as the inbox, via ${c.serviceAccount || 'no service account'})` : c.type === 'relay' ? `Google relay ${c.host}:${c.port}` : `${c.type} ${c.host}:${c.port}`}</span></li>)}
            </ul>
          ) : <p className="text-[12px] text-muted">No inbox has a sending login yet: every inbox shows "Not connected". The logins come from the Google Workspace admin.</p>}
        </div>
        {canEdit && (
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Inbox"><input className={inputClass} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value, user: f.user || e.target.value })} placeholder="gabriela@holacasalibre.com" /></Field>
            <Field label="Type">
              <select className={inputClass} value={f.type} onChange={(e) => setF({ ...f, type: e.target.value, host: e.target.value === 'relay' ? 'smtp-relay.gmail.com' : 'smtp.gmail.com', port: e.target.value === 'relay' ? 587 : 465 })}>
                <option value="gmail" disabled={!d.gmail}>Send through Gmail (like Instantly){d.gmail ? '' : ': add the service account first'}</option>
                <option value="smtp">Google Workspace login (app password)</option>
                <option value="relay">Google Workspace SMTP relay (by server IP)</option>
              </select>
            </Field>
            {f.type !== 'gmail' && <Field label="Host and port"><div className="flex gap-2"><input className={inputClass} value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} /><input className={`${inputClass} w-24 font-mono`} value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} /></div></Field>}
            {f.type === 'smtp' && <Field label="User"><input className={inputClass} value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></Field>}
            {f.type === 'smtp' && <Field label="App password"><input type="password" className={inputClass} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" /></Field>}
            <div className="flex items-end"><Button variant="primary" onClick={saveCreds} disabled={!f.email}>Save login</Button></div>
            {msg && <p className={`text-[12px] md:col-span-3 ${msg.ok ? 'text-ok' : 'text-bad'}`}>{msg.text}</p>}
          </div>
        )}
      </div>
    </Card>
  )
}

export default function ConnectedApps({ api, uuid, canEdit }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [editing, setEditing] = useState(null) // 'new' | key
  const [token, setToken] = useState(null)
  const [audit, setAudit] = useState(null)
  const [auditKey, setAuditKey] = useState('')
  const load = useCallback(() => { api.connectKeys().then((d) => { setData(d); setError(null) }).catch((e) => setError(e.message)) }, [api])
  const loadAudit = useCallback(() => { api.connectAudit(auditKey).then(setAudit).catch(() => {}) }, [api, auditKey])
  useEffect(() => { load() }, [load])
  useEffect(() => { loadAudit(); const t = setInterval(loadAudit, 15000); return () => clearInterval(t) }, [loadAudit])

  const revoke = async (k) => {
    if (!window.confirm(`Revoke "${k.name}"? The app loses access at once.`)) return
    try { await api.revokeConnectKey(k.id); load() } catch (e) { setError(e.message) }
  }

  return (
    <div className="mt-6 space-y-5">
      <Card title="Connected apps" note="API keys for other apps (Casa-Libre admin, AiroLend). The key is shown once; only a hash is stored."
        action={canEdit && !editing && <Button variant="small" onClick={() => { setEditing('new'); setToken(null) }}>New key</Button>}>
        <div className="space-y-4">
          {error && <ErrorBanner>{error}</ErrorBanner>}
          {data?.localSafe && <p className="text-[11px] text-muted">This Lead Gen copy runs with LOCAL_SAFE=1: runs, paid APIs, Instantly changes and sending are blocked for apps too.</p>}
          {data && data.dbSetup !== 'ready' && <p className="text-[11px] text-muted">{data.dbSetup}: until then campaigns answer "needs database setup" and the audit log keeps the newest 500 calls.</p>}
          {token && (
            <div className="rounded-[12px] border border-ok bg-ok-bg p-4">
              <p className="text-[13px] font-semibold text-ok">Copy this key now. It is not shown again.</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <code className="break-all rounded bg-card px-2 py-1 font-mono text-[12px]">{token}</code>
                <Button variant="small" onClick={() => navigator.clipboard?.writeText(token)}>Copy</Button>
                <Button variant="ghost" onClick={() => setToken(null)}>Done</Button>
              </div>
              <p className="mt-2 text-[11px] text-secondary">In the other app, paste this server's address and the key (Casa-Libre admin: Email marketing, Connection).</p>
            </div>
          )}
          {editing && data && (
            <KeyForm data={data} uuid={uuid} api={api} initial={editing === 'new' ? null : formOf(editing)} onCancel={() => setEditing(null)}
              onSaved={(out) => { setEditing(null); if (out.token) setToken(out.token); load() }} />
          )}
          {!data && !error && <p className="text-[12px] text-muted">Loading…</p>}
          {data && !data.keys.length && !editing && <p className="text-[12px] text-muted">No keys yet.</p>}
          {data?.keys.map((k) => (
            <div key={k.id} className="rounded-[12px] border border-line p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[14px] font-semibold">{k.name}</span>
                <Badge tone="info">{k.consumer}</Badge>
                {k.active ? <Badge tone="ok">Active</Badge> : <Badge tone="bad">Revoked</Badge>}
                <code className="font-mono text-[11px] text-muted">{k.prefix}_...</code>
                <span className="ml-auto flex gap-2">
                  {canEdit && k.active && <Button variant="small" onClick={() => { setEditing(k); setToken(null) }}>Edit</Button>}
                  {canEdit && k.active && <Button variant="danger" onClick={() => revoke(k)}>Revoke</Button>}
                </span>
              </div>
              <div className="mt-2 grid gap-1 text-[12px] text-secondary md:grid-cols-2">
                <span>Domains: {k.scopes.domains.join(', ') || 'none'}{k.scopes.inboxes.length ? ` · inboxes: ${k.scopes.inboxes.join(', ')}` : ''}</span>
                <span>Lists: {k.scopes.lists.join(', ')}</span>
                <span>Permissions: {Object.entries(k.permissions).filter(([, v]) => v).map(([p]) => p).join(', ')}</span>
                <span>Last used: {k.lastUsedAt ? dateTime(k.lastUsedAt) : 'never'} · created {dateTime(k.createdAt)} by {k.createdBy}</span>
              </div>
            </div>
          ))}
        </div>
      </Card>

      <Card title="Audit log" note="Every call an app made with a key (newest first)"
        action={data?.keys?.length ? (
          <select className="rounded-input border border-line bg-card px-2 py-1 text-[12px]" value={auditKey} onChange={(e) => setAuditKey(e.target.value)}>
            <option value="">All keys</option>
            {data.keys.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
          </select>
        ) : null} padded={false}>
        {!audit?.entries?.length ? <p className="p-5 text-[12px] text-muted">No calls yet.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12px]">
              <thead className="text-[10px] uppercase tracking-wide text-muted"><tr><th className="px-5 py-2">Time</th><th className="px-3 py-2">Key</th><th className="px-3 py-2">Call</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">ms</th></tr></thead>
              <tbody>
                {audit.entries.map((e) => (
                  <tr key={e.id} className="border-t border-line">
                    <td className="whitespace-nowrap px-5 py-1.5">{dateTime(e.at)}</td>
                    <td className="px-3 py-1.5">{e.keyName || 'unknown key'}</td>
                    <td className="px-3 py-1.5 font-mono">{e.method} {e.path}</td>
                    <td className="px-3 py-1.5"><Badge tone={e.status < 400 ? 'ok' : e.status === 401 || e.status === 403 ? 'warn' : 'bad'}>{e.status}</Badge></td>
                    <td className="px-3 py-1.5 font-mono">{e.ms ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <SendingCard api={api} canEdit={canEdit} />
    </div>
  )
}

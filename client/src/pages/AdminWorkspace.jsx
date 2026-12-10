import { useCallback, useEffect, useState } from 'react'
import { Button, Card, ErrorBanner, Field, Page, StatTile, inputClass } from '../ui.jsx'
import { Badge } from '../ui.jsx'
import { dateTime, num, quotaText } from '../format.js'
import { navigate } from '../router.js'
import Credentials from './Credentials.jsx'

export default function AdminWorkspace({ api, uuid, onAuthError }) {
  const [ws, setWs] = useState(null)
  const [error, setError] = useState(null)
  const [name, setName] = useState('')
  const [quota, setQuota] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [resetting, setResetting] = useState(false)

  const load = useCallback(() => api.workspace(uuid).then((w) => { setWs(w); setName(w.name); setQuota(String(w.dailyQuota)); setError(null) })
    .catch((e) => { onAuthError(e); setError(e.status === 404 ? 'This workspace no longer exists.' : e.message) }), [api, uuid, onAuthError])
  useEffect(() => { load() }, [load])

  if (error && !ws) return <ErrorBanner>{error}</ErrorBanner>
  if (!ws) return <p className="text-[12px] text-muted">Loading…</p>

  const dirty = name.trim() !== ws.name || Number(quota) !== ws.dailyQuota
  const save = async (e) => {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try { await api.updateWorkspace(uuid, { name: name.trim(), dailyQuota: Number(quota) }); await load(); setSaved(true); setTimeout(() => setSaved(false), 1500) } catch (err) { setError(err.message) }
    setSaving(false)
  }
  const reset = async () => {
    if (!confirm(`Create a new password for "${ws.name}"? The current password stops working right away.`)) return
    setResetting(true)
    try { await api.resetPassword(uuid); await load() } catch (err) { setError(err.message) }
    setResetting(false)
  }
  const remove = async () => {
    if (!confirm(`Delete the workspace "${ws.name}" for good? Its ${num(ws.users)} users, ${num(ws.jobs)} searches and ${num(ws.leads)} leads are deleted too. This can't be undone.`)) return
    try { await api.deleteWorkspace(uuid); navigate('/admin/workspaces') } catch (err) { setError(err.message) }
  }

  return (
    <Page title={ws.name} subtitle={<>Workspace <span className="font-mono">{ws.uuid}</span> · created {dateTime(ws.createdAt)}</>}
      back={{ href: '/admin/workspaces', label: 'All workspaces' }}
      actions={<Button variant="primary" href={`/workspaces/${ws.uuid}/new`}>Open workspace ↗</Button>}>
      {error && <ErrorBanner>{error}</ErrorBanner>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile label="Leads today" value={`${num(ws.usedToday)} / ${quotaText(ws.dailyQuota)}`} sub="resets at midnight, Berlin time" />
        <StatTile label="Users" value={num(ws.users)} />
        <StatTile label="Searches" value={num(ws.jobs)} />
        <StatTile label="Leads total" value={num(ws.leads)} />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Workspace login" note="created automatically · give this to the workspace admin"
          action={<Button variant="small" onClick={reset} loading={resetting}>{resetting ? 'Resetting…' : 'Reset password'}</Button>}>
          {ws.credentials
            ? <Credentials email={ws.credentials.email} password={ws.credentials.password} />
            : <p className="text-[12px] text-muted">No generated login found for this workspace.</p>}
          <p className="mt-3 text-[11px] text-muted">Sign in at <span className="font-mono">{window.location.origin}/login</span></p>
        </Card>

        <Card title="Settings">
          <form onSubmit={save} className="space-y-4">
            <Field label="Workspace name">
              <input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
            </Field>
            <Field label="Daily lead quota" hint="Searches stop when this many leads are saved in a day.">
              <input type="number" required={quota !== '0'} min="1" max="100000" value={quota === '0' ? '' : quota} disabled={quota === '0'} onChange={(e) => setQuota(e.target.value)} className={inputClass} placeholder="No limit" />
            </Field>
            <label className="flex items-center gap-2 text-[12px] text-body">
              <input type="checkbox" checked={quota === '0'} onChange={(e) => setQuota(e.target.checked ? '0' : '500')} /> No limit
            </label>
            <div className="flex items-center gap-3">
              <Button variant="primary" type="submit" loading={saving} disabled={!dirty}>{saving ? 'Saving…' : 'Save changes'}</Button>
              {saved && <span className="text-[12px] text-ok">Saved</span>}
            </div>
          </form>
        </Card>
      </div>

      <Card title="Users" note="the workspace admin adds more users from the workspace's Users page" padded={false}>
        <ul>
          {ws.members.map((u, i) => (
            <li key={u.id} className={`flex flex-wrap items-center justify-between gap-2 px-5 py-3 ${i ? 'border-t border-line' : ''}`}>
              <div className="min-w-0">
                <div className="text-[13px] font-medium">{u.name || u.email}</div>
                <div className="font-mono text-[11px] text-muted">{u.email}</div>
              </div>
              <div className="flex items-center gap-2">
                {u.generated && <Badge tone="info">Generated login</Badge>}
                <Badge tone={u.role === 'owner' ? 'ink' : 'neutral'}>{u.role === 'owner' ? 'Workspace admin' : 'Member'}</Badge>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <section className="rounded-[14px] border border-line bg-card p-5">
        <h2 className="text-sm font-bold">Delete workspace</h2>
        <p className="mt-0.5 text-[12px] text-secondary">Removes the workspace with all its users, searches and leads.</p>
        <Button variant="danger" className="mt-3" onClick={remove}>Delete workspace</Button>
      </section>
    </Page>
  )
}

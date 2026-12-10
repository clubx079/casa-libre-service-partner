import { useCallback, useEffect, useState } from 'react'
import { Building2, Plus } from 'lucide-react'
import { Button, Empty, ErrorBanner, Field, Modal, Page, inputClass } from '../ui.jsx'
import { dateTime, num, quotaText } from '../format.js'
import Credentials from './Credentials.jsx'

export default function AdminWorkspaces({ api, onAuthError }) {
  const [list, setList] = useState(null)
  const [error, setError] = useState(null)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState(null)

  const load = useCallback(() => api.workspaces().then((l) => { setList(l); setError(null) }).catch((e) => { onAuthError(e); setError(e.message) }), [api, onAuthError])
  useEffect(() => { load() }, [load])

  const totals = (list || []).reduce((t, w) => ({ leads: t.leads + w.leads, today: t.today + w.usedToday }), { leads: 0, today: 0 })

  return (
    <Page title="Workspaces"
      subtitle={list ? `${num(list.length)} workspaces · ${num(totals.today)} leads today · ${num(totals.leads)} leads in total` : 'Loading…'}
      actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={15} aria-hidden /> New workspace</Button>}>
      {error && <ErrorBanner>{error}</ErrorBanner>}

      <div className="overflow-hidden rounded-[14px] border border-line bg-card">
        {list && list.length === 0 ? (
          <Empty icon={Building2} title="No workspaces yet" hint="Each workspace gets its own login, users, searches and daily lead quota."
            action={<Button variant="primary" onClick={() => setCreating(true)}>New workspace</Button>} />
        ) : (
          <div className="cl-scroll overflow-x-auto">
            <table className="w-full min-w-[1000px] text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">Workspace</th>
                  <th className="px-4 py-2.5">Login</th>
                  <th className="px-4 py-2.5 text-right">Leads today</th>
                  <th className="px-4 py-2.5 text-right">Users</th>
                  <th className="px-4 py-2.5 text-right">Searches</th>
                  <th className="px-4 py-2.5 text-right">Leads total</th>
                  <th className="px-4 py-2.5">Created</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {(list || []).map((w) => (
                  <tr key={w.uuid} className="border-b border-line align-top transition-colors last:border-0 hover:bg-bone">
                    <td className="px-4 py-3">
                      <a href={`/admin/workspaces/${w.uuid}`} className="text-[13px] font-medium text-ink hover:underline">{w.name}</a>
                      <div className="font-mono text-[11px] text-muted">{w.uuid}</div>
                    </td>
                    <td className="max-w-[300px] px-4 py-3">
                      {w.credentials ? <Credentials compact email={w.credentials.email} password={w.credentials.password} /> : <span className="text-muted">—</span>}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs">
                      <span className={w.dailyQuota && w.usedToday >= w.dailyQuota ? 'text-bad' : ''}>{num(w.usedToday)}</span> / {quotaText(w.dailyQuota)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs">{num(w.users)}</td>
                    <td className="px-4 py-3 text-right font-mono text-xs">{num(w.jobs)}</td>
                    <td className="px-4 py-3 text-right font-mono text-xs">{num(w.leads)}</td>
                    <td className="px-4 py-3 font-mono text-xs text-body">{dateTime(w.createdAt)}</td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1.5">
                        <Button variant="small" href={`/admin/workspaces/${w.uuid}`}>Manage</Button>
                        <Button variant="small" href={`/workspaces/${w.uuid}/new`}>Open ↗</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!list && <p className="px-5 py-4 text-[12px] text-muted">Loading…</p>}
          </div>
        )}
      </div>

      {creating && (
        <CreateWorkspace api={api} onClose={() => setCreating(false)}
          onCreated={(w) => { setCreating(false); setCreated(w); load() }} />
      )}
      {created && (
        <Modal title="Workspace created" subtitle={`${created.name} · ${created.dailyQuota ? `${num(created.dailyQuota)} leads per day` : 'no daily lead limit'}`} onClose={() => setCreated(null)}>
          <p className="mb-3 text-[13px] text-body">Share this login with the workspace. You can see it again any time on the workspace page.</p>
          <div className="rounded-[14px] border border-line bg-bone p-4">
            <Credentials email={created.credentials.email} password={created.credentials.password} />
          </div>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button href={`/admin/workspaces/${created.uuid}`} onClick={() => setCreated(null)}>Manage</Button>
            <Button variant="primary" href={`/workspaces/${created.uuid}/new`} onClick={() => setCreated(null)}>Open workspace</Button>
          </div>
        </Modal>
      )}
    </Page>
  )
}

function CreateWorkspace({ api, onClose, onCreated }) {
  const [name, setName] = useState('')
  const [quota, setQuota] = useState(500)
  const [unlimited, setUnlimited] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try { onCreated(await api.createWorkspace({ name: name.trim(), dailyQuota: unlimited ? 0 : Number(quota) })) } catch (err) { setError(err.message); setBusy(false) }
  }
  return (
    <Modal title="New workspace" subtitle="A login for it is created automatically." onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Workspace name">
          <input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} className={inputClass} placeholder="Acme Sales" autoFocus />
        </Field>
        <Field label="Daily lead quota" hint="The most leads this workspace can save per day. Resets at midnight, Berlin time.">
          <input type="number" required={!unlimited} disabled={unlimited} min="1" max="100000" value={unlimited ? '' : quota} onChange={(e) => setQuota(e.target.value)} className={inputClass} placeholder="No limit" />
        </Field>
        <label className="flex items-center gap-2 text-[12px] text-body">
          <input type="checkbox" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} /> No limit
        </label>
        {error && <p role="alert" className="text-[12.5px] text-[#B0361F]">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy}>{busy ? 'Creating…' : 'Create workspace'}</Button>
        </div>
      </form>
    </Modal>
  )
}

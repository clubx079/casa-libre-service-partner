import { useCallback, useEffect, useState } from 'react'
import { Plus, Users as UsersIcon } from 'lucide-react'
import { Badge, Button, Empty, ErrorBanner, Field, Modal, Page, inputClass } from '../ui.jsx'
import { dateTime, num } from '../format.js'
import Credentials from './Credentials.jsx'

export default function Users({ api, info }) {
  const [users, setUsers] = useState(null)
  const [error, setError] = useState(null)
  const [adding, setAdding] = useState(false)
  const [shown, setShown] = useState(null) // { title, email, password }
  const me = info.me
  const canManage = me.kind === 'admin' || me.role === 'owner'

  const load = useCallback(() => api.users().then((u) => { setUsers(u); setError(null) }).catch((e) => setError(e.message)), [api])
  useEffect(() => { load() }, [load])

  const reset = async (u) => {
    if (!confirm(`Create a new password for ${u.email}? Their current password stops working right away.`)) return
    try { const r = await api.resetUserPassword(u.id); setShown({ title: 'New password', ...r }) } catch (e) { setError(e.message) }
  }
  const remove = async (u) => {
    if (!confirm(`Remove ${u.email} from this workspace? They lose access right away. This can't be undone.`)) return
    try { await api.removeUser(u.id); load() } catch (e) { setError(e.message) }
  }

  return (
    <Page title="Users" subtitle={canManage ? 'Everyone who can sign in to this workspace. Add teammates here.' : 'Everyone who can sign in to this workspace.'}
      actions={canManage && <Button variant="primary" onClick={() => setAdding(true)}><Plus size={15} aria-hidden /> Add user</Button>}>
      {error && <ErrorBanner>{error}</ErrorBanner>}

      <div className="overflow-hidden rounded-[14px] border border-line bg-card">
        {users == null ? <p className="px-5 py-4 text-[12px] text-muted">Loading…</p> : users.length === 0 ? (
          <Empty icon={UsersIcon} title="No users yet" />
        ) : (
          <div className="cl-scroll overflow-x-auto">
            <table className="w-full min-w-[720px] text-left">
              <thead className="border-b border-line bg-bone">
                <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                  <th className="px-4 py-2.5">User</th>
                  <th className="px-4 py-2.5">Role</th>
                  <th className="px-4 py-2.5">Added</th>
                  {canManage && <th className="px-4 py-2.5 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id} className="border-b border-line transition-colors last:border-0 hover:bg-bone">
                    <td className="px-4 py-3">
                      <div className="text-[13px] font-medium text-ink">{u.name || u.email}{me.id === u.id && <span className="ml-1.5 text-[11px] font-normal text-muted">(you)</span>}</div>
                      <div className="font-mono text-[11px] text-muted">{u.email}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1.5">
                        <Badge tone={u.role === 'owner' ? 'ink' : 'neutral'}>{u.role === 'owner' ? 'Workspace admin' : 'Member'}</Badge>
                        {u.generated && <Badge tone="info" title="Created by the admin portal">Main login</Badge>}
                      </div>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-body">{dateTime(u.createdAt)}</td>
                    {canManage && (
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-1.5">
                          {!u.generated && <Button variant="small" onClick={() => reset(u)}>Reset password</Button>}
                          {!u.generated && me.id !== u.id && (
                            <Button variant="small" className="!border-bad !text-bad hover:!bg-bad-bg" onClick={() => remove(u)}>Remove</Button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <p className="text-[10px] text-muted">
        {num(users?.length || 0)} users · workspace admins can add and remove users · members can run searches and export leads
      </p>

      {adding && <AddUser api={api} onClose={() => setAdding(false)} onAdded={(r) => { setAdding(false); setShown({ title: 'User added', email: r.user.email, password: r.password }); load() }} />}
      {shown && (
        <Modal title={shown.title} subtitle="Copy this now. The password isn't shown again." onClose={() => setShown(null)}>
          <div className="rounded-[14px] border border-line bg-bone p-4">
            <Credentials email={shown.email} password={shown.password} />
          </div>
          <p className="mt-3 text-[11px] text-muted">They sign in at <span className="font-mono">{window.location.origin}/login</span></p>
          <div className="mt-5 flex justify-end"><Button variant="primary" onClick={() => setShown(null)}>Done</Button></div>
        </Modal>
      )}
    </Page>
  )
}

function AddUser({ api, onClose, onAdded }) {
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [role, setRole] = useState('member')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try { onAdded(await api.addUser({ email, name, role, password: password || undefined })) } catch (err) { setError(err.message); setBusy(false) }
  }
  return (
    <Modal title="Add user" subtitle="They can sign in to this workspace right away." onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Email">
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputClass} placeholder="sam@company.com" autoFocus />
        </Field>
        <Field label="Name (optional)">
          <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} placeholder="Sam Lee" />
        </Field>
        <div>
          <span className="mb-1.5 block text-[12px] font-medium text-ink/70">Role</span>
          <div className="flex flex-wrap gap-1.5">
            {[['member', 'Member', 'Runs searches and exports leads'], ['owner', 'Workspace admin', 'Also adds and removes users']].map(([v, label, hint]) => (
              <button key={v} type="button" onClick={() => setRole(v)} aria-pressed={role === v} title={hint}
                className={`rounded-pill border px-3.5 py-1.5 text-[13px] font-medium transition-colors ${role === v ? 'border-ink bg-ink text-white' : 'border-line bg-card text-body hover:bg-ink/5'}`}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <Field label="Password (optional)" hint="Leave empty to generate a strong one.">
          <input type="text" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} className={`${inputClass} font-mono`} placeholder="Generated if empty" autoComplete="new-password" />
        </Field>
        {error && <p role="alert" className="text-[12.5px] text-[#B0361F]">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" loading={busy}>{busy ? 'Adding…' : 'Add user'}</Button>
        </div>
      </form>
    </Modal>
  )
}

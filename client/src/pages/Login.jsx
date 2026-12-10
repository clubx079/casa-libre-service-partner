import { useState } from 'react'
import { login, session } from '../api.js'
import { navigate } from '../router.js'
import { Button, Field, inputClass } from '../ui.jsx'

const COPY = {
  user: { title: 'Sign in to your workspace', hint: 'Use the login your admin gave you.', placeholder: 'you@company.com', other: ['/admin/login', 'Admin portal'] },
  admin: { title: 'Admin portal', hint: 'Manage workspaces, logins and daily lead quotas.', placeholder: 'admin@company.com', other: ['/login', 'Workspace sign-in'] },
}

export default function Login({ kind }) {
  const c = COPY[kind]
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const r = await login(kind, email, password)
      session.set(kind, r)
      navigate(kind === 'admin' ? '/admin/workspaces' : `/workspaces/${r.workspaceUuid}/new`)
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-5 py-10">
      <div className="mb-6 text-[28px] font-bold tracking-head">
        LeadGen <span className="font-serif font-normal italic">{kind === 'admin' ? 'Admin' : 'Leads'}</span>
      </div>
      <form onSubmit={submit} className="w-full max-w-[400px] rounded-card border border-ink/12 bg-card p-6 shadow-hard-soft">
        <h1 className="text-[19px] font-bold tracking-head">{c.title}</h1>
        <p className="mt-0.5 text-[13px] text-secondary">{c.hint}</p>
        <div className="mt-5 space-y-4">
          <Field label="Email">
            <input type="email" required autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)}
              className={inputClass} placeholder={c.placeholder} autoFocus />
          </Field>
          <Field label="Password">
            <input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)}
              className={inputClass} placeholder="••••••••" />
          </Field>
        </div>
        {error && <p role="alert" className="mt-3 text-[12.5px] text-[#B0361F]">{error}</p>}
        <Button variant="primary" type="submit" loading={busy} className="mt-5 w-full">{busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
      <a href={c.other[0]} className="mt-5 text-[12px] text-ink/55 underline underline-offset-2 hover:text-ink">{c.other[1]}</a>
    </div>
  )
}

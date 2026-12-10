import { useState } from 'react'
import { Check, Copy, Eye, EyeOff } from 'lucide-react'

/** Email + password pair with show/hide and copy buttons. */
export default function Credentials({ email, password, compact }) {
  const [shown, setShown] = useState(!compact)
  return (
    <div className={compact ? 'space-y-1' : 'space-y-2'}>
      <Line label="Email" value={email} />
      <Line label="Password" value={password} display={shown ? password : '•'.repeat(Math.min(password?.length || 8, 14))}
        extra={(
          <IconButton label={shown ? 'Hide password' : 'Show password'} onClick={() => setShown((v) => !v)}>
            {shown ? <EyeOff size={13} /> : <Eye size={13} />}
          </IconButton>
        )} />
    </div>
  )
}

function Line({ label, value, display, extra }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-16 shrink-0 text-[11px] text-muted">{label}</span>
      <span className="min-w-0 truncate font-mono text-xs text-ink" title={display === undefined ? value : undefined}>{display ?? value}</span>
      {extra}
      <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
    </div>
  )
}

function IconButton({ label, onClick, children }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-pill text-ink/55 hover:bg-ink/5 hover:text-ink">
      {children}
    </button>
  )
}

export function CopyButton({ value, label = 'Copy' }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1200) } catch { /* clipboard blocked */ }
  }
  return (
    <IconButton label={done ? 'Copied' : label} onClick={copy}>
      {done ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
    </IconButton>
  )
}

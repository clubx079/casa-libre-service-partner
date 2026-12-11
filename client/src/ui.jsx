import { Loader2, X } from 'lucide-react'
import { useEffect } from 'react'

// Shared primitives following brand.md §6.

export function Page({ title, subtitle, actions, back, children }) {
  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          {back && <a href={back.href} className="mb-2 inline-block text-[12px] text-ink/55 underline underline-offset-2 hover:text-ink">← {back.label}</a>}
          <h1 className="text-2xl font-bold tracking-head text-ink">{title}</h1>
          {subtitle && <p className="mt-0.5 text-[13px] text-secondary">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  )
}

export function Card({ title, note, action, children, className = '', padded = true }) {
  return (
    <section className={`rounded-[14px] border border-line bg-card ${className}`}>
      {(title || action) && (
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-ink">{title}</h2>
            {note && <p className="text-[10px] text-muted">{note}</p>}
          </div>
          {action}
        </div>
      )}
      <div className={padded ? 'p-5' : ''}>{children}</div>
    </section>
  )
}

export function Button({ variant = 'secondary', loading, children, className = '', ...props }) {
  const styles = {
    primary: 'px-4 py-2.5 text-[14px] font-semibold bg-ink text-paper shadow-hard-soft hover:bg-ink/90 disabled:opacity-50',
    secondary: 'px-3.5 py-2 text-[13px] font-medium border border-line bg-card text-body hover:bg-ink/5 disabled:opacity-60',
    danger: 'px-3.5 py-2 text-[13px] font-medium border border-bad bg-card text-bad hover:bg-bad-bg disabled:opacity-60',
    ghost: 'px-3 py-2 text-[13px] font-medium text-ink/60 hover:bg-ink/5',
    small: 'px-2.5 py-1.5 text-xs font-medium border border-line bg-card text-body hover:bg-ink/5 disabled:opacity-60',
  }
  const Tag = props.href ? 'a' : 'button'
  return (
    <Tag className={`inline-flex items-center justify-center gap-1.5 rounded-pill transition-colors ${styles[variant]} ${className}`}
      disabled={loading || props.disabled} {...props}>
      {loading && <Loader2 size={14} className="cl-spin" aria-hidden />}
      {children}
    </Tag>
  )
}

const TONES = {
  ok: 'bg-ok-bg text-ok',
  warn: 'bg-warn-bg text-warn',
  info: 'bg-info-bg text-info',
  bad: 'bg-bad-bg text-bad',
  neutral: 'bg-bone text-muted',
  ink: 'bg-ink text-paper',
}

export function Badge({ tone = 'neutral', children, title }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-pill px-2.5 py-1 text-[11px] font-semibold ${TONES[tone]}`}>
      {children}
    </span>
  )
}

export function Tab({ on, count, children, ...props }) {
  return (
    <button type="button" aria-pressed={on}
      className={`inline-flex items-center gap-2 rounded-pill border px-3.5 py-1.5 text-[13px] font-medium transition-colors ${on ? 'border-ink bg-ink text-white' : 'border-line bg-card text-body hover:bg-ink/5'}`}
      {...props}>
      {children}
      {count != null && (
        <span className={`rounded-pill px-1.5 py-0.5 font-mono text-[11px] ${on ? 'bg-white/20' : 'bg-bone text-muted'}`}>{count}</span>
      )}
    </button>
  )
}

export function StatTile({ label, value, sub }) {
  return (
    <div className="rounded-[14px] border border-line bg-bone p-3">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-muted">{label}</div>
      <div className="mt-0.5 text-xl font-bold tracking-head text-ink">{value}</div>
      {sub && <div className="mt-0.5 text-[10px] text-muted">{sub}</div>}
    </div>
  )
}

export function Field({ label, hint, children }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[12px] font-medium text-ink/70">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-[11px] text-ink/55">{hint}</span>}
    </label>
  )
}

export const inputClass = 'w-full rounded-input border border-ink/20 bg-card px-3.5 py-2.5 text-[14px] outline-none transition-colors placeholder:text-muted focus:border-ink/60'

export function ErrorBanner({ children }) {
  return <div role="alert" className="rounded-[14px] bg-err-bg px-4 py-3 text-xs text-err">{children}</div>
}

export function Empty({ icon: Icon, title, hint, action }) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      {Icon && <Icon size={40} strokeWidth={1.5} className="text-line" aria-hidden />}
      <p className="mt-3 text-[14px] font-medium text-ink">{title}</p>
      {hint && <p className="mt-1 max-w-sm text-[12px] text-muted">{hint}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}

export function Modal({ title, subtitle, onClose, children, wide }) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev }
  }, [onClose])
  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center px-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-ink/30 backdrop-blur-sm" onClick={onClose} />
      <div className={`cl-scroll relative max-h-[90vh] w-full overflow-y-auto rounded-card border border-ink/12 bg-card p-6 shadow-hard-soft ${wide === 'xl' ? 'max-w-[1040px]' : wide ? 'max-w-[760px]' : 'max-w-[440px]'}`}>
        <div className="mb-5 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-[19px] font-bold tracking-head">{title}</h2>
            {subtitle && <p className="mt-0.5 text-[13px] text-secondary">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-pill border border-ink/20 hover:bg-ink/5">
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

export function MonoLabel({ children, className = '' }) {
  return <span className={`font-mono text-[10px] uppercase tracking-label text-ink/40 ${className}`}>{children}</span>
}

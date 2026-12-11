import { useEffect, useRef, useState } from 'react'
import { Check, ChevronsUpDown, Contact, Mail } from 'lucide-react'
import { navigate } from '../router.js'
import { productHome, rememberProduct } from '../pages/email/store.js'

// Brand block at the top of the workspace sidebar: switches between the two products.
// Each product has its own sidebar and routes; the last choice (and last page in each) is remembered.

const ITEMS = [
  { key: 'leads', name: ['Lead', 'Gen'], icon: Contact, hint: 'Find businesses, owners and lenders' },
  { key: 'email', name: ['Email Campaigns', 'Tool'], icon: Mail, hint: 'Inboxes, domains and cold email campaigns' },
]

const Name = ({ parts, size = 'text-[16px]' }) => (
  <span className={`block truncate font-bold tracking-head ${size}`}>
    {parts[0]} <span className="font-serif font-normal italic">{parts[1]}</span>
  </span>
)

export default function ProductSwitcher({ product, uuid }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  const current = ITEMS.find((i) => i.key === product) || ITEMS[0]

  useEffect(() => {
    if (!open) return undefined
    const onDown = (e) => { if (!ref.current?.contains(e.target)) setOpen(false) }
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey) }
  }, [open])

  const choose = (key) => {
    setOpen(false)
    if (key === product) return
    rememberProduct(key)
    navigate(productHome(key, uuid))
  }

  return (
    <div ref={ref} className="relative flex h-[68px] shrink-0 items-center border-b border-ink/10 px-3">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-input px-2 py-1.5 text-left transition-colors hover:bg-ink/5">
        <span className="min-w-0 flex-1">
          <span className="block font-mono text-[10px] uppercase tracking-label text-ink/40">Product</span>
          <Name parts={current.name} />
        </span>
        <ChevronsUpDown size={16} className="shrink-0 text-ink/50" aria-hidden />
      </button>

      {open && (
        <div role="menu" aria-label="Switch product"
          className="absolute left-3 right-3 top-[62px] z-[110] rounded-input border border-ink/12 bg-card p-1.5 shadow-hard-soft">
          {ITEMS.map((item) => (
            <button key={item.key} type="button" role="menuitemradio" aria-checked={item.key === product} onClick={() => choose(item.key)}
              className={`flex w-full items-start gap-3 rounded-input px-3 py-2.5 text-left transition-colors ${item.key === product ? 'bg-selected' : 'hover:bg-ink/5'}`}>
              <item.icon size={17} strokeWidth={1.8} className="mt-0.5 shrink-0 text-ink/60" aria-hidden />
              <span className="min-w-0 flex-1">
                <Name parts={item.name} size="text-[14px]" />
                <span className="block text-[11px] text-muted">{item.hint}</span>
              </span>
              {item.key === product && <Check size={15} className="mt-0.5 shrink-0" aria-hidden />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

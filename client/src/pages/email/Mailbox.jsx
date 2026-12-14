import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Archive, Inbox, Mail, MailOpen, RefreshCw, Reply, Search, Send } from 'lucide-react'
import { Page } from '../../ui.jsx'

// Gmail-style mailbox over Instantly (read-only): inboxes | folders | email list | thread.
// Data comes through our server (server/src/instantly routes /mail...). Viewing never marks anything as read,
// and nothing here sends: replies will go out from our own sending system.

const FOLDERS = [
  { key: 'inbox', label: 'Inbox', icon: Inbox, empty: 'No replies yet.' },
  { key: 'unread', label: 'Unread', icon: MailOpen, empty: 'Nothing unread.' },
  { key: 'sent', label: 'Sent', icon: Send, empty: 'Nothing sent from here yet.' },
  { key: 'all', label: 'All mail', icon: Archive, empty: 'No emails yet.' },
]

const shortDate = (iso) => {
  if (!iso) return ''
  const d = new Date(iso); const now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })
}
const longDate = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')
const who = (addr) => String(addr || '').split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) || addr
const initial = (addr) => (String(addr || '?').trim()[0] || '?').toUpperCase()
const AVATAR = ['bg-[#1f6f5c]', 'bg-[#7a4b9a]', 'bg-[#b5562f]', 'bg-[#2f5fb5]', 'bg-[#8a6d1f]', 'bg-[#a33a5b]']
const avatarClass = (addr) => AVATAR[[...String(addr || '')].reduce((s, c) => s + c.charCodeAt(0), 0) % AVATAR.length]

function Avatar({ addr, size = 32 }) {
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold text-white ${avatarClass(addr)}`} style={{ width: size, height: size, fontSize: size * 0.42 }}>
      {initial(addr)}
    </span>
  )
}

/** Email HTML in a sandboxed frame: no scripts, links open in a new tab, height follows the content. */
function MailBody({ html, text }) {
  const ref = useRef(null)
  const doc = useMemo(() => {
    const body = html || `<pre style="white-space:pre-wrap;font:inherit;margin:0">${String(text || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`
    return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:0;font:14px/1.55 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1d1b18;word-wrap:break-word}img{max-width:100%;height:auto}a{color:#1a56c4}blockquote{margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex;color:#666}</style></head><body>${body}</body></html>`
  }, [html, text])
  const fit = () => {
    const f = ref.current
    try { if (f?.contentDocument?.body) f.style.height = `${f.contentDocument.documentElement.scrollHeight + 8}px` } catch { /* cross-origin */ }
  }
  return <iframe ref={ref} title="Email" srcDoc={doc} onLoad={fit} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" className="block w-full border-0" style={{ height: 120 }} />
}

function Thread({ api, item, onClose }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [open, setOpen] = useState({})
  useEffect(() => {
    let live = true
    setData(null); setError(null); setOpen({})
    api.mailThread(item.threadId).then((d) => { if (live) setData(d) }).catch((e) => { if (live) setError(e.message) })
    return () => { live = false }
  }, [api, item.threadId])
  const msgs = data?.messages || []
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start justify-between gap-3 border-b border-line px-6 py-4">
        <div className="min-w-0">
          <h2 className="truncate text-[18px] font-semibold text-ink">{data?.subject || item.subject}</h2>
          <p className="mt-0.5 text-[12px] text-muted">{msgs.length ? `${msgs.length} message${msgs.length === 1 ? '' : 's'} in this conversation` : ' '}</p>
        </div>
        <button type="button" onClick={onClose} className="rounded-full px-3 py-1 text-[12px] text-body hover:bg-bone">Close</button>
      </div>
      <div className="cl-scroll flex-1 overflow-y-auto px-6 py-4">
        {!data && !error && <p className="text-[13px] text-muted">Loading conversation…</p>}
        {error && <p className="rounded-[12px] bg-bad-bg px-4 py-2.5 text-[12px] text-bad">{error}</p>}
        {msgs.map((m, i) => {
          const expanded = open[m.id] ?? i === msgs.length - 1
          return (
            <article key={m.id} className="border-b border-line py-4 last:border-0">
              <button type="button" className="flex w-full items-start gap-3 text-left" onClick={() => setOpen((o) => ({ ...o, [m.id]: !expanded }))}>
                <Avatar addr={m.from} size={36} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-[14px] font-semibold text-ink">{who(m.from)} <span className="font-normal text-muted">&lt;{m.from}&gt;</span></span>
                    <span className="shrink-0 text-[12px] text-muted">{longDate(m.at)}</span>
                  </div>
                  {expanded
                    ? <p className="mt-0.5 text-[12px] text-muted">to {m.to.join(', ') || '—'}{m.cc.length ? `, cc ${m.cc.join(', ')}` : ''}{m.step != null ? ` · campaign step ${Number(m.step) + 1}` : ''}</p>
                    : <p className="mt-0.5 truncate text-[13px] text-body">{m.snippet}</p>}
                </div>
              </button>
              {expanded && <div className="mt-3 pl-12"><MailBody html={m.html} text={m.text} /></div>}
            </article>
          )
        })}
        {msgs.length > 0 && (
          <div className="mt-4 pl-12">
            <span title="Replies will go out from our own sending system once it is connected.">
              <button type="button" disabled className="inline-flex items-center gap-2 rounded-full border border-line px-4 py-2 text-[13px] text-muted">
                <Reply size={15} aria-hidden /> Reply
              </button>
            </span>
            <p className="mt-2 text-[11px] text-muted">Read-only for now. Replies will be sent from our own sending system.</p>
          </div>
        )}
      </div>
    </div>
  )
}

export default function Mailbox({ api, live }) {
  const accounts = live?.data?.accounts || []
  const [account, setAccount] = useState('') // '' = all inboxes
  const [folder, setFolder] = useState('inbox')
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')
  const [list, setList] = useState({ emails: [], next: null })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null)
  const [unread, setUnread] = useState(null)

  const load = useCallback(async (after = '') => {
    if (!api?.mail) return
    setLoading(true); setError(null)
    try {
      const d = await api.mail({ account, folder, q: query, after })
      setList((cur) => ({ emails: after ? [...cur.emails, ...d.emails] : d.emails, next: d.next }))
    } catch (e) { setError(e.message); if (!after) setList({ emails: [], next: null }) } finally { setLoading(false) }
  }, [api, account, folder, query])

  useEffect(() => { setSelected(null); load('') }, [load])
  useEffect(() => { api?.mailUnread?.().then((d) => setUnread(d.count)).catch(() => {}) }, [api, folder, account])

  // One row per conversation (newest message first), like Gmail.
  const threads = useMemo(() => {
    const seen = new Map()
    for (const e of list.emails) {
      const t = seen.get(e.threadId)
      if (!t) seen.set(e.threadId, { ...e, count: 1 })
      else { t.count += 1; t.unread = t.unread || e.unread }
    }
    return [...seen.values()]
  }, [list.emails])

  const folderInfo = FOLDERS.find((f) => f.key === folder)
  const configured = live?.data?.configured !== false

  return (
    <Page title="Mailbox" subtitle="Every inbox in one place: replies, sent emails and full conversations, live from Instantly. Warm-up emails are not shown.">
      {!configured && <p className="mb-3 rounded-[12px] bg-warn-bg px-4 py-2.5 text-[12px] text-warn">{live.data.reason || 'Instantly is not connected.'}</p>}
      <div className="flex overflow-hidden rounded-[16px] border border-line bg-card" style={{ height: 'calc(100vh - 210px)', minHeight: 520 }}>

        {/* 1. inboxes */}
        <aside className="cl-scroll w-[230px] shrink-0 overflow-y-auto border-r border-line bg-bone/60 py-3">
          <p className="px-4 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted">Inboxes</p>
          {[{ email: '', label: 'All inboxes' }, ...accounts.map((a) => ({ email: a.email, label: a.email, warm: a.warmup?.on }))].map((a) => (
            <button key={a.email || 'all'} type="button" onClick={() => setAccount(a.email)}
              className={`mx-2 flex w-[calc(100%-16px)] items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left ${account === a.email ? 'bg-ink text-white' : 'text-ink hover:bg-bone'}`}>
              {a.email ? <Avatar addr={a.email} size={26} /> : <span className={`inline-flex h-[26px] w-[26px] items-center justify-center rounded-full ${account === '' ? 'bg-white/15' : 'bg-line'}`}><Mail size={14} aria-hidden /></span>}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium">{a.email ? a.email.split('@')[0] : a.label}</span>
                {a.email && <span className={`block truncate text-[11px] ${account === a.email ? 'text-white/70' : 'text-muted'}`}>@{a.email.split('@')[1]}{a.warm ? ' · warming up' : ''}</span>}
              </span>
            </button>
          ))}
          {!accounts.length && <p className="px-4 text-[12px] text-muted">{live?.loading ? 'Loading inboxes…' : 'No inboxes connected.'}</p>}
        </aside>

        {/* 2. folders */}
        <nav className="w-[180px] shrink-0 border-r border-line py-3">
          <p className="px-4 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted">Folders</p>
          {FOLDERS.map((f) => {
            const Icon = f.icon
            return (
              <button key={f.key} type="button" onClick={() => setFolder(f.key)}
                className={`flex w-full items-center gap-3 rounded-r-full py-2 pl-5 pr-3 text-left text-[13px] ${folder === f.key ? 'bg-[#d3e3fd] font-semibold text-ink' : 'text-body hover:bg-bone'}`}>
                <Icon size={16} aria-hidden />
                <span className="flex-1">{f.label}</span>
                {f.key === 'unread' && unread > 0 && <span className="text-[11px] font-semibold">{unread}</span>}
              </button>
            )
          })}
        </nav>

        {/* 3. list */}
        <section className={`flex min-w-0 flex-col border-r border-line ${selected ? 'w-[380px] shrink-0' : 'flex-1'}`}>
          <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
            <form className="flex flex-1 items-center gap-2 rounded-full bg-bone px-3 py-1.5" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()) }}>
              <Search size={15} className="text-muted" aria-hidden />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search mail" className="w-full bg-transparent text-[13px] outline-none" />
            </form>
            <button type="button" title="Refresh" onClick={() => load('')} className="rounded-full p-2 text-body hover:bg-bone"><RefreshCw size={15} className={loading ? 'animate-spin' : ''} aria-hidden /></button>
          </div>
          <div className="cl-scroll flex-1 overflow-y-auto">
            {error && <p className="m-3 rounded-[12px] bg-bad-bg px-4 py-2.5 text-[12px] text-bad">{error}</p>}
            {!loading && !error && !threads.length && (
              <div className="px-6 py-12 text-center">
                <p className="text-[14px] font-medium text-ink">{query ? `No results for "${query}"` : folderInfo.empty}</p>
                <p className="mt-1 text-[12px] text-muted">{account ? account : 'All inboxes'} · {folderInfo.label}</p>
              </div>
            )}
            {threads.map((t) => {
              const other = t.folder === 'sent' ? `To: ${t.to[0] || '—'}` : who(t.from)
              const active = selected?.threadId === t.threadId
              return (
                <button key={t.threadId} type="button" onClick={() => setSelected(t)}
                  className={`flex w-full items-start gap-3 border-b border-line px-4 py-3 text-left ${active ? 'bg-[#c2dbff]/60' : t.unread ? 'bg-card hover:bg-bone' : 'bg-bone/40 hover:bg-bone'}`}>
                  <Avatar addr={t.folder === 'sent' ? t.to[0] : t.from} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={`truncate text-[13px] ${t.unread ? 'font-bold text-ink' : 'font-medium text-ink'}`}>{other}{t.count > 1 ? <span className="ml-1 font-normal text-muted">{t.count}</span> : null}</span>
                      <span className={`shrink-0 text-[11.5px] ${t.unread ? 'font-bold text-ink' : 'text-muted'}`}>{shortDate(t.at)}</span>
                    </div>
                    <p className={`truncate text-[12.5px] ${t.unread ? 'font-semibold text-ink' : 'text-ink'}`}>{t.subject}</p>
                    <p className="truncate text-[12px] text-muted">{t.snippet || ' '}</p>
                    {!account && <p className="mt-0.5 truncate text-[10.5px] text-muted">{t.folder === 'sent' ? 'from' : 'to'} {t.account}</p>}
                  </div>
                </button>
              )
            })}
            {list.next && (
              <div className="p-3 text-center">
                <button type="button" onClick={() => load(list.next)} disabled={loading} className="rounded-full border border-line px-4 py-1.5 text-[12px] text-body hover:bg-bone">{loading ? 'Loading…' : 'Load more'}</button>
              </div>
            )}
            {loading && !threads.length && <p className="px-4 py-6 text-[12px] text-muted">Loading…</p>}
          </div>
        </section>

        {/* 4. conversation */}
        {selected && (
          <section className="min-w-0 flex-1">
            <Thread api={api} item={selected} onClose={() => setSelected(null)} />
          </section>
        )}
      </div>
    </Page>
  )
}

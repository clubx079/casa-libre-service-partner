import { useCallback, useEffect, useMemo, useState } from 'react'
import { Building2, Contact, Gauge, History, Landmark, LogOut, Menu, Search, Settings2, Users as UsersIcon } from 'lucide-react'
import { adminApi, session, workspaceApi } from './api.js'
import { interceptLinks, match, navigate, usePath } from './router.js'
import { ErrorBanner } from './ui.jsx'
import { num, quotaText } from './format.js'
import Login from './pages/Login.jsx'
import NewSearch from './pages/NewSearch.jsx'
import Searches from './pages/Searches.jsx'
import JobDetail from './pages/JobDetail.jsx'
import Users from './pages/Users.jsx'
import Lenders from './pages/Lenders.jsx'
import LenderLeads from './pages/LenderLeads.jsx'
import AdminWorkspaces from './pages/AdminWorkspaces.jsx'
import AdminWorkspace from './pages/AdminWorkspace.jsx'
import Setup from './pages/Setup.jsx'
import PaidApis from './pages/PaidApis.jsx'
import ConnectedApps from './pages/ConnectedApps.jsx'
import EmailPages from './pages/email/index.jsx'
import { emailNav, emailPage } from './pages/email/nav.js'
import { PRODUCTS, lastProduct, productHome, productOfPath, rememberProduct } from './pages/email/store.js'
import ProductSwitcher from './components/ProductSwitcher.jsx'

export default function App() {
  const path = usePath()
  useEffect(() => interceptLinks(), [])

  if (path === '/login') return <Login kind="user" />
  if (path === '/admin/login') return <Login kind="admin" />
  if (path === '/admin' || path.startsWith('/admin/')) return <AdminArea path={path} />
  const ws = path.match(/^\/workspaces\/([\w-]+)(?:\/|$)/)
  if (ws) return <WorkspaceArea key={ws[1]} uuid={ws[1]} path={path} />
  return <Home />
}

function Home() {
  useEffect(() => {
    const user = session.get('user')
    if (user) navigate(productHome(lastProduct(), user.workspaceUuid), { replace: true })
    else if (session.get('admin')) navigate('/admin/workspaces', { replace: true })
    else navigate('/login', { replace: true })
  }, [])
  return null
}

// ---------- shell ----------

const Brand = () => <>LeadGen <span className="font-serif text-[22px] font-normal italic">Leads</span></>

// brand: replaces the sidebar's top block (the workspace uses the product switcher); title: the phone header text.
function Shell({ nav, active, header, footer, brand, title, children }) {
  // The mobile menu is "open at" a path, so it closes by itself after navigating.
  const path = usePath()
  const [openAt, setOpenAt] = useState(null)
  const open = openAt === path
  const setOpen = (v) => setOpenAt(v ? path : null)

  return (
    <div className="min-h-screen lg:flex">
      {open && <div className="fixed inset-0 z-[90] bg-ink/30 backdrop-blur-sm lg:hidden" onClick={() => setOpen(false)} />}

      <aside className={`fixed inset-y-0 left-0 z-[100] flex w-[248px] flex-col border-r border-ink/12 bg-card transition-transform duration-200 lg:sticky lg:top-0 lg:h-screen lg:translate-x-0 ${open ? 'translate-x-0' : '-translate-x-full'}`}>
        {brand || (
          <div className="flex h-[68px] shrink-0 items-center border-b border-ink/10 px-5">
            <a href="/" className="text-[20px] font-bold tracking-head"><Brand /></a>
          </div>
        )}
        {header}
        <nav className="cl-scroll flex flex-1 flex-col gap-1 overflow-y-auto p-3" aria-label="Main">
          {nav.map((item) => item.label ? (
            <a key={item.href} href={item.href} aria-current={active === item.key ? 'page' : undefined}
              className={`flex items-center gap-3 rounded-input px-3.5 py-2.5 text-[14px] font-medium transition-colors ${active === item.key ? 'bg-ink text-paper' : 'text-ink/70 hover:bg-ink/5'}`}>
              <item.icon size={18} strokeWidth={1.8} className={active === item.key ? 'text-paper' : 'text-ink/55'} aria-hidden />
              <span className="flex-1">{item.label}</span>
              {item.badge > 0 && (
                <span className={`rounded-pill px-1.5 py-0.5 font-mono text-[11px] ${active === item.key ? 'bg-white/20' : 'bg-info-bg text-info'}`}>{item.badge}</span>
              )}
            </a>
          ) : (
            <span key={item.section} className="px-3.5 pb-1 pt-2 font-mono text-[10px] uppercase tracking-label text-ink/35">{item.section}</span>
          ))}
        </nav>
        {footer}
      </aside>

      <div className="min-w-0 flex-1">
        {/* Phones only: the sidebar opens from here. */}
        <div className="flex h-14 items-center justify-between border-b border-ink/12 px-5 lg:hidden">
          <button type="button" onClick={() => setOpen(true)} aria-label="Menu"
            className="flex h-9 w-9 items-center justify-center rounded-pill border border-ink/20">
            <Menu size={16} />
          </button>
          <span className="text-[16px] font-bold tracking-head">{title || <>LeadGen <span className="font-serif font-normal italic">Leads</span></>}</span>
        </div>
        <main className="px-5 py-8 md:px-8">{children}</main>
      </div>
    </div>
  )
}

function AccountFooter({ email, role, onLogout, extra }) {
  return (
    <div className="shrink-0 border-t border-ink/10 p-3">
      {extra}
      <div className="flex items-center gap-3 px-2 py-2">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-pill bg-ink text-[14px] font-bold text-paper" aria-hidden>
          {(email || '?').charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold">{role}</div>
          <div className="truncate font-mono text-[11px] text-ink/50" title={email}>{email}</div>
        </div>
      </div>
      <button type="button" onClick={onLogout}
        className="flex w-full items-center gap-3 rounded-input px-3.5 py-2.5 text-[14px] font-medium text-ink/60 transition-colors hover:bg-ink/5">
        <LogOut size={18} strokeWidth={1.8} aria-hidden /> Log out
      </button>
    </div>
  )
}

// ---------- admin portal ----------

function AdminArea({ path }) {
  const admin = session.get('admin')
  const api = useMemo(() => admin && adminApi(admin.token), [admin?.token]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!admin) navigate('/admin/login', { replace: true })
    else if (path === '/admin' || path === '/admin/') navigate('/admin/workspaces', { replace: true })
  }, [admin, path])
  if (!admin) return null

  const logout = () => { session.clear('admin'); navigate('/admin/login') }
  const onAuthError = (e) => { if (e?.status === 401) logout() }

  const detail = match('/admin/workspaces/:uuid', path)
  const active = path.startsWith('/admin/system') ? 'system' : path.startsWith('/admin/paid-apis') ? 'paid' : 'workspaces'
  const nav = [
    { section: 'Admin' },
    { key: 'workspaces', href: '/admin/workspaces', label: 'Workspaces', icon: Building2 },
    { key: 'paid', href: '/admin/paid-apis', label: 'Paid APIs', icon: Gauge },
    { key: 'system', href: '/admin/system', label: 'System', icon: Settings2 },
  ]

  return (
    <Shell nav={nav} active={active} footer={<AccountFooter email={admin.email} role="Super admin" onLogout={logout} />}>
      {detail ? <AdminWorkspace key={detail.uuid} api={api} uuid={detail.uuid} onAuthError={onAuthError} />
        : active === 'system' ? <SystemPage api={api} onAuthError={onAuthError} />
        : active === 'paid' ? <PaidApis api={api} onAuthError={onAuthError} />
          : <AdminWorkspaces api={api} onAuthError={onAuthError} />}
    </Shell>
  )
}

function SystemPage({ api, onAuthError }) {
  const [data, setData] = useState(null)
  useEffect(() => { api.system().then(setData).catch(onAuthError) }, [api, onAuthError])
  return <Setup health={data} />
}

// ---------- workspace ----------

function WorkspaceArea({ uuid, path }) {
  const user = session.get('user')
  const admin = session.get('admin')
  // Prefer the workspace's own login; a super admin can also open any workspace.
  const auth = user?.workspaceUuid === uuid ? { ...user, kind: 'user' } : admin ? { ...admin, kind: 'admin' } : null
  const api = useMemo(() => auth && workspaceApi(uuid, auth.token), [uuid, auth?.token]) // eslint-disable-line react-hooks/exhaustive-deps
  const [info, setInfo] = useState(null)
  const [jobs, setJobs] = useState(null)
  const [error, setError] = useState(null)
  const [denied, setDenied] = useState(false)
  const base = `/workspaces/${uuid}`
  const product = productOfPath(path)

  const logout = useCallback(() => {
    if (auth?.kind === 'admin') navigate('/admin/workspaces')
    else { session.clear('user'); navigate('/login') }
  }, [auth?.kind])

  const handle = useCallback((e) => {
    if (e?.status === 401) logout()
    else if (e?.status === 403 || e?.status === 404) { setDenied(true); setError("This workspace doesn't exist or you don't have access to it.") }
    else setError("Couldn't reach the lead server. Check that it's running, then reload.")
  }, [logout])

  const refresh = useCallback(() => {
    if (!api) return
    Promise.all([api.info(), api.jobs()]).then(([i, j]) => { setInfo(i); setJobs(j); setError(null) }).catch(handle)
  }, [api, handle])

  useEffect(() => {
    if (!auth) { navigate('/login', { replace: true }); return undefined }
    refresh()
    const t = setInterval(refresh, 5000)
    return () => clearInterval(t)
  }, [refresh]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (path === base || path === `${base}/`) navigate(productHome(lastProduct(), uuid), { replace: true }) }, [path, base, uuid])
  // Remember the product in use and the last page in it, so the switcher and the next visit open there.
  useEffect(() => { if (path !== base && path !== `${base}/`) rememberProduct(productOfPath(path), uuid, path) }, [path, base, uuid])
  if (!auth) return null

  const job = match('/workspaces/:uuid/searches/:id', path)
  const page = product === 'email' ? emailPage(path) : job ? 'searches' : path.split('/')[3] || 'new'
  const running = jobs?.filter((j) => j.status === 'running' || j.status === 'queued').length || 0
  const nav = product === 'email' ? emailNav(base) : [
    { section: 'Workspace' },
    { key: 'new', href: `${base}/new`, label: 'New search', icon: Search },
    { key: 'searches', href: `${base}/searches`, label: 'Searches', icon: History, badge: running },
    { key: 'lender-leads', href: `${base}/lender-leads`, label: 'Lender leads', icon: Contact },
    { key: 'lenders', href: `${base}/lenders`, label: 'Lender runs', icon: Landmark },
    { key: 'users', href: `${base}/users`, label: 'Users', icon: UsersIcon },
    { key: 'settings', href: `${base}/settings`, label: 'Settings', icon: Settings2 },
  ]

  const header = info && (
    <div className="shrink-0 border-b border-ink/10 px-5 py-4">
      <div className="truncate text-[14px] font-semibold" title={info.name}>{info.name}</div>
      <QuotaMeter used={info.usedToday} quota={info.dailyQuota} />
    </div>
  )
  const role = auth.kind === 'admin' ? 'Super admin (viewing)' : info?.me?.role === 'owner' ? 'Workspace admin' : 'Member'
  const props = { api, base, info, jobs, refresh }

  return (
    <Shell nav={nav} active={page} header={header} title={PRODUCTS[product]}
      brand={<ProductSwitcher product={product} uuid={uuid} />}
      footer={<AccountFooter email={auth.email} role={role} onLogout={logout}
        extra={auth.kind === 'admin' && <a href="/admin/workspaces" className="mb-1 block rounded-input px-3.5 py-2 text-[12px] font-medium text-ink/60 underline underline-offset-2 hover:bg-ink/5">← Back to admin portal</a>} />}>
      {error && <div className="mb-5"><ErrorBanner>{error}</ErrorBanner></div>}
      {product === 'email' ? (!denied && <EmailPages uuid={uuid} base={base} path={path} api={api} canEdit={auth.kind === 'admin' || auth.role === 'owner' || info?.me?.role === 'owner'} />)
        : !info ? (!error && <p className="text-[12px] text-muted">Loading…</p>)
        : job ? <JobDetail key={job.id} id={job.id} {...props} />
          : page === 'searches' ? <Searches {...props} />
            : page === 'users' ? <Users {...props} />
              : page === 'lenders' ? <Lenders {...props} canEdit={auth.kind === 'admin' || auth.role === 'owner' || info?.me?.role === 'owner'} />
              : page === 'lender-leads' ? <LenderLeads {...props} />
              : page === 'settings' ? (
                <>
                  <PaidApis api={api} title="Settings" canEdit={auth.kind === 'admin' || auth.role === 'owner' || info?.me?.role === 'owner'} />
                  <ConnectedApps api={api} uuid={uuid} canEdit={auth.kind === 'admin' || auth.role === 'owner' || info?.me?.role === 'owner'} />
                </>
              )
              : <NewSearch {...props} />}
    </Shell>
  )
}

function QuotaMeter({ used, quota }) {
  if (!quota) {
    return (
      <div className="mt-2 flex justify-between text-[11px] text-ink/55" title="This workspace has no daily lead limit.">
        <span>Leads today</span><span className="font-mono">{num(used)} / {quotaText(quota)}</span>
      </div>
    )
  }
  const pctUsed = Math.min(100, (used / quota) * 100)
  return (
    <div className="mt-2" title="Leads saved today. Resets at midnight, Berlin time.">
      <div className="flex justify-between text-[11px] text-ink/55">
        <span>Leads today</span>
        <span className="font-mono">{num(used)} / {num(quota)}</span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-pill bg-bone">
        <div className={`h-full rounded-pill ${used >= quota ? 'bg-bad' : 'bg-ink'}`} style={{ width: `${Math.max(pctUsed, used ? 3 : 0)}%` }} />
      </div>
    </div>
  )
}

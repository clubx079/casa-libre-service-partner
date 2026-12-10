import { useSyncExternalStore } from 'react'

// Minimal path router (history API). Pages live at real URLs like /workspaces/:uuid/searches.

export function navigate(path, { replace } = {}) {
  if (path === window.location.pathname) return
  window.history[replace ? 'replaceState' : 'pushState']({}, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
  window.scrollTo(0, 0)
}

const subscribe = (onChange) => {
  window.addEventListener('popstate', onChange)
  return () => window.removeEventListener('popstate', onChange)
}

// useSyncExternalStore re-reads the URL after subscribing, so a navigate() fired by a child
// component's effect (which runs before this subscription) is never missed.
export function usePath() {
  return useSyncExternalStore(subscribe, () => window.location.pathname)
}

// Plain <a href="/..."> links navigate in-app; /api links (CSV downloads) and new tabs work normally.
export function interceptLinks() {
  const onClick = (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const a = e.target.closest?.('a[href]')
    if (!a || a.target || a.hasAttribute('download')) return
    const href = a.getAttribute('href')
    if (!href.startsWith('/') || href.startsWith('/api/') || href.startsWith('//')) return
    e.preventDefault()
    navigate(href)
  }
  document.addEventListener('click', onClick)
  return () => document.removeEventListener('click', onClick)
}

/** Match "/workspaces/:uuid/searches/:id" style patterns. Returns params or null. */
export function match(pattern, path) {
  const p = pattern.split('/').filter(Boolean)
  const s = path.split('/').filter(Boolean)
  if (p.length !== s.length) return null
  const params = {}
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(s[i])
    else if (p[i] !== s[i]) return null
  }
  return params
}

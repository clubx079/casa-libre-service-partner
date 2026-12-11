import { useCallback, useSyncExternalStore } from 'react'
import { seedState } from './seed.js'

// One small store per workspace, saved to localStorage under leadgen.email.v1.<workspace uuid>.
// Every page reads it with useEmailStore(uuid); update(fn) takes the current state and returns the next one.

const PREFIX = 'leadgen.email.v1.'
const cache = new Map() // key -> { raw, state }
const listeners = new Map() // key -> Set<fn>

function read(key) {
  let raw = null
  try { raw = localStorage.getItem(key) } catch { /* storage blocked */ }
  const hit = cache.get(key)
  if (hit && hit.raw === raw) return hit.state
  let state = null
  if (raw) {
    try {
      const saved = JSON.parse(raw)
      const seed = seedState()
      // Keys added in later versions fall back to their defaults.
      state = { ...seed, ...saved, rules: { ...seed.rules, ...saved.rules }, setup: { ...seed.setup, ...saved.setup } }
    } catch { state = null }
  }
  if (!state) state = seedState()
  cache.set(key, { raw, state })
  return state
}

function notify(key) {
  for (const fn of listeners.get(key) || []) fn()
}

function subscribe(key, fn) {
  if (!listeners.has(key)) listeners.set(key, new Set())
  listeners.get(key).add(fn)
  const onStorage = (e) => { if (e.key === key) fn() } // another tab changed it
  window.addEventListener('storage', onStorage)
  return () => { listeners.get(key).delete(fn); window.removeEventListener('storage', onStorage) }
}

/** Returns [state, update, reset]. update(fn) returns false when the browser refused to save (storage full). */
export function useEmailStore(uuid) {
  const key = PREFIX + uuid
  const state = useSyncExternalStore(useCallback((fn) => subscribe(key, fn), [key]), () => read(key))

  const update = useCallback((fn) => {
    const next = fn(read(key))
    const raw = JSON.stringify(next)
    let saved = true
    try { localStorage.setItem(key, raw) } catch { saved = false }
    cache.set(key, { raw: saved ? raw : cache.get(key)?.raw, state: next })
    notify(key)
    return saved
  }, [key])

  const reset = useCallback(() => {
    try { localStorage.removeItem(key) } catch { /* storage blocked */ }
    cache.delete(key)
    notify(key)
  }, [key])

  return [state, update, reset]
}

export const newId = (prefix) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`

// Small immutable helpers for the lists inside the state.
export const patchItem = (items, id, patch) => items.map((x) => (x.id === id ? { ...x, ...patch } : x))
export const dropItem = (items, id) => items.filter((x) => x.id !== id)

// ---------- product switcher memory ----------

const PRODUCT_KEY = 'leadgen.product'
export const PRODUCTS = { leads: 'Lead Gen', email: 'Email Campaigns Tool' }

export const lastProduct = () => {
  try { return localStorage.getItem(PRODUCT_KEY) === 'email' ? 'email' : 'leads' } catch { return 'leads' }
}

export function rememberProduct(product, uuid, path) {
  try {
    localStorage.setItem(PRODUCT_KEY, product)
    if (uuid && path) localStorage.setItem(`${PRODUCT_KEY}.path.${product}.${uuid}`, path)
  } catch { /* storage blocked */ }
}

/** Where a product opens: the last page visited in it for this workspace, else its first page. */
export function productHome(product, uuid) {
  const base = `/workspaces/${uuid}`
  let saved = null
  try { saved = localStorage.getItem(`${PRODUCT_KEY}.path.${product}.${uuid}`) } catch { /* storage blocked */ }
  if (saved && saved.startsWith(base + '/')) return saved
  return product === 'email' ? `${base}/email` : `${base}/new`
}

export const productOfPath = (path) => (/^\/workspaces\/[\w-]+\/email(\/|$)/.test(path) ? 'email' : 'leads')

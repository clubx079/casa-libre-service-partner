import { useMemo, useRef, useState } from 'react'
import { Ban, FileUp, ListChecks, Plus } from 'lucide-react'
import { Button, Card, Empty, ErrorBanner, Field, Modal, Page, Tab, inputClass } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { navigate } from '../../router.js'
import { contactsFromText, MAX_IMPORT } from './csv.js'
import { dropItem, newId, patchItem } from './store.js'
import { EngineNotice, MvStatus, TableCard } from './shared.jsx'
import { cellClass, isEmail, MV, MV_KEYS, reasonLabel, removeClass, rowClass, SUPPRESSION_REASONS } from './model.js'

const MV_BLOCKED = 'MillionVerifier is not connected yet. Set results by hand, or import a CSV that already has them.'

const countMv = (contacts) => {
  const c = Object.fromEntries(MV_KEYS.map((k) => [k, 0]))
  for (const x of contacts) c[x.mv in c ? x.mv : 'not_checked']++
  return c
}

export default function Lists({ state, update, tab = 'lists', base }) {
  const [importing, setImporting] = useState(false)
  const [openId, setOpenId] = useState(null)
  const [error, setError] = useState(null)
  const { lists, suppression } = state
  const open = lists.find((l) => l.id === openId)

  const removeList = (l) => {
    if (!confirm(`Delete the list "${l.name}" and its ${num(l.contacts.length)} contacts? The suppression list is kept.`)) return
    update((st) => ({ ...st, lists: dropItem(st.lists, l.id) }))
  }

  return (
    <Page title="Lists and verification" subtitle="Contact lists, their MillionVerifier results, and the addresses that are never emailed."
      actions={tab === 'lists' && <Button variant="primary" onClick={() => setImporting(true)}><Plus size={15} aria-hidden /> New list</Button>}>
      <EngineNotice>Lists are kept in this browser. MillionVerifier checks are not connected yet; results can be set by hand or imported from a MillionVerifier CSV.</EngineNotice>
      {error && <ErrorBanner>{error}</ErrorBanner>}

      <div className="flex flex-wrap gap-1.5">
        <Tab on={tab === 'lists'} count={lists.length} onClick={() => navigate(`${base}/email/lists`)}>Contact lists</Tab>
        <Tab on={tab === 'suppression'} count={suppression.length} onClick={() => navigate(`${base}/email/lists/suppression`)}>Suppression list</Tab>
      </div>

      {tab === 'suppression' ? <Suppression state={state} update={update} /> : (
        <>
          <TableCard minWidth={980}
            head={['List', ['Contacts', true], ...MV_KEYS.map((k) => [MV[k][1], true]), 'Created', ['Actions', true]]}
            empty={lists.length === 0 && (
              <Empty icon={ListChecks} title="No lists yet" hint="Import a CSV or paste addresses. Every list is verified with MillionVerifier before it is used."
                action={<Button variant="primary" onClick={() => setImporting(true)}>New list</Button>} />
            )}>
            {lists.map((l) => {
              const c = countMv(l.contacts)
              return (
                <tr key={l.id} className={rowClass}>
                  <td className={cellClass}>
                    <button type="button" onClick={() => setOpenId(l.id)} className="text-left text-[13px] font-medium text-ink hover:underline">{l.name}</button>
                    {l.source && <div className="text-[11px] text-muted">{l.source}</div>}
                  </td>
                  <td className={`${cellClass} text-right font-mono text-xs`}>{num(l.contacts.length)}</td>
                  {MV_KEYS.map((k) => (
                    <td key={k} className={`${cellClass} text-right font-mono text-xs ${c[k] ? '' : 'text-muted'}`}>{num(c[k])}</td>
                  ))}
                  <td className={`${cellClass} font-mono text-xs text-body`}>{dateTime(l.createdAt)}</td>
                  <td className={cellClass}>
                    <div className="flex justify-end gap-1.5">
                      <Button variant="small" onClick={() => setOpenId(l.id)}>Open</Button>
                      <span title={MV_BLOCKED}><Button variant="small" disabled>Verify</Button></span>
                      <Button variant="small" className={removeClass} onClick={() => removeList(l)}>Delete</Button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </TableCard>
          <p className="text-[10px] text-muted">Only addresses marked valid are sent to. Catch-all and unknown addresses are left out unless the rules say otherwise.</p>
        </>
      )}

      {importing && (
        <ImportList suppression={suppression} onClose={() => setImporting(false)}
          onImport={(list) => {
            const ok = update((st) => ({ ...st, lists: [...st.lists, list] }))
            setError(ok ? null : 'This browser ran out of storage for the list. Import a smaller file, or delete an old list first.')
            setImporting(false)
          }} />
      )}
      {open && <ListContacts list={open} state={state} update={update} onClose={() => setOpenId(null)} />}
    </Page>
  )
}

// ---------- new list ----------

function ImportList({ suppression, onImport, onClose }) {
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [fileName, setFileName] = useState(null)
  const fileRef = useRef(null)
  const parsed = useMemo(() => (text.trim() ? contactsFromText(text) : null), [text])
  const suppressed = useMemo(() => {
    const set = new Set(suppression.map((s) => s.email))
    return parsed ? parsed.contacts.filter((c) => set.has(c.email)).length : 0
  }, [parsed, suppression])

  const readFile = (file) => {
    if (!file) return
    setFileName(file.name)
    if (!name) setName(file.name.replace(/\.(csv|txt)$/i, ''))
    const reader = new FileReader()
    reader.onload = () => setText(String(reader.result || ''))
    reader.readAsText(file)
  }

  const submit = (e) => {
    e.preventDefault()
    if (!parsed?.contacts.length) return
    onImport({
      id: newId('lst'),
      name: name.trim() || 'Untitled list',
      source: fileName ? `Imported from ${fileName}` : 'Pasted addresses',
      createdAt: new Date().toISOString(),
      contacts: parsed.contacts,
    })
  }

  return (
    <Modal title="New contact list" subtitle="The file is read in this browser only; nothing is uploaded." onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        <Field label="List name">
          <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} placeholder="Private lenders, Texas" />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <input ref={fileRef} type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" onChange={(e) => readFile(e.target.files?.[0])} />
          <Button type="button" onClick={() => fileRef.current?.click()}><FileUp size={14} aria-hidden /> Choose CSV file</Button>
          <span className="text-[12px] text-muted">{fileName || 'or paste below'}</span>
        </div>
        <Field label="Contacts" hint={`One address per line, or CSV with a header row (email, first name, last name, company, city, state, and a MillionVerifier result column if there is one). Up to ${num(MAX_IMPORT)} contacts.`}>
          <textarea rows={7} value={text} onChange={(e) => { setText(e.target.value); setFileName(null) }} className={`${inputClass} font-mono text-[12px]`}
            placeholder={'email,first_name,company\ndana@example.com,Dana,Summit Private Capital'} />
        </Field>
        {parsed && (
          <div className="rounded-[14px] bg-bone px-4 py-3 text-[12px] text-body">
            <span className="font-semibold text-ink">{num(parsed.contacts.length)} contacts found</span>
            {parsed.skipped > 0 && <> · {num(parsed.skipped)} rows without an email skipped</>}
            {parsed.duplicates > 0 && <> · {num(parsed.duplicates)} duplicates removed</>}
            {suppressed > 0 && <> · {num(suppressed)} on the suppression list (kept here, never emailed)</>}
            {parsed.truncated && <> · stopped at {num(MAX_IMPORT)}</>}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={!parsed?.contacts.length}>Create list</Button>
        </div>
      </form>
    </Modal>
  )
}

// ---------- one list ----------

const PAGE_SIZE = 100

function ListContacts({ list, state, update, onClose }) {
  const [filter, setFilter] = useState('all')
  const [shown, setShown] = useState(PAGE_SIZE)
  const counts = countMv(list.contacts)
  const suppressed = useMemo(() => new Set(state.suppression.map((s) => s.email)), [state.suppression])
  const rows = filter === 'all' ? list.contacts : list.contacts.filter((c) => c.mv === filter)

  const setMv = (email, mv) => update((st) => ({
    ...st, lists: patchItem(st.lists, list.id, { contacts: st.lists.find((l) => l.id === list.id).contacts.map((c) => (c.email === email ? { ...c, mv } : c)) }),
  }))
  const suppress = (email, reason) => update((st) => (st.suppression.some((s) => s.email === email) ? st : {
    ...st, suppression: [...st.suppression, { id: newId('sup'), email, reason, note: `From list ${list.name}`, addedAt: new Date().toISOString() }],
  }))

  return (
    <Modal title={list.name} subtitle={`${num(list.contacts.length)} contacts · ${list.source || ''}`} onClose={onClose} wide>
      <div className="mb-3 flex flex-wrap gap-1.5">
        <Tab on={filter === 'all'} count={list.contacts.length} onClick={() => { setFilter('all'); setShown(PAGE_SIZE) }}>All</Tab>
        {MV_KEYS.map((k) => (
          <Tab key={k} on={filter === k} count={counts[k]} onClick={() => { setFilter(k); setShown(PAGE_SIZE) }}>{MV[k][1]}</Tab>
        ))}
      </div>
      <div className="overflow-hidden rounded-[14px] border border-line">
        <div className="cl-scroll max-h-[50vh] overflow-auto">
          <table className="w-full min-w-[640px] text-left">
            <thead className="sticky top-0 border-b border-line bg-bone">
              <tr className="text-[10px] font-semibold uppercase tracking-wider text-muted">
                <th className="px-3 py-2">Email</th><th className="px-3 py-2">Name / company</th><th className="px-3 py-2">MillionVerifier</th><th className="px-3 py-2 text-right">Suppress</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, shown).map((c) => (
                <tr key={c.email} className={rowClass}>
                  <td className="px-3 py-2 font-mono text-[12px] text-ink">
                    {c.email}
                    {suppressed.has(c.email) && <div className="font-sans text-[10px] text-bad">On the suppression list</div>}
                  </td>
                  <td className="px-3 py-2 text-[12px] text-body">
                    {[c.first_name, c.last_name].filter(Boolean).join(' ') || '—'}
                    {c.company && <div className="text-[11px] text-muted">{c.company}</div>}
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      <MvStatus state={c.mv} />
                      <select value={c.mv} onChange={(e) => setMv(c.email, e.target.value)} aria-label={`MillionVerifier result for ${c.email}`}
                        className="rounded-input border border-ink/20 bg-card px-2 py-1 text-[11px]">
                        {MV_KEYS.map((k) => <option key={k} value={k}>{MV[k][1]}</option>)}
                      </select>
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {!suppressed.has(c.email) && (
                      <select value="" onChange={(e) => e.target.value && suppress(c.email, e.target.value)} aria-label={`Add ${c.email} to the suppression list`}
                        className="rounded-input border border-ink/20 bg-card px-2 py-1 text-[11px]">
                        <option value="">Add as…</option>
                        {SUPPRESSION_REASONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && <p className="px-4 py-6 text-center text-[12px] text-muted">No contacts in this view.</p>}
        </div>
      </div>
      {rows.length > shown && (
        <div className="mt-3 flex items-center justify-between text-[12px] text-muted">
          <span>Showing {num(shown)} of {num(rows.length)}</span>
          <Button variant="small" onClick={() => setShown((n) => n + PAGE_SIZE * 5)}>Show more</Button>
        </div>
      )}
    </Modal>
  )
}

// ---------- suppression ----------

function Suppression({ state, update }) {
  const [email, setEmail] = useState('')
  const [reason, setReason] = useState('bounced')
  const [note, setNote] = useState('')
  const [error, setError] = useState(null)
  const { suppression } = state

  const add = (e) => {
    e.preventDefault()
    const addr = email.trim().toLowerCase()
    if (!isEmail(addr)) return setError('Enter a full email address.')
    if (suppression.some((s) => s.email === addr)) return setError('This address is already on the suppression list.')
    update((st) => ({ ...st, suppression: [{ id: newId('sup'), email: addr, reason, note: note.trim(), addedAt: new Date().toISOString() }, ...st.suppression] }))
    setEmail(''); setNote(''); setError(null)
  }
  const remove = (s) => {
    if (s.reason === 'bounced' && state.rules.stopAfterBounce
      && !confirm(`${s.email} bounced. The rule is that an address is never emailed again after its first bounce. Remove it anyway?`)) return
    update((st) => ({ ...st, suppression: dropItem(st.suppression, s.id) }))
  }

  return (
    <>
      <Card title="Rule">
        <p className="text-[13px] text-body">
          An address is never emailed again after its first bounce. Addresses that reply asking to stop, and anyone marked do not
          contact, are left out of every campaign and every list.
        </p>
      </Card>

      <form onSubmit={add} className="grid gap-3 rounded-[14px] border border-line bg-card p-4 md:grid-cols-[1.4fr_auto_1fr_auto] md:items-end">
        <Field label="Email"><input value={email} onChange={(e) => setEmail(e.target.value)} className={`${inputClass} font-mono`} placeholder="name@example.com" /></Field>
        <Field label="Reason">
          <select value={reason} onChange={(e) => setReason(e.target.value)} className={inputClass}>
            {SUPPRESSION_REASONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Note (optional)"><input value={note} onChange={(e) => setNote(e.target.value)} className={inputClass} /></Field>
        <Button variant="primary" type="submit"><Ban size={14} aria-hidden /> Add</Button>
        {error && <p role="alert" className="text-[12.5px] text-err md:col-span-4">{error}</p>}
      </form>

      <TableCard minWidth={720} head={['Email', 'Reason', 'Note', 'Added', ['Actions', true]]}
        empty={suppression.length === 0 && <Empty icon={Ban} title="No suppressed addresses yet" hint="Bounces and stop replies land here once sending is connected. Add addresses by hand meanwhile." />}>
        {suppression.map((s) => (
          <tr key={s.id} className={rowClass}>
            <td className={`${cellClass} font-mono text-[12px] text-ink`}>{s.email}</td>
            <td className={`${cellClass} text-[12px] text-body`}>{reasonLabel(s.reason)}</td>
            <td className={`${cellClass} text-[12px] text-muted`}>{s.note || '—'}</td>
            <td className={`${cellClass} font-mono text-xs text-body`}>{dateTime(s.addedAt)}</td>
            <td className={cellClass}>
              <div className="flex justify-end"><Button variant="small" className={removeClass} onClick={() => remove(s)}>Remove</Button></div>
            </td>
          </tr>
        ))}
      </TableCard>
    </>
  )
}

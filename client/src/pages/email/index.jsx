import { useEffect } from 'react'
import { useEmailStore, newId } from './store.js'
import Overview from './Overview.jsx'
import Inboxes from './Inboxes.jsx'
import Domains from './Domains.jsx'
import Campaigns from './Campaigns.jsx'
import CampaignWizard from './CampaignWizard.jsx'
import Lists from './Lists.jsx'
import Rules from './Rules.jsx'
import Mailbox from './Mailbox.jsx'
import Results from './Results.jsx'
import { useInstantly } from './instantly.jsx'

// Email Campaigns Tool: routes live under /workspaces/:uuid/email/...
// Inboxes, warm-up, health and domain DNS are LIVE from Instantly (through our server, warm-up only).
// Campaigns, lists and rules are still kept in this browser (store.js) until our own sending system exists.

export default function EmailPages({ uuid, base, path, api, canEdit }) {
  const [state, update] = useEmailStore(uuid)
  const live = useInstantly(api)
  const parts = path.split('/').filter(Boolean).slice(3) // after workspaces/:uuid/email
  const props = { state, update, base, uuid, api, canEdit, live }
  const page = parts[0] || 'overview'

  // Every domain that has an inbox in Instantly is listed on the Domains page (and in the weekly
  // Postmaster check), so spam rates and notes can be kept for it.
  const liveDomains = live.data?.summary?.domains || []
  useEffect(() => {
    const missing = liveDomains.filter((d) => !state.domains.some((x) => x.name === d))
    if (!missing.length) return
    update((st) => ({
      ...st,
      domains: [...st.domains, ...missing.filter((d) => !st.domains.some((x) => x.name === d)).map((name) => ({
        id: newId('dom'), name, spf: 'unknown', dkim: 'unknown', dmarc: 'unknown', spamRate: null, status: 'active', note: '', createdAt: new Date().toISOString(),
      }))],
    }))
  }, [liveDomains.join(','), state.domains.length]) // eslint-disable-line react-hooks/exhaustive-deps

  if (page === 'campaigns' && parts[1]) {
    const id = parts[1] === 'new' ? null : decodeURIComponent(parts[1])
    return <CampaignWizard key={parts[1]} {...props} id={id} />
  }
  if (page === 'mailbox') return <Mailbox {...props} />
  if (page === 'results') return <Results {...props} />
  if (page === 'campaigns') return <Campaigns {...props} />
  if (page === 'inboxes') return <Inboxes {...props} />
  if (page === 'domains') return <Domains {...props} />
  if (page === 'lists') return <Lists {...props} tab={parts[1] === 'suppression' ? 'suppression' : 'lists'} />
  if (page === 'rules') return <Rules {...props} />
  return <Overview {...props} />
}

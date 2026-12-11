import { useEmailStore } from './store.js'
import Overview from './Overview.jsx'
import Inboxes from './Inboxes.jsx'
import Domains from './Domains.jsx'
import Campaigns from './Campaigns.jsx'
import CampaignWizard from './CampaignWizard.jsx'
import Lists from './Lists.jsx'
import Rules from './Rules.jsx'

// Email Campaigns Tool: routes live under /workspaces/:uuid/email/...
// Front end only: state is kept in localStorage per workspace (store.js); nothing is sent.

export default function EmailPages({ uuid, base, path }) {
  const [state, update] = useEmailStore(uuid)
  const parts = path.split('/').filter(Boolean).slice(3) // after workspaces/:uuid/email
  const props = { state, update, base, uuid }
  const page = parts[0] || 'overview'

  if (page === 'campaigns' && parts[1]) {
    const id = parts[1] === 'new' ? null : decodeURIComponent(parts[1])
    return <CampaignWizard key={parts[1]} {...props} id={id} />
  }
  if (page === 'campaigns') return <Campaigns {...props} />
  if (page === 'inboxes') return <Inboxes {...props} />
  if (page === 'domains') return <Domains {...props} />
  if (page === 'lists') return <Lists {...props} tab={parts[1] === 'suppression' ? 'suppression' : 'lists'} />
  if (page === 'rules') return <Rules {...props} />
  return <Overview {...props} />
}

import { BarChart3, Globe, Inbox, LayoutDashboard, ListChecks, Mail, Megaphone, ShieldCheck } from 'lucide-react'

// Sidebar for the Email Campaigns Tool. Routes live under /workspaces/:uuid/email/...

/** Which sidebar item a path belongs to ('email' = Overview). */
export const emailPage = (path) => path.split('/')[4] || 'email'

export function emailNav(base) {
  const root = `${base}/email`
  return [
    { section: 'Email campaigns' },
    { key: 'email', href: root, label: 'Overview', icon: LayoutDashboard },
    { key: 'mailbox', href: `${root}/mailbox`, label: 'Mailbox', icon: Mail },
    { key: 'results', href: `${root}/results`, label: 'Results (opens and clicks)', icon: BarChart3 },
    { key: 'campaigns', href: `${root}/campaigns`, label: 'Campaigns', icon: Megaphone },
    { key: 'inboxes', href: `${root}/inboxes`, label: 'Inboxes', icon: Inbox },
    { key: 'domains', href: `${root}/domains`, label: 'Domains', icon: Globe },
    { key: 'lists', href: `${root}/lists`, label: 'Lists and verification', icon: ListChecks },
    { key: 'rules', href: `${root}/rules`, label: 'Deliverability and rules', icon: ShieldCheck },
  ]
}

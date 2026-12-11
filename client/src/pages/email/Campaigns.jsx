import { Megaphone, Plus } from 'lucide-react'
import { Badge, Button, Empty, Page } from '../../ui.jsx'
import { dateTime, num } from '../../format.js'
import { dropItem, newId } from './store.js'
import { EngineNotice, TableCard } from './shared.jsx'
import { audienceText, cellClass, LAUNCH_BLOCKED, removeClass, rowClass } from './model.js'

export default function Campaigns({ state, update, base }) {
  const { campaigns, lists } = state
  const root = `${base}/email/campaigns`

  const duplicate = (c) => update((st) => ({
    ...st,
    campaigns: [...st.campaigns, { ...structuredClone(c), id: newId('cmp'), name: `${c.name} (copy)`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
  }))
  const remove = (c) => {
    if (!confirm(`Delete the draft "${c.name}"? This can't be undone.`)) return
    update((st) => ({ ...st, campaigns: dropItem(st.campaigns, c.id) }))
  }

  return (
    <Page title="Campaigns" subtitle="A campaign is an audience, a sequence of emails and a sending schedule."
      actions={<Button variant="primary" href={`${root}/new`}><Plus size={15} aria-hidden /> New campaign</Button>}>
      <EngineNotice>Campaigns are saved as drafts. Launching opens once the sending engine is connected.</EngineNotice>

      <TableCard minWidth={860} head={['Campaign', 'Audience', ['Emails', true], 'Status', 'Updated', ['Actions', true]]}
        empty={campaigns.length === 0 && (
          <Empty icon={Megaphone} title="No campaigns yet" hint="Pick an audience from Lead Gen, write the emails and set the schedule. It is saved as a draft."
            action={<Button variant="primary" href={`${root}/new`}>New campaign</Button>} />
        )}>
        {campaigns.map((c) => (
          <tr key={c.id} className={rowClass}>
            <td className={cellClass}>
              <a href={`${root}/${c.id}`} className="text-[13px] font-medium text-ink hover:underline">{c.name || 'Untitled campaign'}</a>
            </td>
            <td className={`${cellClass} text-[12px] text-body`}>{audienceText(c, lists)}</td>
            <td className={`${cellClass} text-right font-mono text-xs`}>{num(c.steps?.length || 0)}</td>
            <td className={cellClass}><Badge tone="neutral">Draft</Badge></td>
            <td className={`${cellClass} font-mono text-xs text-body`}>{dateTime(c.updatedAt)}</td>
            <td className={cellClass}>
              <div className="flex justify-end gap-1.5">
                <Button variant="small" href={`${root}/${c.id}`}>Edit</Button>
                <Button variant="small" onClick={() => duplicate(c)}>Duplicate</Button>
                <span title={LAUNCH_BLOCKED}><Button variant="small" disabled>Launch</Button></span>
                <Button variant="small" className={removeClass} onClick={() => remove(c)}>Delete</Button>
              </div>
            </td>
          </tr>
        ))}
      </TableCard>
    </Page>
  )
}

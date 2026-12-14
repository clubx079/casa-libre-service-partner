import { Loader2 } from 'lucide-react'
import { Badge } from './ui.jsx'

// Every status is written as a word; colour only reinforces it (brand.md §11).

const JOB = {
  queued: ['neutral', 'Queued'],
  running: ['info', 'Running'],
  completed: ['ok', 'Completed'],
  cancelled: ['warn', 'Stopped'],
  interrupted: ['warn', 'Interrupted'],
  failed: ['bad', 'Failed'],
}

export function JobStatus({ status }) {
  const [tone, label] = JOB[status] || JOB.queued
  return (
    <Badge tone={tone}>
      {status === 'running' && <Loader2 size={11} className="cl-spin" aria-hidden />}
      {label}
    </Badge>
  )
}

const EMAIL = {
  verified: ['ok', 'Verified', 'The mail server confirmed this mailbox exists'],
  found: ['ok', 'On website', 'Published on the business website'],
  web: ['ok', 'Published', 'Published on a public web page (link in the lead details)'],
  generic: ['neutral', 'Generic', 'A shared inbox like info@ or contact@'],
  catch_all: ['warn', 'Catch-all', 'The domain accepts every address, so this mailbox could not be confirmed'],
  'catch-all': ['warn', 'Catch-all', 'The domain accepts every address, so this mailbox could not be confirmed'],
  unverified: ['warn', 'Unverified', 'Best guess from the usual email formats; the server gave no answer'],
}

export function EmailStatus({ status }) {
  if (!status) return null
  const [tone, label, title] = EMAIL[status] || ['neutral', status, '']
  return <Badge tone={tone} title={title}>{label}</Badge>
}

export function MatchStatus({ level }) {
  if (!level) return null
  return level === 'high' || level === 'confirmed'
    ? <Badge tone="ok" title="Name and company both match">High match</Badge>
    : <Badge tone="warn" title="Partial match: check the profile before using it">Check match</Badge>
}

// Owner name: confirmed = two independent sources agree (or one official source); otherwise one source only.
export function OwnerConfirmed({ dm }) {
  if (!dm?.name || dm.confirmed == null) return null
  return dm.confirmed
    ? <Badge tone="ok" title={dm.basis || 'Two independent sources name this person'}>Confirmed</Badge>
    : <Badge tone="warn" title={dm.basis || 'Only one source names this person: check before using'}>Not confirmed</Badge>
}

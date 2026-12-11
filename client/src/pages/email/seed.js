// Seed data and defaults for the Email Campaigns Tool. Front end only: everything here is saved in this
// browser (see store.js). Nothing is sent and no outside service is called.

// Ramp for a new inbox: start low, add volume week by week, never above the rules' maximum.
export const RAMP = [
  { stage: 'week1', label: 'Week 1', limit: 10 },
  { stage: 'week2', label: 'Week 2', limit: 15 },
  { stage: 'week3', label: 'Week 3', limit: 20 },
  { stage: 'week4', label: 'Week 4', limit: 30 },
  { stage: 'week5', label: 'Week 5', limit: 40 },
  { stage: 'full', label: 'Full volume', limit: 50 },
]

// The target setup: 9 outreach domains with 3 inboxes each.
export const TARGET = { domains: 9, inboxesPerDomain: 3 }

// Outreach domains must never be Casa-Libre's own domains.
export const isProtectedDomain = (name) => /casa-libre/i.test(name || '')

export const DEFAULT_RULES = {
  startMin: 10, // emails per inbox per day at first
  startMax: 20,
  rampMin: 30, // after the ramp
  rampMax: 50, // never above this
  rotation: true, // inboxes take turns
  stopAfterBounce: true, // an address is never emailed again after its first bounce
  verifyBeforeSend: true, // MillionVerifier on every list
  onlyValid: true, // send only to addresses MillionVerifier marks valid
  postmasterWeekly: true, // Google Postmaster Tools checked weekly
  spamPausePct: 0.1, // pause a domain above this spam rate (percent)
  warmupAlwaysOn: true, // Instantly warm-up stays on permanently
  warmupPlan: 'Instantly Growth (US$47/month)',
  minutesBetweenSends: 6, // gap between two emails from the same inbox
}

export const DEFAULT_SCHEDULE = {
  days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  start: '09:00',
  end: '16:00',
  fallbackTz: 'America/New_York',
}

export const VARIABLES = ['{first_name}', '{last_name}', '{company}', '{city}', '{state}']

export const SAMPLE_LEAD = { first_name: 'Dana', last_name: 'Reyes', company: 'Summit Private Capital', city: 'Austin', state: 'TX' }

const now = () => new Date().toISOString()

export function seedState() {
  const created = now()
  return {
    version: 1,
    inboxes: [
      {
        id: 'inb-camila',
        email: 'camila@casalibreinmuebles.com',
        domain: 'casalibreinmuebles.com',
        provider: 'Google Workspace',
        status: 'signin',
        note: 'Instantly connection blocked: the Workspace admin must mark Instantly as Trusted (Admin console > Security > API controls)',
        warmup: 'pending',
        rampStage: 'week1',
        dailyLimit: 10,
        sentToday: 0,
        bounces: 0,
        lastChecked: null,
        createdAt: created,
      },
    ],
    domains: [
      {
        id: 'dom-casalibreinmuebles',
        name: 'casalibreinmuebles.com',
        spf: 'unknown',
        dkim: 'unknown',
        dmarc: 'unknown',
        spamRate: null, // percent, from Google Postmaster Tools
        status: 'active',
        note: '',
        createdAt: created,
      },
    ],
    campaigns: [],
    lists: [],
    suppression: [],
    checks: [],
    rules: { ...DEFAULT_RULES },
    setup: { postmaster: false }, // checklist steps that can only be ticked by hand
  }
}

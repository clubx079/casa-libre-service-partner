// Loan scale: total recorded loan volume and the average loan, from the loan-record sources (SFR Analytics
// gives "N loans (12 mo), $X"). Newer records keep activity.volume; older ones only have it inside the
// source notes, so those are read too. Returns null when no source gave a dollar amount (never estimated).

/** "$3.09M" -> 3090000; "$850K" -> 850000; null when not a dollar amount. */
export function parseMoney(text) {
  const m = String(text ?? '').match(/\$\s*([\d.,]+)\s*([KMB])?/i);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1));
}

/** 3090000 -> "$3.09M", 182000 -> "$182K". */
export function moneyShort(usd) {
  if (usd == null || !Number.isFinite(usd)) return null;
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (usd >= 1e3) return `$${Math.round(usd / 1e3)}K`;
  return `$${Math.round(usd)}`;
}

const NOTE = /([\d,]+)\s+loans\s*\(12 mo\)(?: nationally)?,\s*(\$[\d.,]+\s*[KMB]?)/i;

/** Every (loans, volume) pair we have for this lender, with where it came from. */
function candidates(l) {
  const out = [];
  const a = l?.activity;
  if (a?.volume && a.loans) out.push({ loans: Number(a.loans), totalUsd: parseMoney(a.volume), scope: a.scope, period: a.period, source: a.source, url: a.url });
  for (const r of a?.byRegion || []) {
    const vol = r.volume ? parseMoney(r.volume) : null;
    const m = !vol && String(r.detail || '').match(NOTE);
    if (vol && r.loans) out.push({ loans: Number(r.loans), totalUsd: vol, scope: r.scope, period: r.period, source: r.source, url: r.url });
    else if (m) out.push({ loans: Number(m[1].replace(/,/g, '')), totalUsd: parseMoney(m[2]), scope: r.scope, period: r.period, source: r.source, url: r.url });
  }
  for (const d of l?.discoveredFrom || []) {
    const m = String(d.detail || '').match(NOTE);
    if (m) out.push({ loans: Number(m[1].replace(/,/g, '')), totalUsd: parseMoney(m[2]), scope: /nationally/i.test(d.detail) ? 'national' : null, period: '12 months', source: d.source, url: d.url });
  }
  return out.filter((c) => c.loans > 0 && c.totalUsd > 0);
}

/**
 * The widest view we have (national beats one state; more loans beats fewer):
 * { loans, totalUsd, avgUsd, total, avg, scope, period, source, url } or null.
 */
export function loanScale(l) {
  const list = candidates(l);
  if (!list.length) return null;
  list.sort((x, y) => (Number(y.scope === 'national') - Number(x.scope === 'national')) || (y.loans - x.loans));
  const best = list[0];
  const avgUsd = Math.round(best.totalUsd / best.loans);
  return { ...best, avgUsd, total: moneyShort(best.totalUsd), avg: moneyShort(avgUsd) };
}

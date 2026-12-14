// Decision makers from the lender's own website: About/Team/Leadership pages only.
// Testimonials, reviews, blog authors and quotes are cut out of the page before reading it, a name
// must sit next to a title, and Claude Haiku double-checks pages where the heuristics are unsure.
import * as cheerio from 'cheerio';
import { extractPeople, pageText } from '../../extract.js';
import { loadLenderSite } from './site.js';
import { checkTeamText } from './llm.js';
import { findStatements } from './statements.js';
import { cleanPersonName, isPersonName, leadershipTitle, sameFullName, normToken, nameParts } from './names.js';

const NOISE_SEL = [
  'script', 'style', 'noscript', 'svg', 'form', 'nav', 'footer', 'blockquote', 'iframe', 'template',
  '[class*="testimonial" i]', '[id*="testimonial" i]', '[class*="review" i]', '[id*="review" i]',
  '[class*="quote" i]', '[class*="blog" i]', '[class*="author" i]', '[class*="comment" i]',
  '[class*="rating" i]', '[class*="news" i]', '[class*="recent-posts" i]', '[class*="client" i]', '[class*="success-stor" i]',
  '[class*="case-stud" i]', '[class*="deal" i]', '[class*="funded" i]', '[class*="cookie" i]',
  // Pop-up boxes (cookie banners, modals); not the links that open a team member's pop-up bio.
  '[class*="popup" i]:not(a)',
].join(',');

/** Strip testimonial/review/blog blocks so only the page's own content remains. Exported for tests. */
export function pruneTeamPage(html) {
  const $ = cheerio.load(html);
  $('script,style,noscript,svg,template,iframe').remove();
  const total = $('body').text().replace(/\s+/g, ' ').length || 1;
  $(NOISE_SEL).each((_, el) => {
    if (/^(html|body|main)$/i.test(el.tagName || '')) return;
    // A wrapper holding most of the page is a layout element ("page blog-layout"), not a testimonial block.
    if ($(el).text().replace(/\s+/g, ' ').length > total * 0.6) return;
    $(el).remove();
  });
  // Header menus hold no people; keep <header> blocks only if they contain a heading with a name (rare).
  $('header').each((_, el) => { if ($(el).find('a').length > 5) $(el).remove(); });
  return $;
}

/** Map a LinkedIn /in/ link on a team page to the person whose card contains it. */
function teamLinkedIns($, people) {
  const out = [];
  $('a[href*="linkedin.com/in/"]').each((_, a) => {
    const href = ($(a).attr('href') || '').split('?')[0].replace(/\/$/, '');
    let el = $(a).parent();
    for (let i = 0; i < 6 && el.length; i++) {
      const t = el.text().replace(/\s+/g, ' ');
      if (t.length > 600) break;
      const hit = people.filter((p) => t.includes(p.name) || t.toLowerCase().includes(p.name.toLowerCase()));
      if (hit.length === 1) { out.push({ name: hit[0].name, url: normalizeLinkedIn(href) }); return; }
      if (hit.length > 1) return;
      el = el.parent();
    }
    // Fall back to the profile slug: /in/jane-doe-123 -> both name parts present.
    const slug = normToken((href.split('/in/')[1] || '').replace(/[-_]\d.*$/, ''));
    const bySlug = people.filter((p) => { const n = nameParts(p.name); return n.last && slug.includes(normToken(n.first)) && slug.includes(normToken(n.last)); });
    if (bySlug.length === 1) out.push({ name: bySlug[0].name, url: normalizeLinkedIn(href) });
  });
  return out;
}

export function normalizeLinkedIn(url) {
  const m = String(url || '').match(/linkedin\.com\/(in|company|school|showcase)\/([^/?#"'\s]+)/i);
  return m ? `https://www.linkedin.com/${m[1].toLowerCase()}/${decodeURIComponent(m[2]).replace(/\/$/, '')}` : null;
}

/**
 * Team cards that extract.js misses: page builders nest the name and the title in separate deep wrappers
 * (Beaver Builder/Elementor "Stephen Hagerman" box followed by a "President" box), and Squarespace keeps
 * them in data-title / data-description attributes. Leadership titles only.
 */
export function builderCards($) {
  const out = [];
  const add = (name, title) => {
    const n = cleanPersonName(name);
    if (isPersonName(n) && leadershipTitle(title) && !out.some((o) => sameFullName(o.name, n))) out.push({ name: n, title: title.trim().slice(0, 80), source: 'team-card' });
  };
  $('[data-title][data-description]').each((_, el) => {
    const desc = cheerio.load(`<x>${$(el).attr('data-description')}</x>`)('x').text().replace(/\s+/g, ' ').trim();
    add($(el).attr('data-title') || '', desc.split(/[.\n]/)[0].slice(0, 80));
  });
  $('body *').each((_, el) => {
    const own = $(el).text().replace(/\s+/g, ' ').trim();
    if (!own || own.length > 60 || $(el).children().length > 2 || !leadershipTitle(own)) return;
    let node = $(el);
    for (let depth = 0; depth < 5 && node.length && !node.is('body'); depth++) {
      const prev = node.prev();
      if (prev.length) {
        const t = prev.text().replace(/\s+/g, ' ').trim();
        if (t && t.length <= 50) add(t, own);
        break;
      }
      node = node.parent();
    }
  });
  return out;
}

const TITLE_WORD = /\b(co-?founder|founder|founded|owner|owns|ceo|chief executive|president|managing (member|partner|principal|director)|principal|co-?fundador[a]?|fundador[a]?|fund[oó]|propietari[oa]|due[ñn][oa]|president[ea]|gerente general|director[a]? general|titular)(?![\p{L}])/iu;

/** Is a leadership word within 60 characters of the name somewhere in the text? */
export function titleNearName(text, name) {
  const t = String(text || '').replace(/\s+/g, ' ');
  let i = t.indexOf(name);
  while (i >= 0) {
    const around = t.slice(Math.max(0, i - 60), i + name.length + 60);
    if (TITLE_WORD.test(around) && !/\b(vice president|vp|vicepresident[ea])\b/i.test(around)) return true;
    i = t.indexOf(name, i + 1);
  }
  return false;
}

/** Heuristic people of one about/team page (pruned). Exported for tests. */
export function heuristicTeamPeople(html) {
  const $ = pruneTeamPage(html);
  const text = pageText($.html());
  const found = extractPeople($, text)
    .map((p) => ({ ...p, name: cleanPersonName(p.name) }))
    .filter((p) => isPersonName(p.name))
    // Free-text hits ("Ari Miller started working here" -> "Founder") need a real title word next to the name.
    .filter((p) => p.source !== 'text' || titleNearName(text, p.name));
  for (const c of builderCards($)) {
    const prev = found.find((p) => sameFullName(p.name, c.name));
    if (!prev) found.push(c);
    else if (prev.source !== 'team-card' && prev.source !== 'json-ld') {
      // Keep a leadership role found in the page text ("co-founded") next to the card title ("Managing Partner").
      const pt = String(prev.title || ''); const ct = String(c.title || '');
      const title = !leadershipTitle(pt) || ct.toLowerCase().includes(pt.toLowerCase()) ? ct
        : pt.toLowerCase().includes(ct.toLowerCase()) ? pt : `${ct} & ${pt}`.slice(0, 80);
      Object.assign(prev, { source: 'team-card', title });
    }
  }
  for (const p of found) p.title = String(p.title || '').replace(/\s*(view|read|full)\s*(bio|more|profile)\b.*$/i, '').replace(/[→»›]+\s*$/, '').trim();
  return { $, text, found };
}

function addPerson(list, person) {
  const prev = list.find((x) => sameFullName(x.name, person.name));
  if (!prev) { list.push(person); return person; }
  const r1 = leadershipTitle(prev.title)?.rank || 0; const r2 = leadershipTitle(person.title)?.rank || 0;
  if (r2 > r1) { prev.title = person.title; }
  if (!prev.linkedin && person.linkedin) prev.linkedin = person.linkedin;
  if (person.method && !String(prev.method).includes(person.method)) prev.method = `${prev.method}+${person.method}`;
  return prev;
}

/**
 * People named on the lender's about/team pages.
 * opts: { fetch, render, llm, offline, site (preloaded loadLenderSite result) }
 * Returns { people: [{ name, title, leader, url, method, linkedin }], site, llmChecked, notes }
 */
export async function findWebsitePeople(lender, opts = {}) {
  const site = opts.site || await loadLenderSite(lender, opts);
  // pages: per team page what was read and what the Claude check did (for the research trail).
  // named: people the team page lists without any title (they only back up a person another source names).
  const res = { people: [], named: [], site, llmChecked: 0, notes: [], pages: [], jsonLd: [] };
  if (!site.home) { res.notes.push(`website: ${site.error || 'not loaded'}`); return res; }
  const company = lender.company || lender.domain || '';

  // Structured data on the home page (founder/employee with jobTitle) is the site's own claim.
  for (const p of extractPeople(cheerio.load(site.home.html), '').filter((x) => x.source === 'json-ld')) {
    const name = cleanPersonName(p.name);
    if (isPersonName(name) && leadershipTitle(p.title)) { addPerson(res.people, { name, title: p.title, url: site.home.url, method: 'json-ld' }); res.jsonLd.push(`${name} (${p.title})`); }
  }

  for (const page of site.team) {
    const { $, text, found } = heuristicTeamPeople(page.html);
    const solid = found.filter((p) => p.source === 'team-card' || p.source === 'json-ld');
    const leadersSolid = solid.filter((p) => leadershipTitle(p.title));
    const unsure = found.filter((p) => p.source !== 'team-card' && p.source !== 'json-ld');
    let accepted = found;
    const info = { url: page.url, llm: 'not needed', dropped: [], llmOnly: [] };
    res.pages.push(info);
    if (!leadersSolid.length || unsure.some((p) => leadershipTitle(p.title))) {
      const checked = await checkTeamText(company, text, { ...opts, kind: lender.kind });
      info.llm = checked ? 'checked' : 'unavailable';
      if (checked) {
        res.llmChecked += 1;
        info.dropped = found.filter((p) => p.source !== 'json-ld' && !checked.some((c) => sameFullName(c.name, p.name))).map((p) => p.name);
        info.llmOnly = checked.filter((c) => !found.some((p) => sameFullName(p.name, c.name))).map((c) => `${c.name} (${c.title})`);
        // Heuristic hits survive only if the checker lists them too; checker-only people are grounded quotes.
        accepted = [
          ...found.filter((p) => p.source === 'json-ld' || checked.some((c) => sameFullName(c.name, p.name))),
          ...checked.filter((c) => !found.some((p) => sameFullName(p.name, c.name))).map((c) => ({ ...c, source: 'llm' })),
        ].map((p) => {
          const c = checked.find((x) => sameFullName(x.name, p.name));
          // Prefer the checker's title when the heuristic one is only a generic label.
          return c && c.title && (leadershipTitle(c.title)?.rank || 0) >= (leadershipTitle(p.title)?.rank || 0) ? { ...p, title: c.title } : p;
        });
      }
    }
    const added = [];
    info.people = accepted.filter((p) => p.title).map((p) => `${p.name} (${String(p.title).slice(0, 60)})`);
    info.leaders = accepted.filter((p) => leadershipTitle(p.title)).length;
    for (const p of accepted) {
      if (!p.title) { if (!res.named.some((x) => sameFullName(x.name, p.name))) res.named.push({ name: p.name, url: page.url }); continue; }
      added.push(addPerson(res.people, { name: p.name, title: String(p.title).slice(0, 80), url: page.url, method: p.source === 'llm' ? 'team-page+llm' : `team-page:${p.source}` }));
    }
    for (const li of teamLinkedIns($, res.people)) {
      const p = res.people.find((x) => x.name === li.name);
      if (p && !p.linkedin) { p.linkedin = li.url; p.linkedinUrl = page.url; }
    }
  }
  // Explicit statements anywhere on the loaded own pages ("By Jason Milliken, CEO of HML Solutions").
  const aliases = [...new Set([company, ...(opts.aliases || [])].filter(Boolean))];
  res.statements = [];
  for (const page of site.all || [site.home]) {
    const text = pageText(pruneTeamPage(page.html).html());
    for (const st of findStatements(text, { aliases, domain: lender.domain, own: true })) {
      res.statements.push({ ...st, url: page.url });
      addPerson(res.people, { name: st.name, title: st.title, url: page.url, method: 'statement', quote: st.quote });
    }
  }
  for (const p of res.people) p.leader = Boolean(leadershipTitle(p.title));
  return res;
}

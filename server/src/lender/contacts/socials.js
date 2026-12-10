// Social profiles linked from the lender's own pages, without share buttons, platform default links,
// theme/builder vendor accounts or template placeholders.
import * as cheerio from 'cheerio';
import { normalizeLinkedIn } from '../people/website.js';

const PLATFORM = {
  instagram: /^(?:https?:)?\/\/(?:www\.)?instagram\.com\/([A-Za-z0-9_.]{2,30})\/?(?:[?#].*)?$/i,
  facebook: /^(?:https?:)?\/\/(?:www\.|m\.|web\.)?(?:facebook|fb)\.com\/((?:pages\/[^/?#]+\/)?[A-Za-z0-9_.-]{2,80}|profile\.php\?id=\d+)\/?(?:[?#].*)?$/i,
  x: /^(?:https?:)?\/\/(?:www\.|mobile\.)?(?:twitter|x)\.com\/([A-Za-z0-9_]{1,15})\/?(?:[?#].*)?$/i,
  youtube: /^(?:https?:)?\/\/(?:www\.|m\.)?youtube\.com\/((?:channel|c|user)\/[A-Za-z0-9_-]{2,}|@[A-Za-z0-9_.-]{2,})\/?(?:[?#].*)?$/i,
  tiktok: /^(?:https?:)?\/\/(?:www\.)?tiktok\.com\/(@[A-Za-z0-9_.]{2,30})\/?(?:[?#].*)?$/i,
};

// Handles that are the platform itself, share/intent endpoints, or website-builder/theme vendors.
const BAD_HANDLE = new Set(('sharer share sharer.php intent home search login signup explore hashtag watch embed plugins dialog tr ' +
  'privacy policy policies terms help about legal settings pages groups events marketplace gaming watchlist profile.php ' +
  'wix wixcom wordpress wordpressdotcom squarespace godaddy elementor weebly shopify hubspot mailchimp duda webflow divi ' +
  'elegantthemes themeforest envato yourpage yourusername username yourhandle yourcompany page company facebook instagram ' +
  'twitter youtube tiktok linkedin x').split(' '));

/** Clean one social URL to a canonical profile URL for its platform; null if it's not a real profile. */
export function cleanSocial(platform, href) {
  const m = String(href || '').trim().match(PLATFORM[platform]);
  if (!m) return null;
  const handle = m[1].replace(/\/$/, '');
  const bare = handle.replace(/^@/, '').replace(/^(channel|c|user)\//, '').toLowerCase();
  if (BAD_HANDLE.has(bare) || BAD_HANDLE.has(handle.toLowerCase())) return null;
  if (platform === 'facebook' && /^(sharer|share|dialog|plugins|tr)\b/i.test(handle)) return null;
  const host = { instagram: 'www.instagram.com', facebook: 'www.facebook.com', x: 'x.com', youtube: 'www.youtube.com', tiktok: 'www.tiktok.com' }[platform];
  return `https://${host}/${handle}`;
}

/**
 * Socials from the lender's pages. Links inside share widgets (addthis/sharethis/"share" blocks) are ignored.
 * Returns { socials: { instagram, facebook, x, youtube, tiktok }, linkedinCompany, linkedinPeople: [url] }
 */
export function collectSocials(pages) {
  const socials = { instagram: null, facebook: null, x: null, youtube: null, tiktok: null };
  const counts = {};
  let linkedinCompany = null;
  const linkedinPeople = [];
  for (const page of pages) {
    const $ = cheerio.load(page.html);
    $('a[href]').each((_, a) => {
      const $a = $(a);
      if ($a.closest('[class*="share" i], [id*="share" i], [class*="addthis" i], [class*="sharethis" i], [class*="addtoany" i], [class*="a2a" i]').length) return;
      const href = ($a.attr('href') || '').trim();
      if (/linkedin\.com\/(company|school|showcase)\//i.test(href)) { linkedinCompany = linkedinCompany || normalizeLinkedIn(href); return; }
      if (/linkedin\.com\/in\//i.test(href)) { const u = normalizeLinkedIn(href); if (u && !linkedinPeople.includes(u)) linkedinPeople.push(u); return; }
      for (const platform of Object.keys(PLATFORM)) {
        const url = cleanSocial(platform, href);
        if (!url) continue;
        counts[platform] = counts[platform] || new Map();
        counts[platform].set(url, (counts[platform].get(url) || 0) + 1);
      }
    });
  }
  // Most-linked profile per platform (a footer link repeats on every page; a blog embed does not).
  for (const [platform, m] of Object.entries(counts)) socials[platform] = [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { socials, linkedinCompany, linkedinPeople };
}

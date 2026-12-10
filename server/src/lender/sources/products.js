// Loan products named in free text -> ENGINE product codes.
export const PRODUCT_PATTERNS = [
  ['dscr', /\bdscr\b|debt[- ]service[- ]coverage/i],
  ['fix_flip', /fix[- ]?(?:and|&|n|'n'|-n-)?[- ]?flip|\bflips?\b|\brehab loans?\b|fix\s*&\s*flip/i],
  ['bridge', /\bbridge\b/i],
  ['construction', /ground[- ]up|new construction|construction loans?|construction financing|\bconstruction\b/i],
  ['hard_money', /hard[- ]money/i],
  ['rental', /\brental (?:loans?|properties|property|portfolio)|buy[- ](?:and|&)[- ]hold|\bbrrrr\b|long[- ]term rental|rental financing/i],
  ['commercial', /\bcommercial (?:real estate|loans?|properties|property|bridge|lending)|\bmulti-?family\b|mixed[- ]use|\bcre\b/i],
];

export function productsFromText(text) {
  const t = String(text || '');
  return PRODUCT_PATTERNS.filter(([, re]) => re.test(t)).map(([p]) => p);
}

/** Directory category labels (BiggerPockets knowsAbout, AAPL categories, FlipperForce tags) -> products. */
export function productsFromLabels(labels) {
  return productsFromText((labels || []).join(' | '));
}

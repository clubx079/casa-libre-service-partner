// Decision maker fallback: one directory contact who is also on the lender's own site = "Main contact".
import { describe, it, expect } from 'vitest';
import { chooseDecisionMaker } from '../../src/lender/people/index.js';

const lender = (people) => ({ company: 'Flippin Loan', domain: 'flippinloan.com', people });
const src = (source, detail = null) => ({ source, url: `https://${source}.test/`, detail });

describe('main contact fallback', () => {
  it('picks the directory contact the website also names, as Main contact (not confirmed)', () => {
    const { dm } = chooseDecisionMaker(lender([
      { name: 'Jonathan Hayes', sources: [src('reiclub', 'business contact on the vendor list'), src('website')] },
      { name: 'Chris McCarty', sources: [src('website')] },
    ]));
    expect(dm).toMatchObject({ name: 'Jonathan Hayes', title: 'Main contact', role: 'main contact', confirmed: false });
    expect(dm.basis).toMatch(/reiclub/);
  });

  it('leaves it blank when only one of the two sources names the person', () => {
    expect(chooseDecisionMaker(lender([{ name: 'Jonathan Hayes', sources: [src('reiclub')] }])).dm).toBeNull();
    expect(chooseDecisionMaker(lender([{ name: 'Chris McCarty', sources: [src('website')] }])).dm).toBeNull();
  });

  it('leaves it blank when two directory contacts are both on the site', () => {
    const r = chooseDecisionMaker(lender([
      { name: 'Jonathan Hayes', sources: [src('reiclub'), src('website')] },
      { name: 'Margaret Reed', sources: [src('aapl'), src('website')] },
    ]));
    expect(r.dm).toBeNull();
    expect(r.why).toMatch(/2 directory contacts/);
  });

  it('a leadership title still wins over a main contact', () => {
    const { dm } = chooseDecisionMaker(lender([
      { name: 'Jonathan Hayes', sources: [src('reiclub'), src('website')] },
      { name: 'Anie Moulton', sources: [src('website', 'Founder & CEO')] },
    ]));
    expect(dm).toMatchObject({ name: 'Anie Moulton' });
    expect(dm.role).toBeUndefined();
  });
});

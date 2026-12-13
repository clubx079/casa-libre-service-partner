import { describe, it, expect } from 'vitest';
import { metaAdLibraryUrl, CSV_COLUMNS } from '../../src/lender/export.js';

describe('Meta Pixel + Ad Library link', () => {
  it('builds an active-US Ad Library search without the legal suffix', () => {
    expect(metaAdLibraryUrl('Bay Private Capital LLC')).toBe('https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&search_type=keyword_unordered&q=Bay%20Private%20Capital');
    expect(metaAdLibraryUrl('')).toBeNull();
  });
});

describe('CSV meta columns', () => {
  const col = (name) => CSV_COLUMNS.find(([n]) => n === name)[1];
  it('meta_pixel is yes / no from the tag scan, blank when not scanned', () => {
    expect(col('meta_pixel')({ signals: { tags: { metaPixel: '123456789' } } })).toBe('yes');
    expect(col('meta_pixel')({ signals: { tags: { metaPixel: false } } })).toBe('no');
    expect(col('meta_pixel')({ signals: {} })).toBeNull();
    expect(col('meta_ad_library_url')({ company: 'Acme Lending Inc' })).toMatch(/q=Acme%20Lending$/);
  });
});

describe('list column meta_pixel', async () => {
  const { metaPixelText, toLeadRow } = await import('../../src/lender/leadDb.js');
  it('is yes / no from the tag scan and null when not scanned', () => {
    expect(metaPixelText({ signals: { tags: { metaPixel: '1234567890' } } })).toBe('yes');
    expect(metaPixelText({ signals: { tags: { metaPixel: false } } })).toBe('no');
    expect(metaPixelText({ signals: {} })).toBeNull();
    expect(toLeadRow({ id: 'x.com', company: 'X', signals: { tags: { metaPixel: true } } }, { workspaceUuid: 'w' }).meta_pixel).toBe('yes');
  });
});

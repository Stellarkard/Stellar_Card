import { describe, it, expect } from 'vitest';
import { offlineBannerMessage } from './OfflineBanner';

describe('offlineBannerMessage (#854)', () => {
  it('shows nothing while online and never disconnected', () => {
    expect(offlineBannerMessage(true, false)).toBeNull();
  });

  it('warns while offline', () => {
    expect(offlineBannerMessage(false, false)).toContain('You are offline');
    expect(offlineBannerMessage(false, true)).toContain('You are offline');
  });

  it('confirms reconnection after being offline', () => {
    expect(offlineBannerMessage(true, true)).toBe('You are back online.');
  });
});

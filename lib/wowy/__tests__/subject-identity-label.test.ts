import { describe, expect, it } from 'vitest';
import { formatWowySubjectIdentityLine } from '../subject-identity-label';

describe('formatWowySubjectIdentityLine', () => {
  it('labels the selected historical stint without implying current roster', () => {
    expect(
      formatWowySubjectIdentityLine({
        position: 'F',
        selectedStintAbbreviation: 'MIA',
      })
    ).toBe('F · Stint MIA');
  });

  it('omits team when no stint is selected', () => {
    expect(
      formatWowySubjectIdentityLine({
        position: 'F',
        selectedStintAbbreviation: null,
      })
    ).toBe('F');
  });

  it('covers a traded-player style stint change on the same subject', () => {
    expect(
      formatWowySubjectIdentityLine({
        position: 'F',
        selectedStintAbbreviation: 'MIL',
      })
    ).toBe('F · Stint MIL');
    expect(
      formatWowySubjectIdentityLine({
        position: 'F',
        selectedStintAbbreviation: 'MIA',
      })
    ).toBe('F · Stint MIA');
  });
});

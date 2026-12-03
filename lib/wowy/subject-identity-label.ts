/**
 * WOWY header identity copy.
 * The selected game-log stint is not assumed to equal a current roster team.
 */

export function formatWowySubjectIdentityLine(args: {
  position: string | null | undefined;
  selectedStintAbbreviation: string | null | undefined;
}): string {
  const role = args.position?.trim() || 'Player';
  const stint = args.selectedStintAbbreviation?.trim();
  if (!stint) return role;
  return `${role} · Stint ${stint}`;
}

import type { FeatureKey } from '@musiclatte/contracts';
import { musicSections, type SectionName } from '../../app/screens';
import { SectionNav } from '../../design/components/SectionNav';
import { messages, type Locale } from '../../i18n';

/** The features this account can use now; each section appears with the feature it needs. */
export type MusicSectionAvailability = readonly FeatureKey[];

export function MusicSectionNav({
  base,
  locale,
  current,
  available,
}: {
  base: string;
  locale: Locale;
  current: SectionName;
  available: MusicSectionAvailability;
}) {
  const copy = messages[locale];
  return (
    <SectionNav
      label={copy['music.title']}
      variant="tabs"
      items={musicSections(available).map(({ name, label, path }) => ({
        label: copy[label],
        href: `${base}${path}`,
        current: current === name,
      }))}
    />
  );
}

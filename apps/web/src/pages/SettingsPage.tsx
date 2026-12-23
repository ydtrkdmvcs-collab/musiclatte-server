import { PlaybackQualityPanel } from './settings/PlaybackQualityPanel';
import type { PlaybackPreference } from '../player/use-playback-quality';
import { AccessTokensPanel } from './settings/AccessTokensPanel';
import { ScanSettingsPanel } from './settings/ScanSettingsPanel';
import { EngineStatusPanel } from './settings/EngineStatusPanel';
import type { SessionState } from '../auth/session-store';
import { messages, type Locale } from '../i18n';
import styles from '../app/Shell.module.css';
export function SettingsPage({
  accountScope,
  playbackQuality,
  state,
  locale,
  fetcher,
  apiOrigin,
  onRetryCapabilities,
}: {
  /** Panels hold drafts and one-time values, so they live exactly as long as the account does. */
  accountScope: string;
  playbackQuality?: { enabled: boolean; preference: PlaybackPreference };
  state: SessionState;
  locale: Locale;
  fetcher: typeof fetch;
  apiOrigin: string;
  onRetryCapabilities: () => void;
}) {
  const copy = messages[locale];
  const feature = state.capabilities?.features['engine.manage'];
  const manager =
    feature?.supported === true &&
    feature.permission === 'allowed' &&
    ['available', 'temporarily_unavailable'].includes(feature.availability);
  return (
    <div className={styles.settings}>
      <header className={styles.pageHeading}>
        <h1 tabIndex={-1} data-page-heading>
          {copy['shell.settings']}
        </h1>
        <p>{copy['settings.description']}</p>
      </header>
      {playbackQuality && <PlaybackQualityPanel locale={locale} {...playbackQuality} />}
      {state.session &&
        state.capabilities?.features['library.scan']?.permission === 'allowed' &&
        state.capabilities.features['library.scan']?.supported === true && (
          <ScanSettingsPanel
            key={accountScope}
            locale={locale}
            fetcher={fetcher}
            apiOrigin={apiOrigin}
            csrfToken={state.session.csrfToken}
            onRetryCapabilities={onRetryCapabilities}
          />
        )}
      {state.session &&
        !state.busy &&
        state.capabilities?.features['automation.tokens']?.supported === true &&
        // The server reports an unknown permission during an outage; only a refusal closes the panel.
        (state.capabilities.features['automation.tokens']?.permission !== 'denied' ? (
          <AccessTokensPanel
            key={accountScope}
            locale={locale}
            fetcher={fetcher}
            apiOrigin={apiOrigin}
            csrfToken={state.session.csrfToken}
            unavailable={
              state.capabilities.features['automation.tokens']?.availability !== 'available'
            }
            metadataCapability={state.capabilities.features['metadata.write']}
            organizationCapability={state.capabilities.features['metadata.organization']}
            onRetryCapabilities={onRetryCapabilities}
          />
        ) : (
          <section className={styles.section}>
            <h2>{copy['tokens.title']}</h2>
            <p>{copy['tokens.denied']}</p>
          </section>
        ))}
      {manager && state.session && (
        <EngineStatusPanel
          key={accountScope}
          locale={locale}
          fetcher={fetcher}
          apiOrigin={apiOrigin}
          csrfToken={state.session.csrfToken}
          unavailable={feature?.availability === 'temporarily_unavailable'}
          onRetryCapabilities={onRetryCapabilities}
        />
      )}
    </div>
  );
}

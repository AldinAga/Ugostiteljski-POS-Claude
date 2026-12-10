import { useSettingsStore } from '@/stores/settingsStore';
import { useFullscreen } from '@/hooks/useFullscreen';
import { servedByGateway } from '@/utils/gatewayMode';
import styles from './Settings.module.css';

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      className={`${styles.toggle} ${checked ? styles.toggleOn : ''}`}
      onClick={() => onChange(!checked)}
      aria-pressed={checked}
      role="switch"
      aria-checked={checked}
    >
      <span className={styles.toggleLabel}>{label}</span>
      <span className={styles.toggleTrack}>
        <span className={styles.toggleThumb} />
      </span>
    </button>
  );
}

function SettingCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className={styles.card}>
      <h2 className={styles.cardTitle}>{title}</h2>
      <div className={styles.cardBody}>{children}</div>
    </div>
  );
}

export function Settings() {
  const settings = useSettingsStore();
  const { isFullscreen, toggleFullscreen } = useFullscreen();

  return (
    <div className={styles.settings}>
      <h1 className={styles.title}>Podešavanja</h1>

      <SettingCard title="Izgled">
        <Toggle
          label="Veliki fontovi"
          checked={settings.largeFonts}
          onChange={(v) => settings.set({ largeFonts: v })}
        />
        <Toggle
          label="Visok kontrast"
          checked={settings.highContrast}
          onChange={(v) => settings.set({ highContrast: v })}
        />
      </SettingCard>

      <SettingCard title="Zaslon">
        <Toggle
          label="Auto-fullscreen na ulazak u stanicu"
          checked={settings.fullscreen}
          onChange={(v) => settings.set({ fullscreen: v })}
        />
        <button
          type="button"
          className={styles.fullscreenBtn}
          onClick={() => void toggleFullscreen()}
        >
          {isFullscreen ? 'Izađi iz fullscreen-a' : 'Uključi fullscreen'}
        </button>
      </SettingCard>

      <SettingCard title="Obavijesti">
        <Toggle
          label="Zvučni signal za nove porudžbine"
          checked={settings.soundEnabled}
          onChange={(v) => settings.set({ soundEnabled: v })}
        />
      </SettingCard>

      <SettingCard title="Osvježavanje">
        <label className={styles.fieldLabel} htmlFor="refreshInterval">
          Interval automatskog osvježavanja (ms)
        </label>
        <input
          id="refreshInterval"
          type="number"
          min={1000}
          step={1000}
          value={settings.autoRefreshInterval}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (v >= 1000) settings.set({ autoRefreshInterval: v });
          }}
          className={styles.numberInput}
        />
      </SettingCard>

      {/* Behind the gateway the location is who this screen is (from its code), not a setting. */}
      {!servedByGateway() && (
        <SettingCard title="Lokacija">
          <label className={styles.fieldLabel} htmlFor="locationId">
            ID lokacije
          </label>
          <input
            id="locationId"
            type="text"
            value={settings.locationId}
            placeholder="00000000-0000-0000-0000-000000000000"
            onChange={(e) => settings.set({ locationId: e.target.value.trim() })}
            className={styles.textInput}
          />
          <p className={styles.hint}>
            Potreban za /kds/board i /kds/stations. Može se postaviti i preko{' '}
            <code>VITE_KDS_LOCATION_ID</code>.
          </p>
        </SettingCard>
      )}

      <button type="button" className={styles.resetBtn} onClick={() => settings.reset()}>
        Vrati na podrazumijevane
      </button>
    </div>
  );
}

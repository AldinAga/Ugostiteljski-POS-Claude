import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Logo, TouchButton } from '@/components';
import { DemoChip } from '@/components/DemoChip';
import {
  fiscalProfileErrorMessage,
  isFiscalProfileConflict,
  parseStornoThreshold,
  readFiscalProfiles,
  saveFiscalProfile,
  saveFiscalProfileThreshold,
  validateFiscalProfileForm,
  type FiscalComplianceMode,
  type FiscalProfile,
  type FiscalProfileField,
  type FiscalProfileForm,
} from '@/services/fiscal';
import { formatMinor } from '@/utils/money';
import { useCartStore } from '@/stores';

const EMPTY: FiscalProfileForm = {
  provider: 'http',
  baseUrl: '',
  apiKeyRef: '',
  pfrType: 'LPFR',
  tin: '',
  businessName: '',
  mode: 'required',
  stornoThreshold: '',
};

const MODE_LABELS: Record<FiscalComplianceMode, string> = {
  required: 'Obveznik: svaki račun mora na PFR',
  optional: 'Nije obveznik: fiskalizacija nije obavezna',
  disabled: 'Isključeno (ne preporučuje se)',
};

function profileForm(profile: FiscalProfile | null): FiscalProfileForm {
  if (!profile) return EMPTY;
  return {
    provider: profile.provider === 'http' ? 'http' : 'mock',
    baseUrl: profile.base_url ?? '',
    apiKeyRef: profile.api_key_ref ?? '',
    pfrType: profile.pfr_type === 'VPFR' ? 'VPFR' : 'LPFR',
    tin: profile.tin ?? '',
    businessName: profile.business_name ?? '',
    mode: profile.fiscal_compliance_mode,
    stornoThreshold: '',
  };
}

/**
 * "Fiskalni profil": the manager enters the PFR device address, its type, the PIB and the business
 * name, and the NAME of the environment variable that holds the device key (the key itself is set
 * on the gateway computer and never typed here). Saving needs a manager's PIN login; the gateway
 * decides who may. Leaving "obveznik" is a legal step, so it asks first.
 */
export function FiscalProfilePage() {
  const navigate = useNavigate();
  const [cartLocationId, setCartLocationId] = useState<string | null>(
    () => useCartStore.getState().locationId
  );
  const [form, setForm] = useState<FiscalProfileForm>(EMPTY);
  const [profile, setProfile] = useState<FiscalProfile | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<FiscalProfileField, string>>>({});
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    kind: 'ok' | 'error' | 'conflict';
    text: string;
  } | null>(null);
  const inFlight = useRef(false);
  const conflict = message?.kind === 'conflict';
  // The gateway loads the paired location's profile. The cart's location is only for creation.
  const locationId = profile?.location_id ?? cartLocationId;
  const thresholdMinor = profile?.storno_approval_threshold_minor ?? null;

  useEffect(() => {
    if (cartLocationId) return;
    useCartStore
      .getState()
      .resolveLocationId()
      .then(setCartLocationId)
      .catch(() => {});
  }, [cartLocationId]);

  const load = useCallback(async () => {
    const view = await readFiscalProfiles();
    if (!view) {
      setLoadFailed(true);
      return;
    }
    setLoadFailed(false);
    setLoaded(true);
    setErrors({});
    setProfile(view.profile);
    setForm(profileForm(view.profile));
    setMessage((current) => (current?.kind === 'conflict' ? null : current));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const set = <K extends keyof FiscalProfileForm>(key: K, value: FiscalProfileForm[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setConfirming(false);
    setMessage((current) => (current?.kind === 'conflict' ? current : null));
  };

  const threshold = parseStornoThreshold(form.stornoThreshold);
  const original = profileForm(profile);
  const thresholdOnly =
    profile !== null &&
    threshold !== undefined &&
    (Object.keys(original) as Array<keyof FiscalProfileForm>).every(
      (key) => key === 'stornoThreshold' || form[key] === original[key]
    );

  function submit() {
    if (confirming || conflict || inFlight.current || !locationId) return;
    const found = validateFiscalProfileForm(form, { thresholdOnly });
    setErrors(found);
    if (Object.keys(found).length > 0) {
      setMessage({ kind: 'error', text: 'Ispravite označena polja pa sačuvajte ponovo.' });
      return;
    }
    if (form.mode !== 'required' || form.provider === 'mock') {
      setConfirming(true);
      return;
    }
    void save();
  }

  async function save() {
    if (inFlight.current || !locationId || conflict) return;
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const saved =
        thresholdOnly && profile && typeof threshold === 'number'
          ? await saveFiscalProfileThreshold(profile, locationId, threshold)
          : await saveFiscalProfile(profile?.id ?? `pfr-${locationId}`, locationId, form, profile);
      setProfile(saved);
      setConfirming(false);
      setMessage({ kind: 'ok', text: 'Fiskalni profil je sačuvan.' });
      await load();
    } catch (e) {
      setConfirming(false);
      setMessage({
        kind: isFiscalProfileConflict(e) ? 'conflict' : 'error',
        text: fiscalProfileErrorMessage(e),
      });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const field = (
    key: FiscalProfileField,
    label: string,
    input: ReactNode,
    hint?: string
  ): ReactNode => (
    <label className="form-field" key={key}>
      <span>{label}</span>
      {input}
      {hint && <small>{hint}</small>}
      {errors[key] && <span role="alert">{errors[key]}</span>}
    </label>
  );

  const http = form.provider === 'http';

  return (
    <div className="pos-screen">
      <header className="pos-header">
        <div className="pos-header-brand">
          <button
            type="button"
            className="back-button"
            onClick={() => navigate('/tables')}
            aria-label="Nazad na izbor stola"
          >
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M15 6l-6 6 6 6"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <Logo wordmark={false} />
          <h1>
            <span className="gradient-heading">Fiskalni profil</span>
          </h1>
          <DemoChip />
        </div>
      </header>
      <div className="pos-scroll">
        {loadFailed && (
          <div className="banner banner--warning" role="alert">
            Fiskalni profil se trenutno ne može pročitati. Proverite vezu sa gateway-om.{' '}
            <TouchButton variant="secondary" size="sm" onClick={() => void load()}>
              Pokušaj ponovo
            </TouchButton>
          </div>
        )}
        {message && (
          <div
            className={message.kind === 'ok' ? 'banner banner--info' : 'banner banner--warning'}
            role={message.kind === 'ok' ? 'status' : 'alert'}
          >
            {message.text}
            {conflict && (
              <TouchButton type="button" variant="secondary" size="sm" onClick={() => void load()}>
                Učitaj ponovo
              </TouchButton>
            )}
          </div>
        )}
        {loaded && (
          <form
            aria-label="Fiskalni profil"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <p>
              Ključ uređaja se ovde NE upisuje. Postavite ga na računaru gateway-a kao promenljivu
              okruženja, a ovde upišite samo njeno ime.
            </p>
            <label className="form-field">
              <span>Provajder</span>
              <select
                value={form.provider}
                onChange={(e) => set('provider', e.target.value === 'http' ? 'http' : 'mock')}
              >
                <option value="http">Pravi PFR uređaj</option>
                <option value="mock">Probni (mock), ne izdaje prave račune</option>
              </select>
            </label>
            {http && (
              <>
                <label className="form-field">
                  <span>Tip PFR-a</span>
                  <select
                    value={form.pfrType}
                    onChange={(e) => set('pfrType', e.target.value === 'VPFR' ? 'VPFR' : 'LPFR')}
                  >
                    <option value="LPFR">LPFR (lokalni)</option>
                    <option value="VPFR">VPFR (virtuelni)</option>
                  </select>
                </label>
                {field(
                  'baseUrl',
                  'Adresa uređaja',
                  <input
                    type="text"
                    inputMode="url"
                    autoComplete="off"
                    value={form.baseUrl}
                    onChange={(e) => set('baseUrl', e.target.value)}
                    placeholder="http://192.168.1.50:8888"
                  />
                )}
                {field(
                  'apiKeyRef',
                  'Ime promenljive sa ključem (ne sam ključ)',
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={form.apiKeyRef}
                    onChange={(e) => set('apiKeyRef', e.target.value)}
                    placeholder="FISCAL_PFR_API_KEY"
                  />
                )}
                {field(
                  'tin',
                  'PIB',
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={form.tin}
                    onChange={(e) => set('tin', e.target.value)}
                  />
                )}
                {field(
                  'businessName',
                  'Poslovno ime (kako stoji na računu)',
                  <input
                    type="text"
                    autoComplete="off"
                    value={form.businessName}
                    onChange={(e) => set('businessName', e.target.value)}
                  />
                )}
              </>
            )}
            <label className="form-field">
              <span>Status lokala</span>
              <select
                value={form.mode}
                onChange={(e) => set('mode', e.target.value as FiscalComplianceMode)}
              >
                {(['required', 'optional'] as const).map((m) => (
                  <option key={m} value={m}>
                    {MODE_LABELS[m]}
                  </option>
                ))}
                {form.mode === 'disabled' && (
                  <option value="disabled">{MODE_LABELS.disabled}</option>
                )}
              </select>
            </label>
            {field(
              'stornoThreshold',
              'Storno iznad iznosa traži supervizora (din)',
              <input
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={form.stornoThreshold}
                onChange={(e) => set('stornoThreshold', e.target.value)}
                placeholder={
                  thresholdMinor === null ? 'ostaje kako jeste' : formatMinor(thresholdMinor, 'RSD')
                }
              />,
              'Prazno ostavlja trenutnu vrednost. 0 znači da svaki storno traži supervizora.'
            )}
            {confirming && (
              <div
                role="alertdialog"
                aria-label="Potvrda izmene fiskalnog profila"
                className="banner banner--warning"
              >
                {form.provider === 'mock' && (
                  <p>
                    Probni (mock) provajder ne izdaje prave fiskalne račune. Na računaru gateway-a
                    koji nije u produkcionom režimu (FISCAL_PRODUCTION) prodaje se zatvaraju sa
                    probnom oznakom MOCK- kao da su uspele. Uključite ga samo za probu, nikad u
                    pravom lokalu.
                  </p>
                )}
                {form.mode !== 'required' && (
                  <p>
                    Lokal je označen kao da nije obveznik fiskalizacije: račun se može zatvoriti bez
                    fiskalnog računa, a neuspeo fiskalni račun ne blokira naplatu. Ovo radite samo
                    ako lokal zaista nije obveznik.
                  </p>
                )}
                <TouchButton
                  type="button"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void save()}
                >
                  {busy ? 'Čuvanje…' : 'Da, sačuvaj'}
                </TouchButton>{' '}
                <TouchButton
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setConfirming(false)}
                >
                  Odustani
                </TouchButton>
              </div>
            )}
            {!confirming && (
              <TouchButton
                type="submit"
                variant="primary"
                disabled={busy || !locationId || conflict}
              >
                {busy ? 'Čuvanje…' : 'Sačuvaj profil'}
              </TouchButton>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

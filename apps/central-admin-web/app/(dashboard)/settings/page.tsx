'use client';

import { FormEvent, useRef, useState } from 'react';
import { Image as ImageIcon, Images, Moon, ShieldAlert, Sun, Trash2, Youtube } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { useTheme } from '@/components/ThemeProvider';
import { cn } from '@/lib/utils';
import {
  type LoginBackgroundMode,
  useLoginBackground,
  useRemoveLoginBackgroundImage,
  useTurnstileConfig,
  useUpdateLoginBackground,
  useUpdateTurnstileConfig,
  useUploadLoginBackgroundImage,
} from '@/hooks/useApi';

export default function SettingsPage() {
  const { user } = useAuthStore();
  const { theme, setTheme } = useTheme();

  return (
    <div className="space-y-8 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold admin-heading">Postavke</h1>
        <p className="text-gray-500 dark:text-gray-400">
          Upravljanje vašim računom i preferencijama
        </p>
      </div>

      {/* Profile */}
      <div className="admin-card p-6">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Profil</h2>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Ime
            </label>
            <input
              type="text"
              value={user?.name ?? ''}
              className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500"
              disabled
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Email
            </label>
            <input
              type="email"
              value={user?.email ?? ''}
              className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500"
              disabled
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Uloga
            </label>
            <input
              type="text"
              value={user?.role?.replace(/_/g, ' ') ?? ''}
              className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500"
              disabled
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Razina pristupa
            </label>
            <input
              type="text"
              value={
                user?.role === 'super_admin' ? 'Puni administratorski pristup' : 'Support pristup'
              }
              className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500"
              disabled
            />
          </div>
        </div>
      </div>

      {/* Appearance */}
      <div className="admin-card p-6">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Izgled</h2>
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
              Tema
            </label>
            <div className="flex gap-4">
              {(['light', 'dark'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTheme(t)}
                  className={`flex-1 p-4 rounded-lg border-2 transition-colors flex items-center gap-3 ${
                    theme === t
                      ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20'
                      : 'border-gray-200 dark:border-gray-600 hover:border-gray-300 dark:hover:border-gray-500'
                  }`}
                >
                  {t === 'light' ? (
                    <Sun className="w-6 h-6 text-amber-500" />
                  ) : (
                    <Moon className="w-6 h-6 text-indigo-400" />
                  )}
                  <div>
                    <p className="font-medium text-gray-900 dark:text-white capitalize">{t}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {t === 'light' ? 'Svjetla tema' : 'Tamna tema'}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <LoginBackgroundSection />

      <TurnstileSecuritySection />

      {/* API Info */}
      <div className="admin-card p-6">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">API konekcija</h2>
        <div className="space-y-2 text-sm">
          <div className="flex justify-between text-gray-600 dark:text-gray-300">
            <span>API URL</span>
            <span className="font-mono text-gray-900 dark:text-white">/api/backend</span>
          </div>
          <div className="flex justify-between text-gray-600 dark:text-gray-300">
            <span>Mock API</span>
            <span className="font-mono text-gray-900 dark:text-white">
              {process.env.NEXT_PUBLIC_USE_MOCK_API !== 'false'
                ? 'Uključen (fixtures)'
                : 'Isključen (pravi API)'}
            </span>
          </div>
        </div>
      </div>

      {/* Feature flags */}
      <div className="admin-card p-6">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">Feature flags</h2>
        <div className="space-y-3">
          {(['ENABLE_TENANT_MANAGEMENT', 'ENABLE_ANALYTICS', 'ENABLE_BILLING'] as const).map(
            (flag) => (
              <div key={flag} className="flex items-center justify-between">
                <span className="text-sm text-gray-600 dark:text-gray-300">{flag}</span>
                <span
                  className={cn(
                    'px-2 py-1 text-xs rounded-full',
                    process.env[`NEXT_PUBLIC_${flag}`] !== 'false'
                      ? 'bg-green-100 text-green-800'
                      : 'bg-gray-100 text-gray-700'
                  )}
                >
                  {process.env[`NEXT_PUBLIC_${flag}`] !== 'false' ? 'ON' : 'OFF'}
                </span>
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Login pozadina (admin-web + central-admin-web login ekran)
// ---------------------------------------------------------------------------

const MODE_OPTIONS: { key: LoginBackgroundMode; label: string; icon: typeof ImageIcon }[] = [
  { key: 'image', label: 'Jedna slika', icon: ImageIcon },
  { key: 'slideshow', label: 'Više slika (slideshow)', icon: Images },
  { key: 'youtube', label: 'YouTube video (autoplay)', icon: Youtube },
];

function LoginBackgroundSection() {
  const { data: config, isLoading } = useLoginBackground();
  const updateBackground = useUpdateLoginBackground();
  const uploadImage = useUploadLoginBackgroundImage();
  const removeImage = useRemoveLoginBackgroundImage();

  const [mode, setMode] = useState<LoginBackgroundMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeMode = mode ?? config?.mode ?? 'image';
  const images = config?.images ?? [];

  async function changeMode(next: LoginBackgroundMode) {
    setMode(next);
    setError(null);
    setSaved(false);
    try {
      await updateBackground.mutateAsync({ mode: next });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    }
  }

  async function handleFilesSelected(files: FileList | null) {
    if (!files || files.length === 0) return;
    setError(null);
    try {
      // "Jedna slika" mode replaces rather than accumulates -- clear whatever was there
      // before adding the new one, or a second upload here would silently do nothing
      // visible (the login screen only ever shows images[0]).
      if (activeMode === 'image') {
        for (const url of images) await removeImage.mutateAsync(url);
      }
      for (const file of Array.from(files)) {
        await uploadImage.mutateAsync(file);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Otpremanje slike nije uspjelo.');
    }
  }

  async function handleRemoveImage(url: string) {
    if (!confirm('Ukloniti ovu sliku iz login pozadine?')) return;
    setError(null);
    try {
      await removeImage.mutateAsync(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Uklanjanje nije uspjelo.');
    }
  }

  async function handleYoutubeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSaved(false);
    const form = new FormData(event.currentTarget);
    const raw = String(form.get('youtubeVideoId') ?? '').trim();
    // Accept either a bare video id or a full URL (youtube.com/watch?v=, youtu.be/, /embed/).
    const match = raw.match(/(?:v=|youtu\.be\/|embed\/)([A-Za-z0-9_-]{6,})/);
    const videoId = match ? match[1] : raw;
    if (!videoId) {
      setError('Unesite YouTube video ID ili link.');
      return;
    }
    const startSeconds = Number(form.get('youtubeStartSeconds') ?? 0) || 0;
    const endRaw = String(form.get('youtubeEndSeconds') ?? '').trim();
    const endSeconds = endRaw ? Number(endRaw) : undefined;
    if (endSeconds !== undefined && endSeconds <= startSeconds) {
      setError('Vrijeme kraja mora biti veće od vremena početka.');
      return;
    }
    try {
      await updateBackground.mutateAsync({
        mode: 'youtube',
        youtubeVideoId: videoId,
        youtubeStartSeconds: startSeconds,
        youtubeEndSeconds: endSeconds,
        youtubeLoop: form.get('youtubeLoop') === 'on',
        youtubeControls: form.get('youtubeControls') === 'on',
        youtubeMuted: form.get('youtubeMuted') === 'on',
        youtubeAutoplay: form.get('youtubeAutoplay') === 'on',
      });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    }
  }

  return (
    <div className="admin-card p-6">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-1">Login pozadina</h2>
      <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
        Pozadina koja se prikazuje na ekranu za prijavu u admin-web i central-admin-web (prije
        prijave, ista za sve). Bira se između jedne slike, slideshow-a od više slika, ili
        YouTube videa sa autoplay-om.
      </p>

      {isLoading ? (
        <p className="py-4 text-center text-sm text-gray-500">Učitavanje…</p>
      ) : (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-3">
            {MODE_OPTIONS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                type="button"
                onClick={() => changeMode(key)}
                disabled={updateBackground.isPending}
                className={cn(
                  'flex items-center gap-3 rounded-lg border-2 p-4 text-left transition-colors',
                  activeMode === key
                    ? 'border-primary-500 bg-primary-50 dark:bg-primary-900/20'
                    : 'border-gray-200 dark:border-gray-600 hover:border-gray-300 dark:hover:border-gray-500'
                )}
              >
                <Icon className="h-5 w-5 flex-shrink-0 text-primary-600 dark:text-primary-400" />
                <span className="text-sm font-medium text-gray-900 dark:text-white">{label}</span>
              </button>
            ))}
          </div>

          {(activeMode === 'image' || activeMode === 'slideshow') && (
            <div>
              <p className="mb-2 text-xs text-gray-500 dark:text-gray-400">
                {activeMode === 'image'
                  ? 'Otpremite jednu fotografiju.'
                  : 'Otpremite dvije ili više fotografija — smjenjuju se automatski.'}
              </p>
              <div className="flex flex-wrap gap-3">
                {images.map((url) => (
                  <div key={url} className="group relative h-20 w-32 overflow-hidden rounded-lg ring-1 ring-gray-200 dark:ring-gray-700">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={url} alt="" className="h-full w-full object-cover" />
                    <button
                      type="button"
                      onClick={() => handleRemoveImage(url)}
                      aria-label="Ukloni sliku"
                      className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-white/90 text-red-600 opacity-0 shadow transition-opacity group-hover:opacity-100"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <label className="flex h-20 w-32 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed border-gray-300 text-gray-400 hover:border-primary-400 hover:text-primary-500 dark:border-gray-600">
                  <ImageIcon className="h-5 w-5" />
                  <span className="text-xs">Dodaj</span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple={activeMode === 'slideshow'}
                    className="hidden"
                    onChange={(e) => handleFilesSelected(e.target.files)}
                  />
                </label>
              </div>
              {uploadImage.isPending && (
                <p className="mt-2 text-xs text-gray-500">Otpremanje…</p>
              )}
            </div>
          )}

          {activeMode === 'youtube' && (
            <form onSubmit={handleYoutubeSubmit} className="space-y-4">
              <div className="flex flex-col">
                <label
                  htmlFor="youtube-video-id"
                  className="mb-1 text-xs text-gray-500 dark:text-gray-400"
                >
                  YouTube video ID ili link
                </label>
                <input
                  id="youtube-video-id"
                  name="youtubeVideoId"
                  defaultValue={config?.youtubeVideoId ?? ''}
                  placeholder="npr. https://youtu.be/dQw4w9WgXcQ"
                  className="w-80 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                />
              </div>

              <div className="flex flex-wrap gap-4">
                <div className="flex flex-col">
                  <label
                    htmlFor="youtube-start"
                    className="mb-1 text-xs text-gray-500 dark:text-gray-400"
                  >
                    Početak (sekunde)
                  </label>
                  <input
                    id="youtube-start"
                    name="youtubeStartSeconds"
                    type="number"
                    min={0}
                    defaultValue={config?.youtubeStartSeconds ?? 0}
                    className="w-32 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                  />
                </div>
                <div className="flex flex-col">
                  <label
                    htmlFor="youtube-end"
                    className="mb-1 text-xs text-gray-500 dark:text-gray-400"
                  >
                    Kraj (sekunde, opciono)
                  </label>
                  <input
                    id="youtube-end"
                    name="youtubeEndSeconds"
                    type="number"
                    min={1}
                    placeholder="do kraja videa"
                    defaultValue={config?.youtubeEndSeconds ?? ''}
                    className="w-40 rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                  />
                </div>
              </div>
              <p className="text-xs text-gray-400">
                Ako je postavljen i početak i kraj, video svira samo taj isječak — a kad je
                &quot;Ponavljaj&quot; uključeno, isječak se ponavlja u krug.
              </p>

              <div className="flex flex-wrap gap-x-6 gap-y-2">
                <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                  <input
                    type="checkbox"
                    name="youtubeAutoplay"
                    defaultChecked={config?.youtubeAutoplay ?? true}
                    className="h-4 w-4 rounded"
                  />
                  Autoplay (kreni odmah, bez klika)
                </label>
                <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                  <input
                    type="checkbox"
                    name="youtubeLoop"
                    defaultChecked={config?.youtubeLoop ?? true}
                    className="h-4 w-4 rounded"
                  />
                  Ponavljaj (loop)
                </label>
                <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                  <input
                    type="checkbox"
                    name="youtubeMuted"
                    defaultChecked={config?.youtubeMuted ?? true}
                    className="h-4 w-4 rounded"
                  />
                  Bez zvuka (mute)
                </label>
                <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                  <input
                    type="checkbox"
                    name="youtubeControls"
                    defaultChecked={config?.youtubeControls ?? false}
                    className="h-4 w-4 rounded"
                  />
                  Prikaži komande za video
                </label>
              </div>
              <p className="text-xs text-amber-600 dark:text-amber-400">
                Napomena: većina browsera blokira autoplay sa uključenim zvukom. Ako isključite
                &quot;Bez zvuka&quot;, video se najvjerovatnije neće sam pokrenuti — posjetilac će
                morati sam kliknuti na play.
              </p>

              <button type="submit" disabled={updateBackground.isPending} className="btn-primary">
                {updateBackground.isPending ? 'Spremanje…' : 'Sačuvaj'}
              </button>
            </form>
          )}

          {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
          {saved && <p role="status" className="mt-3 text-sm text-green-600">Spremljeno.</p>}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sigurnost — Cloudflare Turnstile (bot-check na login formama)
// ---------------------------------------------------------------------------

function TurnstileSecuritySection() {
  const { data: config, isLoading } = useTurnstileConfig();
  const updateConfig = useUpdateTurnstileConfig();

  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [secretKey, setSecretKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // `siteKey` mirrors the server value once loaded (editable from there);
  // `secretKey` starts, and stays, empty until the operator types a new one --
  // the server never returns the real secret, only `hasSecretKey`.
  const currentSiteKey = siteKey ?? config?.siteKey ?? '';
  const active = Boolean(config?.siteKey && config?.hasSecretKey && !config?.killSwitchActive);

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSaved(false);
    try {
      await updateConfig.mutateAsync({
        siteKey: currentSiteKey,
        // Empty input = "don't touch the stored secret". Non-empty = replace it.
        ...(secretKey ? { secretKey } : {}),
      });
      setSecretKey('');
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Spremanje nije uspjelo.');
    }
  }

  return (
    <div className="admin-card p-6">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-1">Sigurnost</h2>
      <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
        Cloudflare Turnstile štiti login forme (admin-web i central-admin-web) od botova.
        Aktivira se automatski čim unesete oba ključa ispod. Ključeve dobijate na
        dash.cloudflare.com → Turnstile.
      </p>
      <p className="mb-5 text-xs text-gray-400">
        Napomena o kill-switchu: u slučaju problema, moze se hitno isključiti bez pristupa
        ovom panelu — kreiranjem praznog fajla na serveru (FTP) na putanji prikazanoj ispod
        ako je aktivan.
      </p>

      {isLoading ? (
        <p className="py-4 text-center text-sm text-gray-500">Učitavanje…</p>
      ) : (
        <>
          <div className="mb-4 flex items-center gap-2">
            {active ? (
              <span className="rounded-full bg-green-100 px-2 py-1 text-xs font-medium text-green-800">
                Aktivno ✓
              </span>
            ) : (
              <span className="rounded-full bg-gray-100 px-2 py-1 text-xs font-medium text-gray-700">
                Nije podešeno
              </span>
            )}
          </div>

          {config?.killSwitchActive && (
            <div className="mb-4 flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
              <ShieldAlert className="h-4 w-4 flex-shrink-0 mt-0.5" />
              <span>
                Prinudno onemogućeno preko kill-switch fajla:{' '}
                <span className="font-mono">{config.killSwitchPath}</span>
              </span>
            </div>
          )}

          <form onSubmit={handleSave} className="space-y-4">
            <div className="flex flex-col">
              <label
                htmlFor="turnstile-site-key"
                className="mb-1 text-xs text-gray-500 dark:text-gray-400"
              >
                Site Key
              </label>
              <input
                id="turnstile-site-key"
                type="text"
                value={currentSiteKey}
                onChange={(e) => setSiteKey(e.target.value)}
                placeholder="0x4AAAAAAA..."
                className="w-96 max-w-full rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
              />
            </div>

            <div className="flex flex-col">
              <label
                htmlFor="turnstile-secret-key"
                className="mb-1 text-xs text-gray-500 dark:text-gray-400"
              >
                Secret Key
              </label>
              <input
                id="turnstile-secret-key"
                type="password"
                value={secretKey}
                onChange={(e) => setSecretKey(e.target.value)}
                placeholder={config?.hasSecretKey ? '•••••••• (već podešeno)' : ''}
                className="w-96 max-w-full rounded border px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
              />
            </div>

            {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            {saved && <p role="status" className="text-sm text-green-600">Spremljeno.</p>}

            <button type="submit" disabled={updateConfig.isPending} className="btn-primary">
              {updateConfig.isPending ? 'Spremanje…' : 'Sačuvaj'}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

'use client';

import { useAuthStore } from '@/stores/auth-store';
import { useTheme } from '@/components/ThemeProvider';
import { cn } from '@/lib/utils';

export default function SettingsPage() {
  const { user, token } = useAuthStore();
  const { theme, setTheme } = useTheme();

  return (
    <div className="space-y-8 max-w-3xl">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Postavke</h1>
        <p className="text-gray-500 dark:text-gray-400">
          Upravljanje vašim računom i preferencijama
        </p>
      </div>

      {/* Profile */}
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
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
              Permission model
            </label>
            <input
              type="text"
              value={
                user?.permissions.includes('*')
                  ? 'Super Admin (sve dozvole)'
                  : user?.permissions.join(', ')
              }
              className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 rounded-md focus:outline-none focus:ring-2 focus:ring-primary-500"
              disabled
            />
          </div>
        </div>
      </div>

      {/* Appearance */}
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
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
                  <span className="text-2xl">{t === 'light' ? '☀️' : '🌙'}</span>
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

      {/* API Info */}
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">API konekcija</h2>
        <div className="space-y-2 text-sm">
          <div className="flex justify-between text-gray-600 dark:text-gray-300">
            <span>API URL</span>
            <span className="font-mono text-gray-900 dark:text-white">
              {process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000/api/central'}
            </span>
          </div>
          <div className="flex justify-between text-gray-600 dark:text-gray-300">
            <span>Mock API</span>
            <span className="font-mono text-gray-900 dark:text-white">
              {process.env.NEXT_PUBLIC_USE_MOCK_API !== 'false'
                ? 'Uključen (fixtures)'
                : 'Isključen (pravi API)'}
            </span>
          </div>
          <div className="flex justify-between text-gray-600 dark:text-gray-300">
            <span>Auth token</span>
            <span className="font-mono text-gray-900 dark:text-white">
              {token ? `${token.slice(0, 12)}...` : 'Nema (nije prijavljen)'}
            </span>
          </div>
        </div>
      </div>

      {/* Feature flags */}
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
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

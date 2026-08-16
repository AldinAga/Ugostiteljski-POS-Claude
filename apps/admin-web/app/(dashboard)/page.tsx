'use client';

import { useAuthStore } from '@/stores/auth-store';

export default function DashboardPage() {
  const { user } = useAuthStore();

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900 dark:text-white mb-6">
        Dobrodošli, {user?.name || 'Korisnik'}!
      </h1>

      {/* Quick stats placeholder */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
        <StatCard title="Današnja prodaja" value="0,00 €" trend="+0%" />
        <StatCard title="Porudžbine danas" value="0" trend="+0%" />
        <StatCard title="Aktivne lokacije" value="0" />
        <StatCard title="Zaposlenici" value="0" />
      </div>

      {/* Recent activity placeholder */}
      <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
        <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
          Nedavna aktivnost
        </h2>
        <p className="text-gray-500 dark:text-gray-400 text-center py-8">
          Nedavna aktivnost će se prikazati ovdje.
        </p>
      </div>
    </div>
  );
}

function StatCard({
  title,
  value,
  trend,
}: {
  title: string;
  value: string;
  trend?: string;
}) {
  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow p-6">
      <p className="text-sm text-gray-500 dark:text-gray-400 mb-1">{title}</p>
      <p className="text-2xl font-bold text-gray-900 dark:text-white">{value}</p>
      {trend && (
        <p className="text-xs text-green-600 dark:text-green-400 mt-1">{trend}</p>
      )}
    </div>
  );
}
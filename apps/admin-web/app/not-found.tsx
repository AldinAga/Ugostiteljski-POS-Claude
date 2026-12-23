import Link from 'next/link';
import BackToTop from '@/components/BackToTop';

export default function NotFound() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900">
      <div className="max-w-md w-full text-center p-8">
        <h1 className="text-6xl font-bold text-primary-600 mb-4">404</h1>
        <p className="text-xl text-gray-600 dark:text-gray-300 mb-6">Stranica nije pronađena</p>
        <Link
          href="/"
          className="inline-block px-4 py-2 bg-primary-500 text-on-primary press rounded-md hover:bg-primary-hover transition-colors"
        >
          Natrag na nadzornu ploču
        </Link>
      </div>
      <BackToTop />
    </div>
  );
}

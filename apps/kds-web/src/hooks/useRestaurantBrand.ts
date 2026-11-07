import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { servedByGateway } from '@/utils/gatewayMode';

/** What GET /tenants/me/branding answers (cloud-api TenantController.ownBranding). */
interface OwnBranding {
  name: string;
  logoUrl: string | null;
  primaryColor: string | null;
}

/** The restaurant as the header shows it: its name and an image source the page may load. */
export interface RestaurantBrand {
  name: string;
  logoSrc: string | null;
}

let pending: Promise<RestaurantBrand | null> | null = null;

/** Tests only: forget the brand loaded by an earlier case. */
export function resetRestaurantBrandCache(): void {
  pending = null;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Behind the gateway the page may load images only from its own origin or as data: URLs (the
 * gateway's CSP), and every request to that origin needs the screen's device headers, which an
 * <img> cannot send. So the logo is fetched through the authenticated client (the gateway proxies
 * /api/backend/uploads/* to the cloud's /api/v1/uploads/*) and shown as a data: URL. A logo kept
 * anywhere but the cloud's own uploads folder cannot be reached that way and is left out.
 */
async function imageSource(logoUrl: string): Promise<string | null> {
  if (!servedByGateway()) return logoUrl;
  const path = new URL(logoUrl, window.location.href).pathname;
  if (!path.startsWith('/uploads/')) return null;
  const blob = await api.get<Blob>(path, { responseType: 'blob' });
  return blobToDataUrl(blob);
}

async function load(): Promise<RestaurantBrand | null> {
  const branding = await api.get<OwnBranding>('/tenants/me/branding');
  const logoSrc = branding.logoUrl ? await imageSource(branding.logoUrl).catch(() => null) : null;
  return { name: branding.name, logoSrc };
}

/**
 * The restaurant's name and logo, loaded once per page. A failure shows the plain header instead
 * of a broken image, and the next mount tries again.
 */
export function useRestaurantBrand(): RestaurantBrand | null {
  const [brand, setBrand] = useState<RestaurantBrand | null>(null);
  useEffect(() => {
    let alive = true;
    if (!pending) {
      pending = Promise.resolve()
        .then(load)
        .catch(() => {
          pending = null;
          return null;
        });
    }
    void pending.then((loaded) => {
      if (alive) setBrand(loaded);
    });
    return () => {
      alive = false;
    };
  }, []);
  return brand;
}

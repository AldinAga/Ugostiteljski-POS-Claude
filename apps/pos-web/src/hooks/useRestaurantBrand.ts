import { useEffect, useState } from 'react';
import { apiClient } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import { servedByGateway } from '@/utils/gatewayMode';
import { getActiveTenantId } from '@/utils/tenant';

/** What GET /tenants/me/branding answers (cloud-api TenantController.ownBranding). */
interface OwnBranding {
  name: string;
  logoUrl: string | null;
  primaryColor: string | null;
}

/** The restaurant as a header shows it: its name and an image source the page may load. */
export interface RestaurantBrand {
  name: string;
  logoSrc: string | null;
}

const STORAGE_KEY = 'pos.restaurantBrand';
// A data: URL this long is ~300 KB of image. Larger logos are still shown, only not remembered,
// so one oversized upload cannot crowd the till's other local data out of storage.
const MAX_REMEMBERED_LENGTH = 400_000;

let pending: Promise<RestaurantBrand | null> | null = null;

/** Tests only: forget the brand loaded by an earlier case. */
export function resetRestaurantBrandCache(): void {
  pending = null;
}

/**
 * The brand this till showed last, for the screens before anyone logs in (the PIN screen, the
 * pairing screens). Those cannot ask the cloud: the till has no staff session yet, and the route
 * needs one. Only the brand of the restaurant the till belongs to now is used.
 */
export function rememberedBrand(): RestaurantBrand | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as RestaurantBrand & { tenantId?: string };
    if (!stored.tenantId || stored.tenantId !== getActiveTenantId()) return null;
    return { name: stored.name, logoSrc: stored.logoSrc ?? null };
  } catch {
    return null;
  }
}

function remember(brand: RestaurantBrand): void {
  try {
    const tenantId = getActiveTenantId();
    if (!tenantId) return;
    const logoSrc =
      brand.logoSrc && brand.logoSrc.length <= MAX_REMEMBERED_LENGTH ? brand.logoSrc : null;
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ tenantId, name: brand.name, logoSrc })
    );
  } catch {
    // Private window or full storage: the brand simply is not remembered.
  }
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
 * gateway's CSP), and every request to that origin needs the till's device headers, which an
 * <img> cannot send. So the logo is fetched through the authenticated client (the gateway proxies
 * /api/backend/uploads/* to the cloud's /api/v1/uploads/*) and shown as a data: URL. Being a data:
 * URL is also what lets the PIN screen show it later from local storage. A logo kept anywhere but
 * the cloud's own uploads folder cannot be reached that way and is left out.
 */
async function imageSource(logoUrl: string): Promise<string | null> {
  if (!servedByGateway()) return logoUrl;
  const path = new URL(logoUrl, window.location.href).pathname;
  if (!path.startsWith('/uploads/')) return null;
  const blob = await apiClient.get<Blob>(path, { responseType: 'blob' });
  return blobToDataUrl(blob);
}

export async function loadRestaurantBrand(): Promise<RestaurantBrand | null> {
  const branding = await apiClient.get<OwnBranding>('/tenants/me/branding');
  const logoSrc = branding.logoUrl ? await imageSource(branding.logoUrl).catch(() => null) : null;
  const brand = { name: branding.name, logoSrc };
  remember(brand);
  return brand;
}

/**
 * The restaurant's name and logo. Asked of the cloud once per page and only with a staff session
 * (without one the route answers 401, which the client would turn into a jump to the login
 * screen); before that, the brand remembered from the last session. A failure keeps whatever was
 * shown, and the next mount tries again.
 */
export function useRestaurantBrand(): RestaurantBrand | null {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const [brand, setBrand] = useState<RestaurantBrand | null>(rememberedBrand);
  useEffect(() => {
    if (!isAuthenticated) return;
    let alive = true;
    if (!pending) {
      pending = Promise.resolve()
        .then(loadRestaurantBrand)
        .catch(() => {
          pending = null;
          return null;
        });
    }
    void pending.then((loaded) => {
      if (alive && loaded) setBrand(loaded);
    });
    return () => {
      alive = false;
    };
  }, [isAuthenticated]);
  return brand;
}

import { apiClient } from './client';

/** The signed-in restaurant's name and logo (cloud-api GET /tenants/me/branding). */
export interface RestaurantBranding {
  name: string;
  logoUrl: string | null;
  primaryColor: string | null;
}

export const brandingApi = {
  own: (): Promise<RestaurantBranding> => apiClient.get<RestaurantBranding>('/tenants/me/branding'),
};

export default brandingApi;

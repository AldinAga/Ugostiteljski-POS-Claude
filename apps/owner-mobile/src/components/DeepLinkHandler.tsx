import React, { useEffect, ReactNode, useCallback } from 'react';
import * as Linking from 'expo-linking';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { useNavigationContainerRef } from '@react-navigation/native';
import { DEEP_LINK_ROUTES } from '../constants';

interface DeepLinkHandlerProps {
  children: ReactNode;
}

const DEEP_LINK_PREFIXES = {
  production: 'pos-owner://',
  development: Linking.createURL('/'),
};

/**
 * Listens for deep links and notification taps.
 * Navigation is best-effort: if the container is not ready, we log and skip.
 */
export function DeepLinkHandler({ children }: DeepLinkHandlerProps) {
  const navigationRef = useNavigationContainerRef<any>();

  const navigateFromPath = useCallback(
    (path: string | null, queryParams: Record<string, string | undefined> | null) => {
      if (!path) return;

      const normalized = path.replace(/^\/+/, '');
      const [segment, id] = normalized.split('/');

      // Soft navigation hints — Main tabs are nested under Main stack
      try {
        if (!navigationRef.isReady()) {
          console.log('Deep link deferred (nav not ready):', path, queryParams);
          return;
        }

        // Tabs are now nested one level deeper: Main (stack) -> Tabs (tabs) ->
        // <tab>. Targeting a tab therefore needs the two-level `screen`/`params`
        // form; the old single-level form silently no-ops against the stack.
        const toTab = (tab: string) =>
          navigationRef.navigate('Main', { screen: 'Tabs', params: { screen: tab } });

        switch (segment) {
          case DEEP_LINK_ROUTES.RESTAURANT:
          case 'restaurant': {
            toTab('RestaurantsTab');
            if (id || queryParams?.restaurantId) {
              console.log('Restaurant deep link id:', id ?? queryParams?.restaurantId);
            }
            break;
          }
          case DEEP_LINK_ROUTES.SETTINGS:
          case 'settings':
            toTab('SettingsTab');
            break;
          case DEEP_LINK_ROUTES.REPORT:
          case 'report':
            toTab('ReportsTab');
            break;
          case DEEP_LINK_ROUTES.ALERT:
          case 'alert':
          case 'notification':
            // Push notifications raised by the notification engine deep-link
            // here, which is the whole point of the Alerts screen existing.
            toTab('AlertsTab');
            break;
          case DEEP_LINK_ROUTES.INVENTORY:
          case 'inventory':
            navigationRef.navigate('Main', { screen: 'Inventory' });
            break;
          case DEEP_LINK_ROUTES.ORDER:
          case 'order':
            toTab('DashboardTab');
            break;
          default:
            console.log('Unhandled deep link path:', path, queryParams);
        }
      } catch (error) {
        console.error('Deep link navigation error:', error);
      }
    },
    [navigationRef]
  );

  const handleDeepLink = useCallback(
    (url: string) => {
      console.log('Deep link received:', url);
      try {
        const { path, queryParams } = Linking.parse(url);
        navigateFromPath(path ?? null, queryParams as Record<string, string | undefined> | null);
      } catch (error) {
        console.error('Error handling deep link:', error);
      }
    },
    [navigateFromPath]
  );

  useEffect(() => {
    const subscription = Linking.addEventListener('url', ({ url }: { url: string }) => {
      handleDeepLink(url);
    });

    Linking.getInitialURL().then((url) => {
      if (url) handleDeepLink(url);
    });

    const notificationSubscription = Notifications.addNotificationResponseReceivedListener(
      (response: Notifications.NotificationResponse) => {
        const url = response.notification.request.content.data?.url as string | undefined;
        if (url) handleDeepLink(url);
      }
    );

    return () => {
      subscription.remove();
      notificationSubscription.remove();
    };
  }, [handleDeepLink]);

  return <>{children}</>;
}

export function getDeepLinkUrl(route: string, params?: Record<string, string>): string {
  const base = __DEV__ ? DEEP_LINK_PREFIXES.development : DEEP_LINK_PREFIXES.production;

  const query = params
    ? '?' +
      Object.entries(params)
        .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
        .join('&')
    : '';

  return `${base}${route}${query}`;
}

export function isPushNotificationSupported(): boolean {
  if (Platform.OS === 'web') {
    return false;
  }
  return true;
}

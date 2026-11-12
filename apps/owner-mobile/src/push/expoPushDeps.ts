import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { apiClient } from '../api/client';
import { STORAGE_KEYS } from '../constants';
import type { Permission, PushDeps } from './pushRegistration';

function toPermission(p: Notifications.NotificationPermissionsStatus): Permission {
  if (p.granted) return 'granted';
  return p.canAskAgain === false ? 'denied' : 'undetermined';
}

// Web has no SecureStore; push is never registered there anyway.
const store = {
  set: (v: string) =>
    Platform.OS === 'web'
      ? Promise.resolve()
      : SecureStore.setItemAsync(STORAGE_KEYS.PUSH_TOKEN_ID, v),
  get: () =>
    Platform.OS === 'web'
      ? Promise.resolve(null)
      : SecureStore.getItemAsync(STORAGE_KEYS.PUSH_TOKEN_ID),
  del: () =>
    Platform.OS === 'web'
      ? Promise.resolve()
      : SecureStore.deleteItemAsync(STORAGE_KEYS.PUSH_TOKEN_ID),
};

export function expoPushDeps(): PushDeps {
  return {
    isDevice: Constants.isDevice === true,
    platform: Platform.OS,
    projectId: (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas
      ?.projectId,
    getPermission: async () => toPermission(await Notifications.getPermissionsAsync()),
    requestPermission: async () => toPermission(await Notifications.requestPermissionsAsync()),
    getExpoToken: async (projectId) => {
      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('default', {
          name: 'default',
          importance: Notifications.AndroidImportance.MAX,
          lightColor: '#F5A524',
        });
      }
      return (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    },
    // POST returns the whole push_tokens row (NotificationsService.registerPushToken).
    postToken: (body) => apiClient.post<{ id: string }>('/notifications/push-tokens', body),
    deleteToken: async (id) => {
      // Short timeout: this runs inside logout, which must stay snappy offline.
      await apiClient.delete<void>(`/notifications/push-tokens/${encodeURIComponent(id)}`, {
        timeout: 2000,
      });
    },
    saveTokenId: store.set,
    readTokenId: store.get,
    clearTokenId: store.del,
  };
}

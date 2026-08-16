import { useEffect, useState, useCallback } from 'react';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { apiClient } from '../api/client';
import { STORAGE_KEYS } from '../constants';
import * as SecureStore from 'expo-secure-store';

const webStorage = {
  setItem: (key: string, value: string): void => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(key, value);
      }
    } catch {}
  },
};

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

interface UsePushNotificationsResult {
  pushToken: string | null;
  permissionStatus: string | null;
  requestPermission: () => Promise<boolean>;
  registerForPushNotifications: () => Promise<string | null>;
  sendLocalNotification: (title: string, body: string, data?: Record<string, unknown>) => Promise<void>;
  sendTokenToServer: () => Promise<void>;
}

function getPermissionStatus(perm: Notifications.NotificationPermissionsStatus): string {
  if ((perm as any).granted) return 'granted';
  if ((perm as any).canAskAgain === false) return 'denied';
  return 'undetermined';
}

export function usePushNotifications(): UsePushNotificationsResult {
  const [pushToken, setPushToken] = useState<string | null>(null);
  const [permissionStatus, setPermissionStatus] = useState<string | null>(null);

  const registerForPushNotifications = useCallback(async (): Promise<string | null> => {
    try {
      if (!Constants.isDevice) {
        console.warn('Push notifications only supported on physical devices');
        return null;
      }

      const existingStatus = await Notifications.getPermissionsAsync();
      const finalStatus = getPermissionStatus(existingStatus);

      if (!((existingStatus as any).granted)) {
        const requested = await Notifications.requestPermissionsAsync();
        const granted = (requested as any).granted;
        setPermissionStatus(granted ? 'granted' : 'denied');
      } else {
        setPermissionStatus(finalStatus);
      }

      if (finalStatus !== 'granted') {
        console.warn('Failed to get push notification permission');
        return null;
      }

      const projectId = Constants.expoConfig?.extra?.eas?.projectId;
      const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
      setPushToken(token);

      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync('default', {
          name: 'default',
          importance: Notifications.AndroidImportance.MAX,
          vibrationPattern: [0, 250, 250, 250],
          lightColor: '#1a1a2e',
        });
      }

      return token;
    } catch (error) {
      console.error('Error registering for push notifications:', error);
      return null;
    }
  }, []);

  const requestPermission = useCallback(async (): Promise<boolean> => {
    try {
      const requested = await Notifications.requestPermissionsAsync();
      const granted = (requested as any).granted;
      const status = granted ? 'granted' : 'denied';
      setPermissionStatus(status);
      return granted;
    } catch (error) {
      console.error('Error requesting notification permission:', error);
      return false;
    }
  }, []);

  const sendLocalNotification = useCallback(
    async (title: string, body: string, data?: Record<string, unknown>): Promise<void> => {
      try {
        await Notifications.scheduleNotificationAsync({
          content: { title, body, data: data ?? {} },
          trigger: null,
        });
      } catch (error) {
        console.error('Error sending local notification:', error);
      }
    },
    []
  );

  const sendTokenToServer = useCallback(async (): Promise<void> => {
    if (!pushToken) return;
    try {
      await apiClient.post<void>('/auth/push-token', { token: pushToken, platform: Platform.OS });
      if (Platform.OS === 'web') {
        webStorage.setItem(STORAGE_KEYS.PUSH_TOKEN, pushToken);
      } else {
        await SecureStore.setItemAsync(STORAGE_KEYS.PUSH_TOKEN, pushToken);
      }
    } catch (error) {
      console.warn('Failed to send push token to server:', error);
    }
  }, [pushToken]);

  useEffect(() => {
    registerForPushNotifications().then(() => {
      setTimeout(() => void sendTokenToServer(), 500);
    });

    return () => {};
  }, [registerForPushNotifications, sendTokenToServer]);

  return {
    pushToken,
    permissionStatus,
    requestPermission,
    registerForPushNotifications,
    sendLocalNotification,
    sendTokenToServer,
  };
}
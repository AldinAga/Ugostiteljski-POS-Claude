# ADR-0007: React Native + Expo for Owner Mobile App

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Mobile Team

## Context

The Owner Mobile App is used by restaurant owners and managers to:

- **Monitor business**: View sales, orders, and performance metrics
- **Manage staff**: Create accounts, set permissions, view activity
- **Configure menus**: Add items, adjust prices, manage categories
- **Receive alerts**: Notifications for critical events (low stock, issues)
- **Access from anywhere**: Mobile-first, works remotely (requires internet)

Requirements:

- **Native performance**: Smooth UI, native look and feel
- **Cross-platform**: iOS and Android from single codebase
- **Push notifications**: Real-time alerts for important events
- **Offline viewing**: View cached data when offline
- **Camera access**: Scan documents, capture photos for inventory
- **Offline capability**: View cached dashboards, queue changes for sync
- **App store distribution**: Available in iOS App Store and Google Play

## Decision

We will use **React Native** with **Expo** for the Owner Mobile App.

### Technology Stack

| Component          | Choice                      | Version        |
| ------------------ | --------------------------- | -------------- |
| Framework          | React Native                | Latest (0.76+) |
| Toolchain          | Expo SDK                    | 52+            |
| Language           | TypeScript                  | 5+             |
| Navigation         | Expo Router                 | 4+             |
| State Management   | Zustand                     | 4+             |
| UI Components      | Custom + React Native Paper | 5+             |
| HTTP Client        | Axios                       | 1+             |
| Push Notifications | Expo Notifications          | -              |
| Local Storage      | AsyncStorage + MMKV         | -              |
| Charts             | react-native-gifted-charts  | -              |
| Testing            | Jest + Detox                | -              |

### Project Structure

```
apps/owner-app/
  app/                        # Expo Router file-based routing
    (tabs)/
      _layout.tsx
      index.tsx              # Dashboard
      orders.tsx             # Orders list
      menu.tsx               # Menu management
      staff.tsx              # Staff management
      settings.tsx           # App settings
    auth/
      _layout.tsx
      login.tsx
      forgot-password.tsx
    $stack/
      order-detail.tsx
      menu-item.tsx
  components/
    ui/                      # Reusable UI components
    forms/                   # Form components
    charts/                  # Chart components
  hooks/
  services/
    api.ts
    auth.ts
    notifications.ts
    storage.ts
  stores/
  utils/
  types/
  babel.config.js
  app.json
  package.json
```

### Expo Router Setup

**app/\_layout.tsx** (root layout):

```typescript
import { Stack } from 'expo-router';
import { AuthProvider } from '../contexts/AuthContext';

export default function RootLayout() {
  return (
    <AuthProvider>
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: '#1e40af' },
          headerTintColor: '#fff',
          headerTitleStyle: { fontWeight: 'bold' },
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="auth/login" options={{ title: 'Prijava' }} />
        <Stack.Screen name="order/[id]" options={{ title: 'Narudžba' }} />
      </Stack>
    </AuthProvider>
  );
}
```

### Push Notifications

```typescript
// services/notifications.ts
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

export async function registerForPushNotificationsAsync() {
  const { status: existingStatus } = await Notifications.getPermissionsAsync();
  let finalStatus = existingStatus;

  if (existingStatus !== 'granted') {
    const { status } = await Notifications.requestPermissionsAsync();
    finalStatus = status;
  }

  if (finalStatus !== 'granted') {
    return null;
  }

  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('default', {
      name: 'default',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
    });
  }

  return await Notifications.getDevicePushTokenAsync();
}
```

### Offline Data Strategy

```typescript
// stores/dashboardStore.ts
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import AsyncStorage from '@react-native-async-storage/async-storage';

interface DashboardState {
  sales: SalesData | null;
  orders: OrderSummary[];
  lastSync: string | null;
  fetchDashboard: () => Promise<void>;
  syncPending: boolean;
}

export const useDashboardStore = create<DashboardState>()(
  persist(
    (set, get) => ({
      sales: null,
      orders: [],
      lastSync: null,
      syncPending: false,

      fetchDashboard: async () => {
        try {
          const response = await api.getDashboard();
          set({
            sales: response.sales,
            orders: response.orders,
            lastSync: new Date().toISOString(),
            syncPending: false,
          });
        } catch (error) {
          // Use cached data, mark as pending sync
          set({ syncPending: true });
        }
      },
    }),
    {
      name: 'dashboard-storage',
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (state) => ({
        sales: state.sales,
        orders: state.orders,
        lastSync: state.lastSync,
      }),
    }
  )
);
```

## Alternatives Considered

### Native iOS (Swift) + Native Android (Kotlin)

**Pros:**

- Best native performance
- Full platform capabilities
- Native UI paradigms

**Cons:**

- Two separate codebases
- Longer development time
- Higher maintenance cost
- Harder to share code

**Verdict**: Too costly for single team maintaining multiple apps.

### Flutter

**Pros:**

- Single codebase for iOS + Android
- Good performance
- Rich widget set
- Growing ecosystem

**Cons:**

- Different paradigm (widgets, not components)
- Team not familiar with Dart
- Smaller React Native ecosystem
- Push notification setup more complex

**Verdict**: React Native is better fit for existing team expertise.

### React Native CLI

**Pros:**

- Full native module access
- No Expo limitations
- Custom native code

**Cons:**

- More complex setup
- Xcode/Android Studio required
- More maintenance overhead
- Must manage native dependencies

**Verdict**: Use Expo unless custom native modules are required.

### Ionic / Capacitor

**Pros:**

- Web technologies
- PWA capability
- Simple deployment

**Cons:**

- Not truly native
- Performance issues with complex UI
- Native features require plugins
- Less polished feel

**Verdict**: Good for simpler apps, but we need native feel.

### MAUI / Xamarin

**Pros:**

- Microsoft ecosystem
- C# for both platforms
- Native performance

**Cons:**

- Smaller community
- Less flexible
- Team not familiar
- Limited React Native ecosystem

**Verdict**: Not a fit for our React-focused team.

## Consequences

### Positive

- **Cross-platform**: iOS + Android from single codebase
- **Native feel**: Smooth 60fps UI, native components
- **Expo managed**: Easier setup, managed builds, over-the-air updates
- **Push notifications**: Built-in support for local and remote notifications
- **Team efficiency**: Share code with POS/KDS (React, TypeScript, Zustand)
- **Fast iteration**: Expo Go for quick testing, EAS Update for deployments
- **App store**: Proper native apps in stores

### Negative

- **Expo limitations**: Some native modules require ejecting
- **Performance**: Not as optimized as fully native apps
- **Bundle size**: Larger than native apps
- **iOS updates**: Can be slow to support new iOS versions

### Performance Targets

| Metric            | Target |
| ----------------- | ------ |
| Cold start        | <2s    |
| Screen transition | <300ms |
| List scroll       | 60fps  |
| APK size          | <30MB  |
| Memory usage      | <150MB |

## Migration / Reversal Plan

### Ejecting from Expo

If Expo limitations block required features:

1. Run `npx expo prebuild` to generate native projects
2. Add custom native modules
3. Build with Xcode/Android Studio
4. Submit to stores manually

**Trigger conditions**:

- Need for custom native modules not available in Expo
- Complex background processing
- Advanced hardware access

### Migrating to Flutter

If performance or native feel is insufficient:

1. Design app in Flutter
2. Implement business logic layer (can be shared)
3. Build native UI in Flutter
4. Deploy to stores

**Trigger conditions**:

- Major performance issues
- Team preference changes
- Need for advanced animations

### Moving to PWA

If app store presence is not required:

1. Convert to PWA with Expo Web
2. Deploy as web app
3. Add to home screen

**Trigger conditions**:

- App store guidelines change
- Customer preference for web
- Lower development cost priority

## References

- [Expo Documentation](https://docs.expo.dev/)
- [Expo Router](https://docs.expo.dev/router/introduction/)
- [React Native](https://reactnative.dev/)
- [React Native Paper](https://reactnativepaper.com/)
- [Expo Notifications](https://docs.expo.dev/versions/latest/sdk/notifications/)
- [EAS Update](https://docs.expo.dev/eas-update/introduction/)

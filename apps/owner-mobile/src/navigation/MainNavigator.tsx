import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { HeaderBackButton } from '../components/HeaderBackButton';
import { LicenceLockLayout } from '../components/LicenceLockLayout';
import { MainTabNavigator } from './MainTabNavigator';
import { InventoryScreen } from '../screens/InventoryScreen';
import { ProfileScreen } from '../screens/ProfileScreen';
import { CashSessionsScreen } from '../screens/CashSessionsScreen';
import { CashSessionDetailScreen } from '../screens/CashSessionDetailScreen';
import { CogsMarginScreen } from '../screens/CogsMarginScreen';
import { LicenseScreen } from '../screens/LicenseScreen';
import { config } from '../utils/config';
import { useLicenceStatusPoll } from '../licence/useLicenceStatusPoll';
import { useTheme } from '../stores/ThemeContext';
import { LocationScopeProvider } from '../stores/LocationScopeContext';
import { MainStackParamList } from '../types';

const Stack = createNativeStackNavigator<MainStackParamList>();

/**
 * Stack wrapper around the bottom tabs.
 *
 * The bottom bar is capped at five tabs; Inventar and Profil are pushed on top
 * of it instead (reached from the dashboard's quick actions and from
 * Settings). They get a real header with a back affordance, which the tab
 * screens do not need.
 */
export function MainNavigator() {
  const { theme } = useTheme();
  useLicenceStatusPoll();

  return (
    <LocationScopeProvider>
      <Stack.Navigator
        // One licence banner for every pushed screen. Tabs mounts its own layout; License shows its own.
        screenLayout={({ route, children }) =>
          route.name === 'Tabs' || route.name === 'License' ? (
            <>{children}</>
          ) : (
            <LicenceLockLayout>{children}</LicenceLockLayout>
          )
        }
        screenOptions={{
          headerStyle: { backgroundColor: theme.colors.surface },
          headerTintColor: theme.colors.text,
          headerTitleStyle: { color: theme.colors.text },
          headerLeft: () => <HeaderBackButton />,
        }}
      >
        <Stack.Screen name="Tabs" component={MainTabNavigator} options={{ headerShown: false }} />
        <Stack.Screen
          name="Inventory"
          component={InventoryScreen}
          options={{ title: 'Zalihe', headerBackTitle: 'Nazad' }}
        />
        {config.features.cogsMargin ? (
          <Stack.Screen
            name="CogsMargin"
            component={CogsMarginScreen}
            options={{ title: 'Marža (COGS)', headerBackTitle: 'Nazad' }}
          />
        ) : null}
        {config.features.license ? (
          <Stack.Screen
            name="License"
            component={LicenseScreen}
            options={{ title: 'Licenca i pretplata', headerBackTitle: 'Nazad' }}
          />
        ) : null}
        <Stack.Screen
          name="Profile"
          component={ProfileScreen}
          options={{ title: 'Profil', headerBackTitle: 'Nazad' }}
        />
        <Stack.Screen
          name="CashSessions"
          component={CashSessionsScreen}
          options={{ title: 'Smene i kasa', headerBackTitle: 'Nazad' }}
        />
        <Stack.Screen
          name="CashSessionDetail"
          component={CashSessionDetailScreen}
          options={{ title: 'Kasa', headerBackTitle: 'Nazad' }}
        />
      </Stack.Navigator>
    </LocationScopeProvider>
  );
}

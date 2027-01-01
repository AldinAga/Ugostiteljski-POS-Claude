import React from 'react';
import { Platform } from 'react-native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { DashboardScreen } from '../screens/DashboardScreen';
import { RestaurantsScreen } from '../screens/RestaurantsScreen';
import { ReportsScreen } from '../screens/ReportsScreen';
import { AlertsScreen } from '../screens/AlertsScreen';
import { SettingsScreen } from '../screens/SettingsScreen';
import { LicenceLockLayout } from '../components/LicenceLockLayout';
import { useTheme } from '../stores/ThemeContext';
import { MainTabParamList } from '../types';

const Tab = createBottomTabNavigator<MainTabParamList>();

/**
 * Icon + label content height. The navigator's own default (49pt) is sized for
 * iOS's compact label; on web the label's line box is taller and the default
 * squeezed every label to a sliver, so the height is explicit and the
 * home-indicator inset is added on top of it.
 */
const TAB_BAR_CONTENT_HEIGHT = 64;

export function MainTabNavigator() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const bottomInset = Math.max(insets.bottom, Platform.OS === 'web' ? 6 : 0);

  return (
    <Tab.Navigator
      // One licence banner for every tab; screens without a header keep it below the status bar.
      screenLayout={({ options, children }) => (
        <LicenceLockLayout safeTop={options.headerShown === false}>{children}</LicenceLockLayout>
      )}
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color }) => {
          let iconName: keyof typeof Ionicons.glyphMap;

          switch (route.name) {
            case 'DashboardTab':
              iconName = focused ? 'home' : 'home-outline';
              break;
            case 'ReportsTab':
              iconName = focused ? 'bar-chart' : 'bar-chart-outline';
              break;
            case 'AlertsTab':
              iconName = focused ? 'notifications' : 'notifications-outline';
              break;
            case 'RestaurantsTab':
              iconName = focused ? 'restaurant' : 'restaurant-outline';
              break;
            case 'SettingsTab':
              iconName = focused ? 'settings' : 'settings-outline';
              break;
            default:
              iconName = 'ellipse';
          }

          return <Ionicons name={iconName} size={24} color={color} />;
        },
        tabBarActiveTintColor: theme.colors.accentText,
        tabBarInactiveTintColor: theme.colors.textMuted,
        tabBarStyle: {
          backgroundColor: theme.colors.surface,
          borderTopColor: theme.colors.border,
          height: TAB_BAR_CONTENT_HEIGHT + bottomInset,
          paddingTop: 6,
          paddingBottom: bottomInset,
        },
        tabBarItemStyle: {
          minHeight: 44,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          lineHeight: 14,
          fontWeight: '600',
          // Measured on web: the icon row claimed the item's height and the
          // label (overflow: hidden) was squeezed to 7px. It must never shrink.
          flexShrink: 0,
        },
        // Every tab except the dashboard (which has its own greeting header)
        // gets the navigator header: it carries the title and the status-bar
        // safe-area inset, so content never starts under the clock.
        headerShown: true,
        headerStyle: {
          backgroundColor: theme.colors.background,
          borderBottomColor: theme.colors.border,
        },
        headerShadowVisible: false,
        headerTitleAlign: 'left',
        headerTitleStyle: { color: theme.colors.text, fontSize: 22, fontWeight: '700' },
        headerTintColor: theme.colors.text,
      })}
    >
      <Tab.Screen
        name="DashboardTab"
        component={DashboardScreen}
        options={{
          title: 'Početna',
          headerShown: false,
          tabBarAccessibilityLabel: 'Početna strana',
        }}
      />
      <Tab.Screen
        name="ReportsTab"
        component={ReportsScreen}
        options={{ title: 'Izveštaji', tabBarAccessibilityLabel: 'Izveštaji o prodaji' }}
      />
      <Tab.Screen
        name="AlertsTab"
        component={AlertsScreen}
        options={{ title: 'Upozorenja', tabBarAccessibilityLabel: 'Upozorenja i obaveštenja' }}
      />
      <Tab.Screen
        name="RestaurantsTab"
        component={RestaurantsScreen}
        options={{ title: 'Restorani', tabBarAccessibilityLabel: 'Lista restorana' }}
      />
      <Tab.Screen
        name="SettingsTab"
        component={SettingsScreen}
        options={{ title: 'Podešavanja', tabBarAccessibilityLabel: 'Podešavanja aplikacije' }}
      />
    </Tab.Navigator>
  );
}

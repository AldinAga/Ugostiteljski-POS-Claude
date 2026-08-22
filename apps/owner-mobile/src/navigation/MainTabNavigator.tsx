import React from 'react';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Ionicons } from '@expo/vector-icons';
import { DashboardScreen } from '../screens/DashboardScreen';
import { RestaurantsScreen } from '../screens/RestaurantsScreen';
import { ReportsScreen } from '../screens/ReportsScreen';
import { AlertsScreen } from '../screens/AlertsScreen';
import { SettingsScreen } from '../screens/SettingsScreen';
import { useTheme } from '../stores/ThemeContext';
import { MainTabParamList } from '../types';

const Tab = createBottomTabNavigator<MainTabParamList>();

export function MainTabNavigator() {
  const { theme } = useTheme();

  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color, size }) => {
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

          return <Ionicons name={iconName} size={size} color={color} />;
        },
        tabBarActiveTintColor: theme.colors.primary,
        tabBarInactiveTintColor: theme.colors.textSecondary,
        tabBarStyle: {
          backgroundColor: theme.colors.surface,
          borderTopColor: theme.colors.border,
        },
        tabBarLabelStyle: {
          fontSize: 12,
        },
        headerShown: false,
      })}
    >
      <Tab.Screen
        name="DashboardTab"
        component={DashboardScreen}
        options={{ title: 'Pocetna', tabBarAccessibilityLabel: 'Pocetna strana' }}
      />
      <Tab.Screen
        name="ReportsTab"
        component={ReportsScreen}
        options={{ title: 'Izvestaji', tabBarAccessibilityLabel: 'Izvestaji o prodaji' }}
      />
      <Tab.Screen
        name="AlertsTab"
        component={AlertsScreen}
        options={{ title: 'Upozorenja', tabBarAccessibilityLabel: 'Upozorenja i obavestenja' }}
      />
      <Tab.Screen
        name="RestaurantsTab"
        component={RestaurantsScreen}
        options={{ title: 'Restorani', tabBarAccessibilityLabel: 'Lista restorana' }}
      />
      <Tab.Screen
        name="SettingsTab"
        component={SettingsScreen}
        options={{ title: 'Podesavanja', tabBarAccessibilityLabel: 'Podesavanja aplikacije' }}
      />
    </Tab.Navigator>
  );
}

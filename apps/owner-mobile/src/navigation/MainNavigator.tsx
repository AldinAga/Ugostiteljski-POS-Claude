import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { MainTabNavigator } from './MainTabNavigator';
import { InventoryScreen } from '../screens/InventoryScreen';
import { ProfileScreen } from '../screens/ProfileScreen';
import { useTheme } from '../stores/ThemeContext';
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

  return (
    <Stack.Navigator
      screenOptions={{
        headerStyle: { backgroundColor: theme.colors.surface },
        headerTintColor: theme.colors.text,
        headerTitleStyle: { color: theme.colors.text },
      }}
    >
      <Stack.Screen name="Tabs" component={MainTabNavigator} options={{ headerShown: false }} />
      <Stack.Screen
        name="Inventory"
        component={InventoryScreen}
        options={{ title: 'Zalihe', headerBackTitle: 'Nazad' }}
      />
      <Stack.Screen
        name="Profile"
        component={ProfileScreen}
        options={{ title: 'Profil', headerBackTitle: 'Nazad' }}
      />
    </Stack.Navigator>
  );
}

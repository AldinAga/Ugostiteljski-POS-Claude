import React, { useEffect, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { brandingApi, type RestaurantBranding } from '../api/brandingApi';
import { useTheme } from '../stores/ThemeContext';

/**
 * The signed-in restaurant's logo and name above the dashboard greeting. Read again whenever the
 * owner switches restaurant (tenantId changes). It only decorates the screen, so a failed call or
 * a broken image shows nothing rather than an error.
 */
export function RestaurantBrand({ tenantId }: { tenantId: string | undefined }) {
  const { theme } = useTheme();
  const [brand, setBrand] = useState<RestaurantBranding | null>(null);
  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    if (!tenantId) return;
    let alive = true;
    setLogoFailed(false);
    brandingApi
      .own()
      .then((loaded) => alive && setBrand(loaded))
      .catch(() => alive && setBrand(null));
    return () => {
      alive = false;
    };
  }, [tenantId]);

  if (!brand) return null;
  const showLogo = Boolean(brand.logoUrl) && !logoFailed;

  return (
    <View style={styles.row} accessibilityRole="header" accessibilityLabel={brand.name}>
      {showLogo && (
        <Image
          source={{ uri: brand.logoUrl as string }}
          style={[
            styles.logo,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
          resizeMode="contain"
          onError={() => setLogoFailed(true)}
          accessibilityIgnoresInvertColors
        />
      )}
      <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={1}>
        {brand.name}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 8,
  },
  logo: {
    width: 48,
    height: 48,
    borderRadius: 14,
    borderWidth: 1,
  },
  name: {
    flexShrink: 1,
    fontSize: 17,
    fontWeight: '700',
  },
});

# @ugostiteljski/ui-mobile

Shared UI components for React Native applications - Ugostiteljski POS System

## Installation

```bash
npm install @ugostiteljski/ui-mobile
```

## Peer Dependencies

- react >= 18.0.0
- react-native >= 0.70.0
- react-native-safe-area-context >= 4.0.0

## Quick Start

```tsx
import { ThemeProvider, Button, TextInput, Screen } from '@ugostiteljski/ui-mobile';

export default function App() {
  return (
    <ThemeProvider>
      <Screen title="My App">
        <TextInput label="Email" placeholder="Enter email" />
        <Button title="Submit" onPress={() => console.log('Pressed')} />
      </Screen>
    </ThemeProvider>
  );
}
```

## Components

### Theme System

```tsx
import { ThemeProvider, useTheme, lightColors, darkColors } from '@ugostiteljski/ui-mobile';

// Wrap your app
<ThemeProvider initialMode="light">
  <App />
</ThemeProvider>

// Use theme in components
const { theme, isDark, toggleTheme } = useTheme();
```

### Base Components

- **Button** - Primary, secondary, outline, ghost, danger variants
- **TextInput** - Filled, outlined, underlined variants with validation
- **Select/Picker** - Modal-based dropdown selection
- **Modal** - Flexible modal with footer actions
- **Alert** - Info, success, warning, error variants
- **Toast/Notification** - Auto-dismissing notifications
- **LoadingSpinner** - Fullscreen or inline loading
- **Card** - Elevated, outlined, filled variants
- **Badge** - Status indicators with variants
- **Header** - App header with back button support

### Layout Components

- **Screen** - Full-screen wrapper with header, safe area, keyboard handling
- **SafeAreaWrapper** - Safe area handling
- **KeyboardAvoidingViewWrapper** - Keyboard-aware views
- **ScrollViewWrapper** - ScrollView with pull-to-refresh support

### Utilities

```tsx
import { 
  formatCurrency, 
  formatDate, 
  required, 
  email, 
  validateForm 
} from '@ugostiteljski/ui-mobile';

// Formatters
formatCurrency(1234.56); // "1.234,56 €"
formatDate(new Date()); // "10.08.2026"

// Validators
const errors = validateForm(values, {
  email: [required(), email()],
  password: [required(), minLength(8)],
});
```

## Dark Mode

The theme system automatically detects system preference. You can also manually toggle:

```tsx
const { isDark, toggleTheme, setMode } = useTheme();

// Toggle
<Button title={isDark ? 'Light' : 'Dark'} onPress={toggleTheme} />

// Set specific mode
<Button title="Light" onPress={() => setMode('light')} />
```

## Customization

Extend theme colors:

```tsx
import { createTheme, lightColors } from '@ugostiteljski/ui-mobile';

const customColors = {
  ...lightColors,
  primary: '#YOUR_BRAND_COLOR',
};

const customTheme = createTheme(customColors, typography);
```

## License

MIT

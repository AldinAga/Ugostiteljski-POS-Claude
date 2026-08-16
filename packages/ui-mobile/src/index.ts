// Theme exports
export { ThemeProvider, useTheme } from './theme/ThemeProvider';
export { lightColors, darkColors } from './theme/colors';
export type { Colors } from './theme/colors';
export { typography, typographyDark } from './theme/typography';
export type { Typography } from './theme/typography';
export { createTheme } from './theme/theme';
export type { Theme, ThemeMode, NamedStyles } from './theme/theme';

// Base components
export {
  Button,
  TextInput,
  Select,
  Modal,
  Alert,
  ToastProvider,
  useToast,
  LoadingSpinner,
  Card,
  Badge,
  Header,
} from './components/base';
export type {
  ButtonVariant,
  ButtonSize,
  TextInputVariant,
  SelectOption,
  ModalSize,
  AlertVariant,
  ToastVariant,
  ToastPosition,
  SpinnerSize,
  BadgeVariant,
  BadgeSize,
} from './components/base';

// Layout components
export {
  SafeAreaWrapper,
  KeyboardAvoidingViewWrapper,
  ScrollViewWrapper,
  Screen,
} from './components/layout';

// Utilities
export * from './utils';

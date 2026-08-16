/**
 * Common types for ui-web package
 */

/**
 * Supported React versions
 */
export type ReactVersion = '18' | '19';

/**
 * Base component props
 */
export interface BaseComponentProps {
  className?: string;
  children?: React.ReactNode;
}

/**
 * Size variants for components
 */
export type Size = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

/**
 * Color variants
 */
export type ColorVariant =
  | 'primary'
  | 'secondary'
  | 'success'
  | 'danger'
  | 'warning'
  | 'info'
  | 'neutral';

/**
 * Button-specific types
 */
export type ButtonVariant = 'solid' | 'outline' | 'ghost' | 'link';
export type ButtonSize = 'sm' | 'md' | 'lg' | 'xl';

/**
 * Input types
 */
export type InputVariant = 'default' | 'error' | 'success';

/**
 * Badge variants
 */
export type BadgeVariant = 'solid' | 'outline' | 'soft';

/**
 * POS-specific types
 */
export interface Product {
  id: string;
  name: string;
  price: number;
  unit?: string;
  categoryId: string;
  imageUrl?: string;
  barcode?: string;
}

export interface OrderItem {
  id: string;
  productId: string;
  product: Product;
  quantity: number;
  unitPrice: number;
  notes?: string;
  modifiers?: string[];
}

export interface Order {
  id: string;
  tableId?: string;
  items: OrderItem[];
  total: number;
  status: 'pending' | 'preparing' | 'ready' | 'completed' | 'cancelled';
  createdAt: Date;
  updatedAt: Date;
}

/**
 * KDS-specific types
 */
export type TicketStatus = 'new' | 'preparing' | 'ready' | 'completed';

export interface KDSTicket {
  id: string;
  orderNumber: string;
  tableNumber?: string;
  items: TicketItem[];
  status: TicketStatus;
  priority: 'normal' | 'high' | 'urgent';
  createdAt: Date;
  completedAt?: Date;
  preparationTime?: number; // in seconds
}

export interface TicketItem {
  id: string;
  productName: string;
  quantity: number;
  modifiers?: string[];
  notes?: string;
  status: 'pending' | 'preparing' | 'ready';
}

/**
 * Theme types
 */
export type ThemeMode = 'light' | 'dark' | 'system';

export interface ThemeColors {
  primary: string;
  primaryLight: string;
  primaryDark: string;
  secondary: string;
  success: string;
  danger: string;
  warning: string;
  info: string;
  neutral: string;
  background: string;
  surface: string;
  text: string;
  textSecondary: string;
  border: string;
  borderLight: string;
}

export interface Theme {
  mode: ThemeMode;
  colors: ThemeColors;
  spacing: {
    xs: string;
    sm: string;
    md: string;
    lg: string;
    xl: string;
  };
  borderRadius: {
    sm: string;
    md: string;
    lg: string;
    full: string;
  };
  fontSize: {
    xs: string;
    sm: string;
    md: string;
    lg: string;
    xl: string;
    xxl: string;
  };
}

// Modifikatori jela (grupe opcija). Backend: /catalog/modifier-groups, /catalog/modifiers.
export interface Modifier {
  id: string;
  groupId: string;
  name: string;
  /** Doplata u minor jedinicama (integer), može biti negativna. */
  priceDeltaMinor: number;
  isDefault: boolean;
  displayOrder: number;
  isActive: boolean;
}

export interface ModifierGroup {
  id: string;
  code: string;
  name: string;
  minSelect: number;
  maxSelect: number | null;
  isRequired: boolean;
  displayOrder: number;
  isActive: boolean;
  modifiers: Modifier[];
}

export interface ModifierInput {
  name: string;
  priceDeltaMinor?: number;
  isDefault?: boolean;
  displayOrder?: number;
}

export interface CreateModifierGroupInput {
  code: string;
  name: string;
  minSelect?: number;
  /** null = neograničeno; izostavljeno = podrazumevano 1 (backend). */
  maxSelect?: number | null;
  isRequired?: boolean;
  modifiers?: ModifierInput[];
}

export interface UpdateModifierGroupInput {
  code?: string;
  name?: string;
  minSelect?: number;
  /** null = neograničeno; izostavljeno = ne diraj (backend). */
  maxSelect?: number | null;
  isRequired?: boolean;
  displayOrder?: number;
  isActive?: boolean;
}

export interface UpdateModifierInput {
  name?: string;
  priceDeltaMinor?: number;
  isDefault?: boolean;
  displayOrder?: number;
  isActive?: boolean;
}

/** GET /catalog/products vraća i aktivne dodeljene grupe. */
export interface ProductModifierGroupRef {
  id: string;
}

/**
 * Polja koja GET /catalog/products dodaje artiklu. assignedModifierGroupIds stiže samo osoblju
 * i sadrži sve dodeljene grupe, i sakrivene; modifierGroups su samo aktivne (prikaz za POS).
 */
export interface ProductModifierFields {
  modifierGroups?: ProductModifierGroupRef[];
  assignedModifierGroupIds?: string[];
}

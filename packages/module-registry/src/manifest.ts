/**
 * POS module manifest.
 *
 * WHY: Centralni admin is the parent of the POS and shows its modules as On/Off switches, so it
 * must be told which modules exist. The registry in this package is the single source of truth
 * for keys and dependencies; this file only adds what the parent needs on top (Serbian labels,
 * core/remote_toggle flags, limit types). Deriving the manifest instead of hand-maintaining a
 * second list means a module added to the registry cannot be forgotten in the published one.
 *
 * The shape is the body of `POST /v1/products/:key/manifests`. It is defined locally on purpose:
 * the POS has no dependency on the platform packages, and the parent rejects unknown fields, so
 * the type below must list exactly the accepted ones.
 */

import { ALL_MODULES } from './registry';
import type { ModuleKey } from './types';

export interface ManifestModule {
  key: string;
  name: string;
  description?: string;
  depends_on: string[];
  core: boolean;
  remote_toggle: boolean;
  required_by_profile: string[];
}

export interface ManifestLimitType {
  key: string;
  name: string;
  unit: string;
}

export interface ProductManifest {
  /** Semver; the parent requires it to be strictly greater than the highest published one. */
  version: string;
  modules: ManifestModule[];
  limit_types: ManifestLimitType[];
  expiry_modes: Array<'hard_lock' | 'safe_mode'>;
}

/**
 * Modules the restaurant can never run without. The parent shows them locked On and refuses to
 * let a core module depend on a non-core one, so this set must stay closed under dependencies.
 */
const CORE_MODULES: ReadonlySet<ModuleKey> = new Set<ModuleKey>([
  'identity',
  'tenancy',
  'modules',
  'subscription',
]);

/** Serbian (latin) label and description shown in Centralni admin. Keyed by registry key. */
const LABELS: Record<ModuleKey, { name: string; description: string }> = {
  identity: { name: 'Identitet i pristup', description: 'Prijava, uloge i dozvole zaposlenih.' },
  tenancy: { name: 'Više lokala', description: 'Razdvajanje podataka po restoranu i lokaciji.' },
  devices: {
    name: 'Uređaji',
    description: 'Povezivanje i upravljanje kasama, ekranima i štampačima.',
  },
  modules: {
    name: 'Upravljanje modulima',
    description: 'Uključivanje i isključivanje modula u lokalu.',
  },
  subscription: { name: 'Pretplata i licenca', description: 'Status pretplate i licence lokala.' },
  catalog: { name: 'Meni i artikli', description: 'Artikli, cene, kategorije i meni lokala.' },
  orders: { name: 'Narudžbine', description: 'Otvaranje, izmena i zatvaranje narudžbina.' },
  payments: { name: 'Plaćanja', description: 'Naplata računa gotovinom i karticom.' },
  cash: {
    name: 'Kasa i gotovina',
    description: 'Otvaranje i zatvaranje smene i evidencija gotovine.',
  },
  receipts: { name: 'Računi', description: 'Izdavanje i štampa računa.' },
  production: { name: 'Kuhinja i šank', description: 'Prikaz porudžbina u kuhinji i na šanku.' },
  inventory: { name: 'Magacin', description: 'Zalihe, normativi i popis robe.' },
  procurement: { name: 'Nabavka', description: 'Narudžbine dobavljačima i prijem robe.' },
  fiscalization: {
    name: 'Fiskalizacija',
    description: 'Fiskalni računi i usklađenost sa propisima.',
  },
  analytics: { name: 'Izveštaji', description: 'Promet, prodaja i analitika poslovanja.' },
  notifications: { name: 'Obaveštenja', description: 'Obaveštenja zaposlenima i vlasniku.' },
  audit: { name: 'Evidencija radnji', description: 'Dnevnik izmena i osetljivih radnji.' },
  delivery: {
    name: 'Dostava (Wolt/Glovo)',
    description: 'Prijem narudžbina sa platformi za dostavu.',
  },
};

const LIMIT_TYPES: ManifestLimitType[] = [
  { key: 'locations', name: 'Lokacije', unit: 'lokacija' },
  { key: 'devices', name: 'Uređaji', unit: 'uređaja' },
  { key: 'users', name: 'Korisnici', unit: 'korisnika' },
];

export function buildPosManifest(version: string): ProductManifest {
  const modules: ManifestModule[] = (Object.keys(ALL_MODULES) as ModuleKey[]).map((key) => {
    const core = CORE_MODULES.has(key);
    return {
      key,
      name: LABELS[key].name,
      description: LABELS[key].description,
      depends_on: [...ALL_MODULES[key].dependencies],
      core,
      // Centralni admin locks the switch of any module with remote_toggle=false, so only the
      // four core modules may be false; every other module must stay switchable from there.
      remote_toggle: !core,
      required_by_profile: [],
    };
  });

  return {
    version,
    modules,
    limit_types: LIMIT_TYPES.map((l) => ({ ...l })),
    // The POS refuses business actions after expiry (402 subscription_expired), after a block
    // (402 licence_blocked: suspended, or a defensive revoked/cancelled) and without entitlement
    // (402 no_entitlement; Central Admin sends a cancelled subscription as status none). There is
    // no read-only "safe mode" for the manifest, so offering it would promise what it does not do.
    expiry_modes: ['hard_lock'],
  };
}

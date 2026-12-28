import type { NotificationRule, UpdateRuleBody } from '../api/notificationsApi';
import { currentWriteBlock, licenceRefusalText } from '../licence/licenceLock';
import type { Permission, PushStatus } from '../push/pushRegistration';

/**
 * Owner push preferences, stored as notification RULES (PATCH /notification-rules/:id).
 * Pure logic: network and native calls are injected so it is testable in node.
 */

export type PrefKey = 'voidAboveThreshold' | 'lowSales' | 'dailySummary';

export interface PrefDef {
  key: PrefKey;
  eventType: string;
  label: string;
  description: string;
  /** Set when the rule carries an amount threshold (integer minor units). */
  threshold?: { field: string; op: 'gte' };
}

export const PREF_DEFS: PrefDef[] = [
  {
    key: 'voidAboveThreshold',
    eventType: 'payment.voided',
    label: 'Storno iznad praga',
    description: 'Obaveštenje kad se uplata stornira na iznos veći od zadatog',
    threshold: { field: 'amountMinor', op: 'gte' },
  },
  {
    key: 'lowSales',
    eventType: 'sales.below_expected',
    label: 'Prodaja ispod očekivanja',
    description: 'Obaveštenje kad je promet ispod uobičajenog za to doba dana',
  },
  {
    key: 'dailySummary',
    eventType: 'sales.daily_summary',
    label: 'Dnevni rezime',
    description: 'Jedno obaveštenje dnevno sa prometom',
  },
];

export type PrefResult = { ok: true; rule: NotificationRule } | { ok: false; reason: string };

/**
 * Whole RSD typed by the user -> integer minor units (para). Decimals are
 * refused instead of rounded so a threshold is never a float.
 */
export function parseRsdToMinor(text: string): number | null {
  const cleaned = text.replace(/[\s.]/g, '');
  if (!/^\d{1,9}$/.test(cleaned)) return null;
  const rsd = Number(cleaned);
  return rsd > 0 ? rsd * 100 : null;
}

export function formatMinorAsRsd(minor: number): string {
  const whole = Math.floor(minor / 100);
  const rest = minor % 100;
  return rest === 0 ? String(whole) : `${whole},${String(rest).padStart(2, '0')}`;
}

export function findRule(
  rules: NotificationRule[],
  eventType: string
): NotificationRule | undefined {
  return rules.find((r) => r.eventType === eventType);
}

/** Current threshold of a rule in minor units, or null when none is set. */
export function readThresholdMinor(rule: NotificationRule, field: string): number | null {
  const list = Array.isArray(rule.conditions) ? rule.conditions : [rule.conditions];
  for (const c of list) {
    if (c && typeof c === 'object' && (c as { field?: unknown }).field === field) {
      const v = (c as { value?: unknown }).value;
      return typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
    }
  }
  return null;
}

export function isPushOn(rule: NotificationRule): boolean {
  return rule.enabled && rule.channels.includes('push');
}

export interface PrefDeps {
  pushStatus: PushStatus | null;
  getPermission(): Promise<Permission>;
  updateRule(ruleId: string, body: UpdateRuleBody): Promise<NotificationRule>;
}

/** Serbian reason why push cannot be switched on, or null when it can. */
export function pushBlockedReason(status: PushStatus | null): string | null {
  switch (status?.state) {
    case 'registered':
      return null;
    case 'denied':
      return 'Obaveštenja su isključena u podešavanjima telefona. Uključite ih tamo, pa pokušajte ponovo.';
    case 'permission_needed':
      return 'Dozvola za obaveštenja još nije data. Dozvolite je kad telefon pita.';
    case 'not_entitled':
      return 'Obaveštenja nisu u vašem paketu (Starter i više).';
    case 'unavailable':
      return `Push obaveštenja trenutno nisu dostupna: ${status.reason}.`;
    case 'error':
      return `Telefon nije prijavljen za push obaveštenja: ${status.reason}.`;
    default:
      return 'Prijava telefona za push obaveštenja još traje. Pokušajte ponovo za nekoliko sekundi.';
  }
}

/**
 * Turns one preference on or off. Never reports success unless the server
 * accepted the change AND (when enabling) this phone can really receive push.
 */
export async function setPref(
  deps: PrefDeps,
  def: PrefDef,
  rule: NotificationRule | undefined,
  enabled: boolean,
  thresholdMinor?: number
): Promise<PrefResult> {
  // Locked licence: refuse before any permission check or request, and never report success.
  const block = currentWriteBlock();
  if (block) return { ok: false, reason: block.text };
  if (!rule) {
    return { ok: false, reason: 'Ovo obaveštenje server još ne podržava.' };
  }
  const body: UpdateRuleBody = { enabled };
  if (enabled) {
    const blocked = pushBlockedReason(deps.pushStatus);
    if (blocked) return { ok: false, reason: blocked };
    // The registration status can be stale: the user may have revoked it since.
    if ((await deps.getPermission()) !== 'granted') {
      return {
        ok: false,
        reason: 'Dozvola za obaveštenja nije data. Uključite je u podešavanjima telefona.',
      };
    }
    body.channels = rule.channels.includes('push') ? rule.channels : [...rule.channels, 'push'];
    if (def.threshold) {
      if (
        thresholdMinor === undefined ||
        !Number.isSafeInteger(thresholdMinor) ||
        thresholdMinor <= 0
      ) {
        return { ok: false, reason: 'Unesite prag kao ceo iznos u RSD, veći od nule.' };
      }
      body.conditions = {
        field: def.threshold.field,
        op: def.threshold.op,
        value: thresholdMinor,
      };
    }
  }
  try {
    return { ok: true, rule: await deps.updateRule(rule.id, body) };
  } catch (err) {
    return {
      ok: false,
      reason:
        licenceRefusalText(err) ??
        (err instanceof Error && err.message ? err.message : 'Čuvanje nije uspelo.'),
    };
  }
}

/** Text for a failed rule load: the licence reason on 402, else the server message. */
export function loadErrorText(err: unknown): string {
  return (
    licenceRefusalText(err) ??
    (err instanceof Error && err.message ? err.message : 'Učitavanje podešavanja nije uspelo.')
  );
}

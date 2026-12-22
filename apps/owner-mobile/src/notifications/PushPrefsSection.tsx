import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Switch,
  TextInput,
  Pressable,
  ActivityIndicator,
} from 'react-native';
import { useTheme } from '../stores/ThemeContext';
import { usePushStatus } from '../stores/PushStatusContext';
import { notificationsApi, type NotificationRule } from '../api/notificationsApi';
import { expoPushDeps } from '../push/expoPushDeps';
import { registerPush } from '../push/pushRegistration';
import {
  PREF_DEFS,
  findRule,
  formatMinorAsRsd,
  isPushOn,
  parseRsdToMinor,
  readThresholdMinor,
  setPref,
  type PrefDef,
} from './rulePrefs';

/** Settings block for choosing which events send a push. Rendered only behind config.features.push. */
export function PushPrefsSection() {
  const { theme } = useTheme();
  const { status, setStatus } = usePushStatus();
  const [rules, setRules] = useState<NotificationRule[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    notificationsApi
      .listRules()
      .then(setRules)
      .catch((err: unknown) =>
        setLoadError(
          err instanceof Error && err.message ? err.message : 'Učitavanje podešavanja nije uspelo.'
        )
      );
  }, []);
  useEffect(load, [load]);

  const replace = (next: NotificationRule) =>
    setRules((cur) => (cur ?? []).map((r) => (r.id === next.id ? next : r)));

  if (loadError) {
    return (
      <View style={styles.block}>
        <Text style={[styles.error, { color: theme.colors.error }]} accessibilityRole="alert">
          {loadError}
        </Text>
        <Pressable
          onPress={load}
          style={styles.retry}
          accessibilityRole="button"
          accessibilityLabel="Pokušaj ponovo"
        >
          <Text style={{ color: theme.colors.primary, fontWeight: '600' }}>Pokušaj ponovo</Text>
        </Pressable>
      </View>
    );
  }
  if (!rules) {
    return (
      <View style={styles.block} accessibilityLabel="Učitavanje podešavanja obaveštenja">
        <ActivityIndicator color={theme.colors.primary} />
      </View>
    );
  }

  return (
    <View>
      {PREF_DEFS.map((def) => (
        <PrefRow
          key={def.key}
          def={def}
          rule={findRule(rules, def.eventType)}
          onSaved={replace}
          pushStatus={status}
          setPushStatus={setStatus}
        />
      ))}
    </View>
  );
}

function PrefRow(props: {
  def: PrefDef;
  rule: NotificationRule | undefined;
  onSaved: (r: NotificationRule) => void;
  pushStatus: ReturnType<typeof usePushStatus>['status'];
  setPushStatus: ReturnType<typeof usePushStatus>['setStatus'];
}) {
  const { def, rule, onSaved, pushStatus, setPushStatus } = props;
  const { theme } = useTheme();
  const stored = rule && def.threshold ? readThresholdMinor(rule, def.threshold.field) : null;
  const [text, setText] = useState(stored === null ? '' : formatMinorAsRsd(stored));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const on = rule ? isPushOn(rule) : false;

  const apply = async (enabled: boolean) => {
    setMessage(null);
    const minor = def.threshold ? parseRsdToMinor(text) : null;
    setBusy(true);
    // The OS permission dialog appears only here, when the owner switches a notification on.
    let current = pushStatus;
    if (enabled && current?.state !== 'registered') {
      current = await registerPush(expoPushDeps(), { ask: true });
      setPushStatus(current);
    }
    const res = await setPref(
      {
        pushStatus: current,
        getPermission: expoPushDeps().getPermission,
        updateRule: notificationsApi.updateRule,
      },
      def,
      rule,
      enabled,
      minor ?? undefined
    );
    setBusy(false);
    if (res.ok) onSaved(res.rule);
    else setMessage(res.reason);
  };

  return (
    <View style={[styles.row, { borderColor: theme.colors.border }]}>
      <View style={styles.line}>
        <View style={styles.info}>
          <Text style={[styles.label, { color: theme.colors.text }]}>{def.label}</Text>
          <Text style={[styles.desc, { color: theme.colors.textSecondary }]}>
            {def.description}
          </Text>
        </View>
        <Switch
          value={on}
          disabled={busy}
          onValueChange={(v) => void apply(v)}
          accessibilityRole="switch"
          accessibilityLabel={def.label}
          accessibilityState={{ checked: on, disabled: busy }}
          style={styles.switch}
        />
      </View>
      {def.threshold ? (
        <View style={styles.thresholdBox}>
          <Text style={[styles.desc, { color: theme.colors.textSecondary }]}>
            Prag u RSD (ceo iznos)
          </Text>
          <TextInput
            value={text}
            onChangeText={setText}
            keyboardType="number-pad"
            placeholder="npr. 3000"
            placeholderTextColor={theme.colors.textSecondary}
            accessibilityLabel={`${def.label}: prag u dinarima`}
            style={[
              styles.input,
              {
                color: theme.colors.text,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.background,
              },
            ]}
          />
          {on ? (
            <Pressable
              onPress={() => void apply(true)}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel="Sačuvaj prag"
              accessibilityState={{ disabled: busy }}
              style={styles.retry}
            >
              <Text style={{ color: theme.colors.primary, fontWeight: '600' }}>Sačuvaj prag</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {!rule ? (
        <Text style={[styles.desc, { color: theme.colors.textSecondary }]}>
          Server još ne podržava ovo obaveštenje.
        </Text>
      ) : null}
      {message ? (
        <Text style={[styles.error, { color: theme.colors.error }]} accessibilityRole="alert">
          {message}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: { padding: 16, gap: 8 },
  row: { padding: 16, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  line: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  info: { flex: 1, gap: 4 },
  label: { fontSize: 16, fontWeight: '500' },
  desc: { fontSize: 13, lineHeight: 18 },
  error: { fontSize: 13, lineHeight: 18 },
  switch: { minHeight: 44, minWidth: 44 },
  thresholdBox: { gap: 6 },
  input: { minHeight: 44, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, fontSize: 16 },
  retry: { minHeight: 44, justifyContent: 'center' },
});

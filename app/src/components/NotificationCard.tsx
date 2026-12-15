/** 设置页「通知推送」卡片：桌面原生通知 + Bark（iOS）+ 通用 Webhook + 免打扰与账号筛选 */
import { useEffect, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { Account, Api, NotificationSettings } from '../api';
import { SolidButton } from './Buttons';
import { font, hairline, radius, type Palette, type Shadows } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';
import {
  browserNotificationPermission,
  requestBrowserNotificationPermission,
  showDesktopNotification,
} from '../webShell';

const INITIAL: NotificationSettings = {
  enabled: true,
  desktopEnabled: true,
  barkUrl: '',
  webhookUrl: '',
  quietEnabled: false,
  quietStart: '23:00',
  quietEnd: '07:30',
  accountIds: null,
  mergeThreshold: 5,
};

export default function NotificationCard({ api, accounts }: { api: Api; accounts: Account[] }) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const [form, setForm] = useState<NotificationSettings>(INITIAL);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<null | 'save' | 'test'>(null);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [perm, setPerm] = useState(() => browserNotificationPermission());

  useEffect(() => {
    let active = true;
    void api
      .notificationSettings()
      .then((s) => {
        if (active) {
          setForm(s);
          setLoaded(true);
        }
      })
      .catch(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [api]);

  function toggleAccount(accId: string) {
    setForm((cur) => {
      // null 表示全部开启；首次点选单个账号时转为明确列表（排除被点掉的那个）
      const allIds = accounts.map((a) => a.id);
      const current = cur.accountIds === null ? new Set(allIds) : new Set(cur.accountIds);
      if (current.has(accId)) current.delete(accId);
      else current.add(accId);
      const next = [...current];
      return { ...cur, accountIds: next.length === 0 || next.length === allIds.length ? null : next };
    });
  }

  async function save() {
    setBusy('save');
    setMsg(null);
    try {
      const saved = await api.saveNotificationSettings(form);
      setForm(saved);
      setMsg({ tone: 'ok', text: '通知推送设置已保存（推送地址已加密存储在后端）' });
    } catch (e) {
      setMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    setBusy('test');
    setMsg(null);
    try {
      const res = await api.testNotification(form);
      if (form.desktopEnabled && Platform.OS === 'web') {
        showDesktopNotification({
          title: '邮件助理 · 测试通知',
          body: '桌面通知工作正常。',
        });
      }
      const parts: string[] = [];
      if (res.channels?.desktop) parts.push('桌面通知已触发');
      if (res.channels?.bark) parts.push(res.channels.bark.ok ? 'Bark 发送成功' : `Bark 失败：${res.channels.bark.error}`);
      if (res.channels?.webhook) {
        parts.push(res.channels.webhook.ok ? 'Webhook 发送成功' : `Webhook 失败：${res.channels.webhook.error}`);
      }
      if (parts.length === 0) parts.push('未启用任何通道，请先打开桌面通知或填写 Bark / Webhook 地址');
      setMsg({ tone: res.ok ? 'ok' : 'error', text: parts.join('；') });
    } catch (e) {
      setMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function askBrowserPerm() {
    const next = await requestBrowserNotificationPermission();
    setPerm(next);
  }

  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        <Text style={styles.cardTitle}>通知推送</Text>
        <Text style={styles.cardDesc}>
          新收件箱未读邮件到达时提醒（首次同步不打扰，已按邮件 ID 去重）。iPhone 可通过免费开源 App「Bark」零成本接收锁屏推送，无需苹果开发者账号。
        </Text>
      </View>

      {!loaded ? (
        <ActivityIndicator color={colors.accent} style={{ alignSelf: 'flex-start' }} />
      ) : (
        <View style={{ gap: 14 }}>
          <View style={styles.toggles}>
            <SwitchRow label="启用新邮件通知" value={form.enabled} onChange={(v) => setForm((c) => ({ ...c, enabled: v }))} />
            <SwitchRow
              label="桌面 / 浏览器通知"
              value={form.desktopEnabled}
              onChange={(v) => setForm((c) => ({ ...c, desktopEnabled: v }))}
            />
          </View>

          {Platform.OS === 'web' && form.desktopEnabled && perm === 'default' ? (
            <View style={styles.permBanner}>
              <Text style={styles.hint}>当前在普通浏览器中运行，需授予浏览器通知权限才能弹窗。</Text>
              <Pressable accessibilityRole="button" onPress={() => void askBrowserPerm()} style={styles.secondaryBtn}>
                <Text style={styles.secondaryText}>允许浏览器通知</Text>
              </Pressable>
            </View>
          ) : null}
          {Platform.OS === 'web' && form.desktopEnabled && perm === 'denied' ? (
            <Text style={[styles.hint, { color: colors.warn }]}>
              浏览器通知权限已被拒绝，请在浏览器地址栏站点设置中重新允许。
            </Text>
          ) : null}

          <View style={styles.field}>
            <Text style={styles.label}>Bark 推送地址（iOS 推荐，可选）</Text>
            <TextInput
              style={styles.input}
              value={form.barkUrl}
              onChangeText={(v) => setForm((c) => ({ ...c, barkUrl: v }))}
              placeholder="https://api.day.app/你的设备Key"
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.hint}>填 Bark 首页显示的专属地址（支持自建 Bark 服务）。后端直接 POST 推送，App 后台关闭也能收。</Text>
          </View>

          <View style={styles.field}>
            <Text style={styles.label}>通用 Webhook 地址（可选）</Text>
            <TextInput
              style={styles.input}
              value={form.webhookUrl}
              onChangeText={(v) => setForm((c) => ({ ...c, webhookUrl: v }))}
              placeholder="https://ntfy.sh/你的主题 或 飞书/企业微信/自建 Webhook"
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Text style={styles.hint}>发送标准 JSON（含 title、body、count、accountName、messages）。单轮超 {form.mergeThreshold} 封自动合并为一条。</Text>
          </View>

          <View style={{ gap: 10 }}>
            <SwitchRow
              label="启用免打扰时段（夜间静音，不补推）"
              value={form.quietEnabled}
              onChange={(v) => setForm((c) => ({ ...c, quietEnabled: v }))}
            />
            {form.quietEnabled ? (
              <View style={styles.row}>
                <View style={[styles.field, { flex: 1 }]}>
                  <Text style={styles.label}>开始时间</Text>
                  <TextInput
                    style={styles.input}
                    value={form.quietStart}
                    onChangeText={(v) => setForm((c) => ({ ...c, quietStart: v }))}
                    placeholder="23:00"
                    placeholderTextColor={colors.faint}
                  />
                </View>
                <View style={[styles.field, { flex: 1 }]}>
                  <Text style={styles.label}>结束时间</Text>
                  <TextInput
                    style={styles.input}
                    value={form.quietEnd}
                    onChangeText={(v) => setForm((c) => ({ ...c, quietEnd: v }))}
                    placeholder="07:30"
                    placeholderTextColor={colors.faint}
                  />
                </View>
              </View>
            ) : null}
          </View>

          {accounts.length > 1 ? (
            <View style={{ gap: 6 }}>
              <Text style={styles.label}>参与通知的账号（默认全部）</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                {accounts.map((a) => {
                  const on = form.accountIds === null || form.accountIds.includes(a.id);
                  return (
                    <Pressable
                      key={a.id}
                      accessibilityRole="button"
                      onPress={() => toggleAccount(a.id)}
                      style={[
                        styles.chip,
                        on && { backgroundColor: colors.accentSoft, borderColor: colors.accent },
                      ]}
                    >
                      <Text style={[styles.chipText, on && { color: colors.accent }]}>{a.name}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <View style={styles.row}>
            <SolidButton
              label="保存推送设置"
              icon="check"
              onPress={() => void save()}
              busy={busy === 'save'}
              disabled={busy !== null}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => void test()}
              disabled={busy !== null}
              style={[styles.secondaryBtn, busy !== null && { opacity: 0.6 }]}
            >
              {busy === 'test' ? (
                <ActivityIndicator size="small" color={colors.ink2} />
              ) : (
                <Text style={styles.secondaryText}>发送测试通知</Text>
              )}
            </Pressable>
          </View>

          {msg ? (
            <Text style={[styles.msg, { color: msg.tone === 'error' ? colors.danger : colors.ok }]}>{msg.text}</Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

function SwitchRow({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value }}
      onPress={() => onChange(!value)}
      style={styles.toggleRow}
    >
      <View style={[styles.track, value && { backgroundColor: colors.accentFill, borderColor: colors.accentFill }]}>
        <View style={[styles.knob, value ? { left: 18 } : { left: 2 }]} />
      </View>
      <Text style={styles.toggleLabel}>{label}</Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette, shadow: Shadows) =>
  StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: radius.lg,
      borderWidth: hairline,
      borderColor: colors.line,
      padding: 20,
      gap: 16,
      ...shadow.card,
    },
    cardHead: { gap: 4 },
    cardTitle: { fontFamily: font.family, fontSize: 15, fontWeight: '700', color: colors.ink },
    cardDesc: { fontFamily: font.family, fontSize: 12.5, color: colors.sub, lineHeight: 19 },
    toggles: { flexDirection: 'row', flexWrap: 'wrap', gap: 16 },
    toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    track: {
      width: 36,
      height: 20,
      borderRadius: 10,
      backgroundColor: colors.surfaceAlt,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      justifyContent: 'center',
    },
    knob: { position: 'absolute', width: 14, height: 14, borderRadius: 7, backgroundColor: colors.white },
    toggleLabel: { fontFamily: font.family, fontSize: 13, color: colors.ink2 },
    permBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
      padding: 10,
      borderRadius: radius.md,
      backgroundColor: colors.surfaceAlt,
    },
    field: { gap: 5 },
    label: { fontFamily: font.family, fontSize: 12.5, fontWeight: '600', color: colors.ink2 },
    input: {
      height: 38,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surfaceAlt,
      paddingHorizontal: 11,
      fontFamily: font.family,
      fontSize: 13.5,
      color: colors.ink,
    },
    hint: { fontFamily: font.family, fontSize: 11.5, color: colors.faint, lineHeight: 17 },
    row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10 },
    chip: {
      height: 28,
      paddingHorizontal: 10,
      borderRadius: radius.pill,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surfaceAlt,
      alignItems: 'center',
      justifyContent: 'center',
    },
    chipText: { fontFamily: font.family, fontSize: 12, color: colors.ink2, fontWeight: '500' },
    secondaryBtn: {
      height: 36,
      paddingHorizontal: 14,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    secondaryText: { fontFamily: font.family, fontSize: 13, fontWeight: '600', color: colors.ink2 },
    msg: { fontFamily: font.family, fontSize: 12.5, lineHeight: 18 },
  });

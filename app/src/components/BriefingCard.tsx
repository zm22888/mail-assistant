/** 设置页「晨报 AI 汇总」卡片：OpenAI 兼容接口 / 本地规则模式 + 每日定时 + 推送联动 */
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { Account, Api, BriefingMode, BriefingSettings } from '../api';
import { SolidButton } from './Buttons';
import { font, hairline, radius, type Palette, type Shadows } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

const INITIAL: BriefingSettings = {
  enabled: false,
  mode: 'llm',
  scheduleTime: '08:00',
  windowHours: 24,
  onlyUnread: false,
  accountIds: null,
  pushNotify: true,
  apiBaseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  customPrompt: '',
  hasApiKey: false,
  apiKeyMask: null,
};

const AI_PRESETS: { label: string; baseUrl: string; model: string }[] = [
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Gemini 兼容', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
];

const WINDOWS = [12, 24, 48, 72];

export default function BriefingCard({ api, accounts }: { api: Api; accounts: Account[] }) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const [form, setForm] = useState<BriefingSettings>(INITIAL);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<null | 'save' | 'generate'>(null);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void api
      .briefingSettings()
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
      const allIds = accounts.map((a) => a.id);
      const current = cur.accountIds === null ? new Set(allIds) : new Set(cur.accountIds);
      if (current.has(accId)) current.delete(accId);
      else current.add(accId);
      const next = [...current];
      return { ...cur, accountIds: next.length === 0 || next.length === allIds.length ? null : next };
    });
  }

  async function save(clearApiKey = false) {
    setBusy('save');
    setMsg(null);
    try {
      const saved = await api.saveBriefingSettings({
        enabled: form.enabled,
        mode: form.mode,
        scheduleTime: form.scheduleTime,
        windowHours: form.windowHours,
        onlyUnread: form.onlyUnread,
        accountIds: form.accountIds,
        pushNotify: form.pushNotify,
        apiBaseUrl: form.apiBaseUrl,
        model: form.model,
        customPrompt: form.customPrompt,
        ...(clearApiKey ? { clearApiKey: true } : apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      setForm(saved);
      setApiKeyInput('');
      setMsg({
        tone: 'ok',
        text: clearApiKey ? '已清除保存的 AI API Key' : '晨报配置已保存（API Key 已加密存储在后端）',
      });
    } catch (e) {
      setMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  async function generateNow() {
    setBusy('generate');
    setMsg(null);
    try {
      // 先保存未提交的表单修改，避免用户改完配置点生成还用的是旧值
      const saved = await api.saveBriefingSettings({
        enabled: form.enabled,
        mode: form.mode,
        scheduleTime: form.scheduleTime,
        windowHours: form.windowHours,
        onlyUnread: form.onlyUnread,
        accountIds: form.accountIds,
        pushNotify: form.pushNotify,
        apiBaseUrl: form.apiBaseUrl,
        model: form.model,
        customPrompt: form.customPrompt,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      setForm(saved);
      setApiKeyInput('');
      const b = await api.generateBriefing();
      setMsg({
        tone: 'ok',
        text: `晨报已生成（覆盖 ${b.messageCount} 封邮件）：${b.headline}${b.pushed ? '（已同步推送）' : ''}`,
      });
    } catch (e) {
      setMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  }

  const setMode = (mode: BriefingMode) => setForm((c) => ({ ...c, mode }));

  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        <Text style={styles.cardTitle}>晨报 AI 汇总</Text>
        <Text style={styles.cardDesc}>
          每天定时或随时一键整理近期收件箱邮件，提炼重点待办与分类概览，并可复用上方通知通道自动推送。兼容任意 OpenAI 格式接口，也可零成本切换「本地规则」离线模式。
        </Text>
      </View>

      {!loaded ? (
        <ActivityIndicator color={colors.accent} style={{ alignSelf: 'flex-start' }} />
      ) : (
        <View style={{ gap: 14 }}>
          <View style={styles.toggles}>
            <SwitchRow
              label="每日自动生成晨报"
              value={form.enabled}
              onChange={(v) => setForm((c) => ({ ...c, enabled: v }))}
            />
            <SwitchRow
              label="仅汇总未读邮件"
              value={form.onlyUnread}
              onChange={(v) => setForm((c) => ({ ...c, onlyUnread: v }))}
            />
            <SwitchRow
              label="生成后推送到通知通道"
              value={form.pushNotify}
              onChange={(v) => setForm((c) => ({ ...c, pushNotify: v }))}
            />
          </View>

          <View style={styles.row}>
            <View style={[styles.field, { width: 130 }]}>
              <Text style={styles.label}>每日触发时间</Text>
              <TextInput
                style={styles.input}
                value={form.scheduleTime}
                onChangeText={(v) => setForm((c) => ({ ...c, scheduleTime: v }))}
                placeholder="08:00"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
            <View style={[styles.field, { flex: 1, minWidth: 200 }]}>
              <Text style={styles.label}>覆盖时间范围</Text>
              <View style={styles.row}>
                {WINDOWS.map((h) => {
                  const active = form.windowHours === h;
                  return (
                    <Pressable
                      key={h}
                      accessibilityRole="button"
                      onPress={() => setForm((c) => ({ ...c, windowHours: h }))}
                      style={[
                        styles.chip,
                        active && { backgroundColor: colors.accentSoft, borderColor: colors.accent },
                      ]}
                    >
                      <Text style={[styles.chipText, active && { color: colors.accent }]}>近 {h} 小时</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </View>

          <View style={styles.field}>
            <Text style={styles.label}>汇总引擎</Text>
            <View style={styles.row}>
              {(
                [
                  { v: 'llm' as const, label: 'AI 大模型（OpenAI 兼容接口）' },
                  { v: 'local' as const, label: '本地规则（无需 API Key）' },
                ]
              ).map((opt) => {
                const active = form.mode === opt.v;
                return (
                  <Pressable
                    key={opt.v}
                    accessibilityRole="button"
                    onPress={() => setMode(opt.v)}
                    style={[
                      styles.chip,
                      active && { backgroundColor: colors.accentSoft, borderColor: colors.accent },
                    ]}
                  >
                    <Text style={[styles.chipText, active && { color: colors.accent }]}>{opt.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {form.mode === 'llm' ? (
            <View style={styles.llmBox}>
              <View style={styles.field}>
                <Text style={styles.label}>快速填入常见模型接口</Text>
                <View style={styles.row}>
                  {AI_PRESETS.map((p) => (
                    <Pressable
                      key={p.label}
                      accessibilityRole="button"
                      onPress={() => setForm((c) => ({ ...c, apiBaseUrl: p.baseUrl, model: p.model }))}
                      style={styles.chip}
                    >
                      <Text style={styles.chipText}>{p.label}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>

              <View style={styles.row}>
                <View style={[styles.field, { flex: 2, minWidth: 220 }]}>
                  <Text style={styles.label}>API Base URL</Text>
                  <TextInput
                    style={styles.input}
                    value={form.apiBaseUrl}
                    onChangeText={(v) => setForm((c) => ({ ...c, apiBaseUrl: v }))}
                    placeholder="https://api.deepseek.com/v1"
                    placeholderTextColor={colors.faint}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
                <View style={[styles.field, { flex: 1, minWidth: 160 }]}>
                  <Text style={styles.label}>模型名称（Model）</Text>
                  <TextInput
                    style={styles.input}
                    value={form.model}
                    onChangeText={(v) => setForm((c) => ({ ...c, model: v }))}
                    placeholder="deepseek-chat"
                    placeholderTextColor={colors.faint}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
              </View>

              <View style={styles.field}>
                <View style={styles.labelRow}>
                  <Text style={styles.label}>API Key（本地 Ollama 可留空）</Text>
                  {form.hasApiKey ? (
                    <View style={styles.keyStatusRow}>
                      <Text style={styles.keyMask}>已保存：{form.apiKeyMask}</Text>
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy !== null}
                        onPress={() => void save(true)}
                      >
                        <Text style={[styles.clearKey, { color: colors.danger }]}>清除</Text>
                      </Pressable>
                    </View>
                  ) : null}
                </View>
                <TextInput
                  style={styles.input}
                  value={apiKeyInput}
                  onChangeText={setApiKeyInput}
                  placeholder={form.hasApiKey ? '留空表示沿用已保存的密钥' : 'sk-...'}
                  placeholderTextColor={colors.faint}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>

              <View style={styles.field}>
                <Text style={styles.label}>自定义关注偏好（可选）</Text>
                <TextInput
                  style={[styles.input, styles.multiline]}
                  value={form.customPrompt}
                  onChangeText={(v) => setForm((c) => ({ ...c, customPrompt: v }))}
                  placeholder="例如：优先标出客户报价、审批截止时间与服务器告警，忽略普通广告促销。"
                  placeholderTextColor={colors.faint}
                  multiline
                />
              </View>
            </View>
          ) : (
            <Text style={styles.hint}>
              本地规则模式完全离线运行：按星标、紧急/账单/告警关键词与发件维度自动提取重点与分类，无需消耗任何 API 额度。
            </Text>
          )}

          {accounts.length > 1 ? (
            <View style={{ gap: 6 }}>
              <Text style={styles.label}>参与汇总的账号（默认全部）</Text>
              <View style={styles.row}>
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
              label="保存晨报设置"
              icon="check"
              onPress={() => void save(false)}
              busy={busy === 'save'}
              disabled={busy !== null}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => void generateNow()}
              disabled={busy !== null}
              style={[styles.secondaryBtn, busy !== null && { opacity: 0.6 }]}
            >
              {busy === 'generate' ? (
                <ActivityIndicator size="small" color={colors.ink2} />
              ) : (
                <Text style={styles.secondaryText}>立即生成一份晨报</Text>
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
    llmBox: {
      gap: 12,
      padding: 14,
      borderRadius: radius.md,
      backgroundColor: colors.surfaceAlt,
      borderWidth: hairline,
      borderColor: colors.lineSoft,
    },
    field: { gap: 5 },
    labelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
    keyStatusRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    keyMask: { fontFamily: font.mono, fontSize: 11.5, color: colors.ok },
    clearKey: { fontFamily: font.family, fontSize: 12, fontWeight: '600' },
    label: { fontFamily: font.family, fontSize: 12.5, fontWeight: '600', color: colors.ink2 },
    input: {
      height: 38,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      paddingHorizontal: 11,
      fontFamily: font.family,
      fontSize: 13.5,
      color: colors.ink,
    },
    multiline: { height: 68, paddingTop: 8, paddingBottom: 8, textAlignVertical: 'top' },
    hint: { fontFamily: font.family, fontSize: 11.5, color: colors.faint, lineHeight: 17 },
    row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
    chip: {
      height: 28,
      paddingHorizontal: 10,
      borderRadius: radius.pill,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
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

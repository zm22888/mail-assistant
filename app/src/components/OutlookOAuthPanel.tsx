/**
 * Outlook / Microsoft Entra OAuth2 设备码登录与重新授权面板。
 *
 * 无需公网 HTTPS 回调地址或 Client Secret：后端申请 8 位设备码后，
 * 用户在任意浏览器打开微软登录页输入设备码，页面自动轮询直到完成入库或刷新令牌。
 */
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { Account, Api, MicrosoftDeviceFlowStart } from '../api';
import { SolidButton } from './Buttons';
import { font, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

export default function OutlookOAuthPanel({
  api,
  reauthAccount,
  onSuccess,
  onCancel,
}: {
  api: Api;
  /** 传入则走「重新授权已有账号」模式；不传则走「新增 Outlook 账号」 */
  reauthAccount?: Account;
  onSuccess: (acc: Account) => void;
  onCancel: () => void;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const [username, setUsername] = useState(reauthAccount?.username ?? '');
  const [name, setName] = useState(reauthAccount?.name ?? '');
  const [clientId, setClientId] = useState(reauthAccount?.oauthClientId ?? '');
  const [tenant, setTenant] = useState(reauthAccount?.oauthTenant || 'consumers');
  const [showGuide, setShowGuide] = useState(!reauthAccount?.oauthClientId);
  const [busy, setBusy] = useState(false);
  const [flow, setFlow] = useState<MicrosoftDeviceFlowStart | null>(null);
  const [copied, setCopied] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!flow) return;
    let cancelled = false;
    let delayMs = Math.max(flow.interval, 2) * 1000;

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await api.pollMicrosoftOAuth(flow.flowId);
        if (cancelled) return;
        if (res.status === 'authorized') {
          setFlow(null);
          setStatusText('授权成功，正在同步邮件…');
          onSuccessRef.current(res.account);
          return;
        }
        if (res.status === 'failed') {
          setFlow(null);
          setError(res.error);
          return;
        }
        delayMs = Math.max(res.interval || 5, 2) * 1000;
        setStatusText('等待你在浏览器中完成微软账号授权…');
      } catch (e) {
        if (cancelled) return;
        setFlow(null);
        setError(e instanceof Error ? e.message : String(e));
        return;
      }
      if (!cancelled) timerRef.current = setTimeout(() => void tick(), delayMs);
    };

    timerRef.current = setTimeout(() => void tick(), delayMs);
    return () => {
      cancelled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [api, flow]);

  async function startFlow() {
    setError(null);
    setStatusText(null);
    setCopied(false);
    if (!reauthAccount && !username.trim().includes('@')) {
      setError('请填写完整的 Outlook / Hotmail 邮箱地址');
      return;
    }
    if (!clientId.trim()) {
      setError('请填写 Microsoft Entra 应用程序（客户端）ID');
      return;
    }
    setBusy(true);
    try {
      const started = await api.startMicrosoftOAuth({
        accountId: reauthAccount?.id,
        username: username.trim(),
        name: name.trim() || undefined,
        clientId: clientId.trim(),
        tenant: tenant.trim() || 'consumers',
      });
      setFlow(started);
      setStatusText('请复制下方设备码并在浏览器中完成授权');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function copyCode() {
    if (!flow) return;
    try {
      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(flow.userCode);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      /* 剪贴板不可用时用户可手动选中复制 */
    }
  }

  function openVerifyPage() {
    if (!flow) return;
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.open(flow.verificationUri, '_blank', 'noopener,noreferrer');
    } else {
      void Linking.openURL(flow.verificationUri);
    }
  }

  return (
    <View style={styles.wrap}>
      <Text style={styles.title}>
        {reauthAccount ? `重新授权「${reauthAccount.name}」` : 'Outlook / Microsoft 365 设备码登录（OAuth2）'}
      </Text>
      <Text style={styles.hint}>
        微软已停用普通密码登录。设备码登录不需要公网域名或回调地址，授权后由后端自动刷新令牌并同时打通 IMAP 收信与 SMTP 发信。
      </Text>

      <Pressable accessibilityRole="button" onPress={() => setShowGuide((v) => !v)} style={styles.guideToggle}>
        <Text style={styles.guideToggleText}>
          {showGuide ? '收起 Client ID 获取步骤' : '如何免费获取 Microsoft Client ID（首次 2 分钟）'}
        </Text>
      </Pressable>
      {showGuide ? (
        <View style={styles.guideBox}>
          <Text style={styles.guideLine}>1. 打开 portal.azure.com → Microsoft Entra ID → 应用注册 → 新注册。</Text>
          <Text style={styles.guideLine}>2. 名称随意；「受支持的账户类型」选「任何组织目录和个人 Microsoft 账户」或「仅个人 Microsoft 账户」；重定向 URI 留空。</Text>
          <Text style={styles.guideLine}>3. 注册后进入「身份验证」→ 打开「允许公共客户端流 = 是」→ 保存。</Text>
          <Text style={styles.guideLine}>4. 在「概述」复制「应用程序(客户端) ID」填到下方（无需创建客户端密码）。</Text>
        </View>
      ) : null}

      {!flow ? (
        <View style={{ gap: 10 }}>
          {!reauthAccount ? (
            <View style={styles.row}>
              <View style={[styles.field, { flex: 1 }]}>
                <Text style={styles.label}>Outlook 邮箱地址</Text>
                <TextInput
                  style={styles.input}
                  value={username}
                  onChangeText={setUsername}
                  placeholder="name@outlook.com"
                  placeholderTextColor={colors.faint}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>
              <View style={[styles.field, { flex: 1 }]}>
                <Text style={styles.label}>账号名称（可选）</Text>
                <TextInput
                  style={styles.input}
                  value={name}
                  onChangeText={setName}
                  placeholder="Outlook 个人邮箱"
                  placeholderTextColor={colors.faint}
                />
              </View>
            </View>
          ) : null}

          <View style={styles.row}>
            <View style={[styles.field, { flex: 2 }]}>
              <Text style={styles.label}>Client ID（应用程序 ID）</Text>
              <TextInput
                style={styles.input}
                value={clientId}
                onChangeText={setClientId}
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
            <View style={[styles.field, { flex: 1 }]}>
              <Text style={styles.label}>Tenant（默认 consumers）</Text>
              <TextInput
                style={styles.input}
                value={tenant}
                onChangeText={setTenant}
                placeholder="consumers / common"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
          </View>

          <View style={styles.row}>
            <SolidButton
              label="获取设备码"
              icon="check"
              onPress={() => void startFlow()}
              busy={busy}
              disabled={busy}
            />
            <Pressable accessibilityRole="button" onPress={onCancel} style={styles.textBtn}>
              <Text style={styles.textBtnLabel}>取消</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={styles.codeCard}>
          <Text style={styles.label}>1. 复制一次性设备码</Text>
          <View style={styles.codeRow}>
            <Text style={styles.codeText} selectable>
              {flow.userCode}
            </Text>
            {Platform.OS === 'web' ? (
              <Pressable accessibilityRole="button" onPress={() => void copyCode()} style={styles.secondaryBtn}>
                <Text style={styles.secondaryText}>{copied ? '已复制' : '复制设备码'}</Text>
              </Pressable>
            ) : null}
          </View>
          <Text style={styles.label}>2. 在浏览器打开微软验证页并粘贴设备码</Text>
          <View style={styles.row}>
            <SolidButton label="打开微软登录页" icon="forward" onPress={openVerifyPage} />
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setFlow(null);
                setStatusText(null);
              }}
              style={styles.textBtn}
            >
              <Text style={styles.textBtnLabel}>中止</Text>
            </Pressable>
          </View>
          <Text style={styles.hint} selectable>
            验证链接：{flow.verificationUri}
          </Text>
          <View style={styles.pollingRow}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.pollingText}>{statusText || '正在等待授权完成…'}</Text>
          </View>
        </View>
      )}

      {error ? <Text style={styles.errText}>{error}</Text> : null}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: {
      gap: 10,
      padding: 14,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surfaceAlt,
    },
    title: { fontFamily: font.family, fontSize: 13.5, fontWeight: '700', color: colors.ink },
    hint: { fontFamily: font.family, fontSize: 12, color: colors.sub, lineHeight: 18 },
    guideToggle: { alignSelf: 'flex-start', paddingVertical: 2 },
    guideToggleText: { fontFamily: font.family, fontSize: 12, color: colors.accent, fontWeight: '600' },
    guideBox: {
      gap: 4,
      padding: 10,
      borderRadius: radius.sm,
      backgroundColor: colors.surface,
      borderWidth: hairline,
      borderColor: colors.lineSoft,
    },
    guideLine: { fontFamily: font.family, fontSize: 12, color: colors.ink2, lineHeight: 18 },
    row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10 },
    field: { gap: 4, minWidth: 160 },
    label: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.ink2 },
    input: {
      height: 36,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      paddingHorizontal: 10,
      fontFamily: font.family,
      fontSize: 13,
      color: colors.ink,
    },
    codeCard: {
      gap: 10,
      padding: 12,
      borderRadius: radius.md,
      backgroundColor: colors.surface,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
    },
    codeRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' },
    codeText: {
      fontFamily: font.mono,
      fontSize: 22,
      fontWeight: '700',
      letterSpacing: 2,
      color: colors.accent,
    },
    secondaryBtn: {
      height: 32,
      paddingHorizontal: 12,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surfaceAlt,
      alignItems: 'center',
      justifyContent: 'center',
    },
    secondaryText: { fontFamily: font.family, fontSize: 12.5, fontWeight: '600', color: colors.ink2 },
    textBtn: { paddingHorizontal: 8, paddingVertical: 6 },
    textBtnLabel: { fontFamily: font.family, fontSize: 12.5, fontWeight: '600', color: colors.sub },
    pollingRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    pollingText: { fontFamily: font.family, fontSize: 12, color: colors.sub },
    errText: { fontFamily: font.family, fontSize: 12.5, color: colors.danger, lineHeight: 18 },
  });

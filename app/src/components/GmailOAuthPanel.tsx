/**
 * Gmail / Google Workspace OAuth2（Authorization Code + PKCE S256）登录与重新授权面板。
 *
 * 支持两种回调完成方式：
 *  1. 自动回调：Google 授权页跳回 `${baseUrl}/api/oauth/google/callback` 后，后端自动换取令牌、
 *     验通 IMAP 并落库，前端轮询即刻完成；
 *  2. 手动粘贴：无公网回调或跨设备浏览器打开时，把跳转后的完整地址（或授权码）粘贴回来提交即可完成。
 */
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { Account, Api, GoogleOAuthStart } from '../api';
import { SolidButton } from './Buttons';
import { font, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

export default function GmailOAuthPanel({
  api,
  reauthAccount,
  onSuccess,
  onCancel,
}: {
  api: Api;
  /** 传入则走「重新授权已有 Gmail 账号」模式；不传则走「新增 Gmail 账号」 */
  reauthAccount?: Account;
  onSuccess: (acc: Account) => void;
  onCancel: () => void;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const defaultRedirect = `${api.baseUrl}/api/oauth/google/callback`;

  const [username, setUsername] = useState(reauthAccount?.username ?? '');
  const [name, setName] = useState(reauthAccount?.name ?? '');
  const [clientId, setClientId] = useState(reauthAccount?.oauthClientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [redirectUri, setRedirectUri] = useState(defaultRedirect);
  const [showRelay, setShowRelay] = useState(Boolean(reauthAccount?.imapServername || reauthAccount?.smtpServername));
  const [smtpHost, setSmtpHost] = useState(reauthAccount?.smtpHost ?? '');
  const [smtpServername, setSmtpServername] = useState(reauthAccount?.smtpServername ?? '');
  const [imapHost, setImapHost] = useState(reauthAccount?.host && reauthAccount.host !== 'imap.gmail.com' ? reauthAccount.host : '');
  const [imapServername, setImapServername] = useState(reauthAccount?.imapServername ?? '');

  const [showGuide, setShowGuide] = useState(!reauthAccount?.oauthClientId);
  const [busy, setBusy] = useState(false);
  const [exchanging, setExchanging] = useState(false);
  const [flow, setFlow] = useState<GoogleOAuthStart | null>(null);
  const [manualInput, setManualInput] = useState('');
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

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await api.pollGoogleOAuth(flow.flowId);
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
      } catch {
        /* 轮询偶发失败时不中断，等待用户手动提交或下次轮询 */
      }
      if (!cancelled) timerRef.current = setTimeout(() => void tick(), 2000);
    };

    timerRef.current = setTimeout(() => void tick(), 2000);
    return () => {
      cancelled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [api, flow]);

  async function startFlow() {
    setError(null);
    setStatusText(null);
    if (!reauthAccount && !username.trim().includes('@')) {
      setError('请填写完整的 Gmail / Google Workspace 邮箱地址');
      return;
    }
    if (!clientId.trim()) {
      setError('请填写 Google OAuth Client ID');
      return;
    }
    setBusy(true);
    try {
      const started = await api.startGoogleOAuth({
        accountId: reauthAccount?.id,
        username: username.trim(),
        name: name.trim() || undefined,
        clientId: clientId.trim(),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        redirectUri: redirectUri.trim() || defaultRedirect,
        ...(imapHost.trim() ? { host: imapHost.trim() } : {}),
        ...(imapServername.trim() ? { imapServername: imapServername.trim() } : {}),
        ...(smtpHost.trim() ? { smtpHost: smtpHost.trim() } : {}),
        ...(smtpServername.trim() ? { smtpServername: smtpServername.trim() } : {}),
      });
      setFlow(started);
      setManualInput('');
      setStatusText('请点击下方按钮前往 Google 完成授权；如果回调未自动返回，可将回调地址粘贴到下方提交。');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function openAuthPage() {
    if (!flow) return;
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      window.open(flow.authUrl, '_blank', 'noopener,noreferrer');
    } else {
      void Linking.openURL(flow.authUrl);
    }
  }

  async function submitManual() {
    if (!flow) return;
    const val = manualInput.trim();
    if (!val) {
      setError('请粘贴跳转后的完整回调链接（包含 code=...）或直接粘贴授权码');
      return;
    }
    setError(null);
    setExchanging(true);
    try {
      const res = await api.exchangeGoogleOAuth({ flowId: flow.flowId, callbackUrl: val });
      if (res.status === 'authorized') {
        setFlow(null);
        onSuccessRef.current(res.account);
      } else if (res.status === 'failed') {
        setError(res.error);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExchanging(false);
    }
  }

  return (
    <View style={styles.wrap}>
      <Text style={styles.title}>
        {reauthAccount ? `重新授权「${reauthAccount.name}」` : 'Gmail / Google Workspace OAuth2 登录'}
      </Text>
      <Text style={styles.hint}>
        通过标准 OAuth2 + PKCE 获取离线令牌，同时打通 IMAP 收信与 SMTP 发信（无需应用专用密码，后端自动单飞刷新令牌）。
      </Text>

      <Pressable accessibilityRole="button" onPress={() => setShowGuide((v) => !v)} style={styles.guideToggle}>
        <Text style={styles.guideToggleText}>
          {showGuide ? '收起 Google Cloud 配置步骤' : '如何获取 Google Client ID / Client Secret（首次 3 分钟）'}
        </Text>
      </Pressable>
      {showGuide ? (
        <View style={styles.guideBox}>
          <Text style={styles.guideLine}>1. 打开 console.cloud.google.com 创建项目，启用「Gmail API」。</Text>
          <Text style={styles.guideLine}>2. 进入「OAuth 同意屏幕」选「外部」，添加你自己的 Gmail 到「测试用户」（若想令牌长期有效不 7 天过期，可在个人用途下切为正式发布）。</Text>
          <Text style={styles.guideLine}>3. 进入「凭据 → 创建凭据 → OAuth 客户端 ID」：选「Web 应用」并将下方回调地址加入「已获授权的重定向 URI」（或选「桌面应用」并填 http://127.0.0.1 配合手动粘贴）。</Text>
          <Text style={styles.guideLine}>4. 复制「客户端 ID」与「客户端密钥」填入下方即可。</Text>
        </View>
      ) : null}

      {!flow ? (
        <View style={{ gap: 10 }}>
          {!reauthAccount ? (
            <View style={styles.row}>
              <View style={[styles.field, { flex: 1 }]}>
                <Text style={styles.label}>Gmail 邮箱地址</Text>
                <TextInput
                  style={styles.input}
                  value={username}
                  onChangeText={setUsername}
                  placeholder="name@gmail.com"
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
                  placeholder="Gmail 个人邮箱"
                  placeholderTextColor={colors.faint}
                />
              </View>
            </View>
          ) : null}

          <View style={styles.row}>
            <View style={[styles.field, { flex: 2 }]}>
              <Text style={styles.label}>Client ID</Text>
              <TextInput
                style={styles.input}
                value={clientId}
                onChangeText={setClientId}
                placeholder="1234567890-xxxx.apps.googleusercontent.com"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
            <View style={[styles.field, { flex: 1 }]}>
              <Text style={styles.label}>Client Secret（Google 建议填写）</Text>
              <TextInput
                style={styles.input}
                value={clientSecret}
                onChangeText={setClientSecret}
                placeholder={reauthAccount?.hasOAuthClientSecret ? '留空沿用已保存密钥' : 'GOCSPX-...'}
                placeholderTextColor={colors.faint}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
          </View>

          <View style={styles.field}>
            <Text style={styles.label}>回调地址（Redirect URI，需与 Google 控制台一致）</Text>
            <TextInput
              style={styles.input}
              value={redirectUri}
              onChangeText={setRedirectUri}
              placeholder={defaultRedirect}
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
            />
          </View>

          {!reauthAccount ? (
            <>
              <Pressable accessibilityRole="button" onPress={() => setShowRelay((v) => !v)} style={styles.guideToggle}>
                <Text style={styles.guideToggleText}>
                  {showRelay ? '收起中转服务器选项' : '高级：国内网络配置 Gmail 收发中转（可选）'}
                </Text>
              </Pressable>
              {showRelay ? (
                <View style={{ gap: 8 }}>
                  <View style={styles.row}>
                    <View style={[styles.field, { flex: 1 }]}>
                      <Text style={styles.label}>IMAP 服务器（留空默认 imap.gmail.com）</Text>
                      <TextInput
                        style={styles.input}
                        value={imapHost}
                        onChangeText={setImapHost}
                        placeholder="中转机地址（直连留空）"
                        placeholderTextColor={colors.faint}
                        autoCapitalize="none"
                      />
                    </View>
                    <View style={[styles.field, { flex: 1 }]}>
                      <Text style={styles.label}>IMAP TLS 服务器名</Text>
                      <TextInput
                        style={styles.input}
                        value={imapServername}
                        onChangeText={setImapServername}
                        placeholder="imap.gmail.com"
                        placeholderTextColor={colors.faint}
                        autoCapitalize="none"
                      />
                    </View>
                  </View>
                  <View style={styles.row}>
                    <View style={[styles.field, { flex: 1 }]}>
                      <Text style={styles.label}>SMTP 服务器（留空默认 smtp.gmail.com）</Text>
                      <TextInput
                        style={styles.input}
                        value={smtpHost}
                        onChangeText={setSmtpHost}
                        placeholder="中转机地址（直连留空）"
                        placeholderTextColor={colors.faint}
                        autoCapitalize="none"
                      />
                    </View>
                    <View style={[styles.field, { flex: 1 }]}>
                      <Text style={styles.label}>SMTP TLS 服务器名</Text>
                      <TextInput
                        style={styles.input}
                        value={smtpServername}
                        onChangeText={setSmtpServername}
                        placeholder="smtp.gmail.com"
                        placeholderTextColor={colors.faint}
                        autoCapitalize="none"
                      />
                    </View>
                  </View>
                </View>
              ) : null}
            </>
          ) : null}

          <View style={styles.row}>
            <SolidButton
              label="生成 Google 授权链接"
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
          <Text style={styles.label}>1. 打开 Google 授权页并同意 Gmail 权限</Text>
          <View style={styles.row}>
            <SolidButton label="打开 Google 授权页" icon="forward" onPress={openAuthPage} />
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
          <View style={styles.pollingRow}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.pollingText}>{statusText || '正在等待 Google 授权回调…'}</Text>
          </View>

          <View style={styles.divider} />

          <Text style={styles.label}>2. 若回调页未自动完成，粘贴跳转后的完整网址或授权码</Text>
          <TextInput
            style={styles.input}
            value={manualInput}
            onChangeText={setManualInput}
            placeholder="粘贴 http://...?state=...&code=4/0A... 或裸 code"
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              disabled={exchanging}
              onPress={() => void submitManual()}
              style={[styles.secondaryBtn, exchanging && { opacity: 0.6 }]}
            >
              {exchanging ? (
                <ActivityIndicator size="small" color={colors.ink2} />
              ) : (
                <Text style={styles.secondaryText}>手动提交完成授权</Text>
              )}
            </Pressable>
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
    divider: { height: hairline, backgroundColor: colors.lineSoft, marginVertical: 2 },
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
    pollingText: { fontFamily: font.family, fontSize: 12, color: colors.sub, flex: 1 },
    errText: { fontFamily: font.family, fontSize: 12.5, color: colors.danger, lineHeight: 18 },
  });

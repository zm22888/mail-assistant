/**
 * 设置：后端连接 + 邮箱账号管理（新增 / 删除）
 *
 * 账号表单先调 /api/accounts/test 验证连接，通过后才落库并触发首次同步，
 * 避免把错误的授权码存进数据库。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Api, saveSettings, type Account, type Folder, type NewAccountInput, type Settings } from '../api';
import Icon from '../components/Icon';
import { IconButton, SolidButton } from '../components/Buttons';
import { ExportDialog, ImportDialog } from '../components/AccountTransfer';
import SignatureDialog from '../components/SignatureDialog';
import NotificationCard from '../components/NotificationCard';
import BriefingCard from '../components/BriefingCard';
import OutlookOAuthPanel from '../components/OutlookOAuthPanel';
import GmailOAuthPanel from '../components/GmailOAuthPanel';
import { fmtFullTime, font, hairline, radius, type Palette, type Shadows } from '../theme';
import { useColors, useStyles, useTheme } from '../ThemeProvider';
import { mergeSyncStatus, useSyncMonitor } from '../lib/useSyncMonitor';

type Tone = 'ok' | 'error' | 'info';

/** 发信（SMTP）表单：与收信参数分开存，收信协议是 POP3 也照样能发信 */
interface SmtpForm {
  host: string;
  port: string;
  secure: boolean;
  username: string;
  fromName: string;
  /** 发件地址：企业邮箱的登录名常是短名，真正的地址在这里 */
  fromAddr: string;
  /**
   * 走中转时填真实服务商域名（如 smtp.gmail.com）。
   * 服务器地址填中转机，TLS 握手与证书校验仍指向真实域名，中转只转发字节，看不到内容。
   */
  servername: string;
}

const EMPTY_SMTP: SmtpForm = { host: '', port: '', secure: true, username: '', fromName: '', fromAddr: '', servername: '' };

function smtpFormFrom(acc: Account): SmtpForm {
  // 还没配发信的账号（典型是 POP3）直接用后端推断值预填，用户点开只需确认
  return {
    host: acc.smtpHost ?? acc.smtpGuess?.host ?? '',
    port: acc.smtpPort ? String(acc.smtpPort) : acc.smtpGuess ? String(acc.smtpGuess.port) : '',
    secure: acc.smtpSecure ?? acc.smtpGuess?.secure ?? true,
    username: acc.smtpUsername ?? '',
    fromName: acc.fromName ?? '',
    fromAddr: acc.fromAddr ?? acc.fromAddrGuess ?? '',
    servername: acc.smtpServername ?? '',
  };
}

/** 新增账号时的发信参数：没填服务器就整段不传，交给后端按域名推断（避免把加密/端口猜错） */
function smtpInputForAdd(f: SmtpForm): Partial<NewAccountInput> {
  const out: Partial<NewAccountInput> = {};
  if (f.fromName.trim()) out.fromName = f.fromName.trim();
  if (f.fromAddr.trim()) out.fromAddr = f.fromAddr.trim();
  const host = f.host.trim();
  if (host) {
    out.smtpHost = host;
    const port = Number(f.port.trim());
    if (port > 0) out.smtpPort = port;
    out.smtpSecure = f.secure;
    if (f.username.trim()) out.smtpUsername = f.username.trim();
    if (f.servername.trim()) out.smtpServername = f.servername.trim();
  }
  return out;
}

/** 修改账号时的发信参数：全部下发，服务器留空即表示清除发信配置 */
function smtpPatchFor(f: SmtpForm, password: string): Partial<NewAccountInput> {
  const port = Number(f.port.trim());
  return {
    smtpHost: f.host.trim(),
    smtpPort: port > 0 ? port : undefined,
    smtpSecure: f.secure,
    smtpUsername: f.username.trim(),
    fromName: f.fromName.trim(),
    fromAddr: f.fromAddr.trim(),
    smtpServername: f.servername.trim(),
    ...(password ? { password } : {}),
  };
}

/** 常见邮箱的一键填充：只填服务器参数，授权码仍由用户自己填 */
interface Preset {
  key: string;
  label: string;
  protocol: 'imap' | 'pop3';
  host: string;
  port: string;
  secure: boolean;
  smtp: { host: string; port: string; secure: boolean };
  note?: string;
}

const PRESETS: Preset[] = [
  {
    key: 'gmail',
    label: 'Gmail',
    protocol: 'imap',
    host: 'imap.gmail.com',
    port: '993',
    secure: true,
    smtp: { host: 'smtp.gmail.com', port: '465', secure: true },
    note:
      '支持标准 OAuth2 授权登录（推荐）或两步验证「应用专用密码」。收信国内可直连（imap.gmail.com:993）；' +
      '发信的 465/587/25 端口在国内常被阻断，如需发信可在高级选项配置海外中转机（TLS 服务器名填 smtp.gmail.com）。',
  },
  {
    key: 'qq',
    label: 'QQ 邮箱',
    protocol: 'imap',
    host: 'imap.qq.com',
    port: '993',
    secure: true,
    smtp: { host: 'smtp.qq.com', port: '465', secure: true },
    note: '需要在 QQ 邮箱网页版「设置 → 账号」里开启 IMAP/SMTP 服务，密码用生成的授权码。',
  },
  {
    key: '163',
    label: '163 邮箱',
    protocol: 'imap',
    host: 'imap.163.com',
    port: '993',
    secure: true,
    smtp: { host: 'smtp.163.com', port: '465', secure: true },
    note: '需要在 163 邮箱网页版开启 IMAP/SMTP，密码用「客户端授权码」。',
  },
  {
    key: 'outlook',
    label: 'Outlook',
    protocol: 'imap',
    host: 'outlook.office365.com',
    port: '993',
    secure: true,
    smtp: { host: 'smtp-mail.outlook.com', port: '587', secure: false },
    note: '个人 Outlook / Hotmail 用 587 + STARTTLS（关闭 SSL），Exchange 企业账号可能需要管理员开放 IMAP。',
  },
];

function askConfirm(title: string, message: string, onYes: () => void) {  if (Platform.OS === 'web') {
    // eslint-disable-next-line no-alert
    if (window.confirm(`${title}\n\n${message}`)) onYes();
    return;
  }
  Alert.alert(title, message, [
    { text: '取消', style: 'cancel' },
    { text: '删除', style: 'destructive', onPress: onYes },
  ]);
}

function Card({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  const styles = useStyles(makeStyles);
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{title}</Text>
      {desc ? <Text style={styles.cardDesc}>{desc}</Text> : null}
      <View style={{ gap: 12, marginTop: 14 }}>{children}</View>
    </View>
  );
}

function Field({
  label,
  hint,
  value,
  onChangeText,
  placeholder,
  secure = false,
  keyboardType,
  flex = 1,
}: {
  label: string;
  hint?: string;
  value: string;
  onChangeText: (v: string) => void;
  placeholder?: string;
  secure?: boolean;
  keyboardType?: 'default' | 'numeric';
  flex?: number;
}) {
  const [focus, setFocus] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <View style={{ flex, gap: 5, minWidth: 120 }}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        style={[
          styles.input,
          focus && { borderColor: colors.accent, backgroundColor: colors.surface },
          Platform.OS === 'web' ? ({ outlineStyle: 'none' } as unknown as ViewStyle) : null,
        ]}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.faint}
        secureTextEntry={secure && Platform.OS !== 'web'}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={keyboardType === 'numeric' ? 'number-pad' : 'default'}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
      />
      {hint ? <Text style={styles.fieldHint}>{hint}</Text> : null}
    </View>
  );
}

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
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

function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  const styles = useStyles(makeStyles);
  return (
    <View style={styles.segmented}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={o.label}
            onPress={() => onChange(o.value)}
            style={[styles.segment, active && styles.segmentActive]}
          >
            <Text style={[styles.segmentText, active && styles.segmentTextActive]}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** 发信参数表单（新增与编辑复用）：只有服务器一栏是真正必须的，其余都能自动推断 */
function SmtpFields({ value, onChange }: { value: SmtpForm; onChange: (patch: Partial<SmtpForm>) => void }) {
  const styles = useStyles(makeStyles);
  return (
    <View style={{ gap: 12 }}>
      <Field
        label="发件地址（收件人看到的地址）"
        value={value.fromAddr}
        onChangeText={(v) => onChange({ fromAddr: v })}
        placeholder="登录名不是邮箱时填这里，如 zhangsan@example.com"
        hint="企业邮箱的登录名常常是短名（如 zhangsan），直接拿来当发件人会被服务器拒收。"
      />
      <View style={styles.row}>
        <Field
          label="发信服务器（SMTP）"
          value={value.host}
          onChangeText={(v) => onChange({ host: v })}
          placeholder="smtp.qq.com"
          flex={3}
        />
        <Field
          label="端口"
          value={value.port}
          onChangeText={(v) => onChange({ port: v })}
          placeholder={value.secure ? '465' : '587'}
          keyboardType="numeric"
          flex={1}
        />
      </View>
      <View style={styles.row}>
        <Field label="发件人显示名（可选）" value={value.fromName} onChangeText={(v) => onChange({ fromName: v })} placeholder="收件人看到的名字" />
        <Field
          label="发信用户名（可选）"
          value={value.username}
          onChangeText={(v) => onChange({ username: v })}
          placeholder="留空则用收信用户名"
        />
      </View>
      <Field
        label="TLS 服务器名（走中转时才填）"
        value={value.servername}
        onChangeText={(v) => onChange({ servername: v })}
        placeholder="smtp.gmail.com"
        hint="服务器地址填中转机时，这里必须填真实服务商域名，否则证书校验不过。直连留空即可。"
      />
      <View style={styles.toggles}>
        <Toggle label="发信 SSL / TLS 加密" value={value.secure} onChange={(v) => onChange({ secure: v })} />
      </View>
      <Text style={styles.fieldHint}>
        465 端口一般开加密，587 端口一般关（走 STARTTLS 升级）。拿不准就先点「测试发信」：端口和加密方式对不上时，程序会自动换一种方式重试并提示你改哪一项。
        QQ / 163 需要先在网页版开启 SMTP 服务；Gmail 要用两步验证后生成的「应用专用密码」。Gmail 的 465/587/25 在国内是间歇性可达，收信可以直连，发信可能时好时坏——要稳定就填一台海外中转机地址，并在「TLS 服务器名」里填 smtp.gmail.com。
      </Text>
    </View>
  );
}

function statusLabel(colors: Palette): Record<string, { text: string; color: string }> {
  return {
    ok: { text: '同步成功', color: colors.ok },
    syncing: { text: '同步中', color: colors.warn },
    pending: { text: '待同步', color: colors.faint },
    partial: { text: '部分成功', color: colors.warn },
    error: { text: '同步失败', color: colors.danger },
  };
}

export default function Setup({
  api,
  initial,
  onSaved,
  onBack,
  onAccountsChanged,
}: {
  api: Api | null;
  initial?: Settings;
  onSaved: (s: Settings) => void;
  /** 首次配置（还没有任何设置）时不传，界面上不显示返回 */
  onBack?: () => void;
  onAccountsChanged: () => void;
}) {
  const insets = useSafeAreaInsets();
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const { mode, setMode } = useTheme();
  const STATUS_LABEL = statusLabel(colors);

  // 后端连接
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '');
  const [token, setToken] = useState(initial?.token ?? '');
  const [connBusy, setConnBusy] = useState(false);
  const [connMsg, setConnMsg] = useState<{ tone: Tone; text: string } | null>(null);

  // 账号列表
  const [accountRows, setAccounts] = useState<Account[]>([]);
  const { rows: syncRows, refreshSyncStatus } = useSyncMonitor(api, accountRows);
  const accounts = useMemo(() => mergeSyncStatus(accountRows, syncRows), [accountRows, syncRows]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [retrying, setRetrying] = useState<string | null>(null);

  // 新增账号
  const [adding, setAdding] = useState(false);
  const [protocol, setProtocol] = useState<'imap' | 'pop3'>('imap');
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [secure, setSecure] = useState(true);
  const [acceptInvalidTls, setAcceptInvalidTls] = useState(false);
  const [smtp, setSmtp] = useState<SmtpForm>(EMPTY_SMTP);
  const [showSmtp, setShowSmtp] = useState(false);
  /** 最近一次点过的邮箱预设，仅用于高亮与显示注意事项 */
  const [presetKey, setPresetKey] = useState<string | null>(null);
  const [outlookOAuthMode, setOutlookOAuthMode] = useState(false);
  const [gmailOAuthMode, setGmailOAuthMode] = useState(false);
  const [reauthAcc, setReauthAcc] = useState<Account | null>(null);
  const [accBusy, setAccBusy] = useState<null | 'test' | 'save'>(null);
  const [accMsg, setAccMsg] = useState<{ tone: Tone; text: string } | null>(null);

  // 编辑已有账号的发信配置（POP3 账号只能发信靠这里补）与归档文件夹
  const [edit, setEdit] = useState<{
    id: string;
    mode: 'smtp' | 'credential';
    form: SmtpForm;
    password: string;
    archiveFolderId: string | null;
  } | null>(null);
  const [editFolders, setEditFolders] = useState<Folder[]>([]);
  const [editBusy, setEditBusy] = useState<null | 'test' | 'save'>(null);
  const [editMsg, setEditMsg] = useState<{ tone: Tone; text: string } | null>(null);

  // 账号配置的导入 / 导出弹层
  const [transfer, setTransfer] = useState<null | 'export' | 'import'>(null);

  // 邮件签名编辑弹层（每个账号一份）
  const [sigEdit, setSigEdit] = useState<Account | null>(null);
  const [sigBusy, setSigBusy] = useState(false);
  const [sigError, setSigError] = useState<string | null>(null);

  const loadAccounts = useCallback(async () => {
    if (!api) {
      setAccounts([]);
      return;
    }
    setAccountsLoading(true);
    try {
      setAccounts(await api.accounts());
    } catch {
      setAccounts([]);
    } finally {
      setAccountsLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  async function submitConnection() {
    setConnMsg(null);
    const url = baseUrl.trim();
    const tk = token.trim();
    if (!url || !tk) {
      setConnMsg({ tone: 'error', text: '请填写服务地址和 Token' });
      return;
    }
    if (!/^https?:\/\//.test(url)) {
      setConnMsg({ tone: 'error', text: '服务地址需要以 http:// 或 https:// 开头' });
      return;
    }
    setConnBusy(true);
    try {
      const probe = new Api(url, tk);
      await probe.health();
      const s: Settings = { baseUrl: url, token: tk };
      await saveSettings(s);
      onSaved(s);
      setConnMsg({ tone: 'ok', text: '连接成功，设置已保存' });
    } catch (e) {
      setConnMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setConnBusy(false);
    }
  }

  const activePreset = PRESETS.find((p) => p.key === presetKey) ?? null;

  /** 一键填好某家邮箱的收发服务器，用户只需补授权码 */
  function applyPreset(p: Preset) {
    setPresetKey(p.key);
    setOutlookOAuthMode(p.key === 'outlook');
    setGmailOAuthMode(p.key === 'gmail');
    setProtocol(p.protocol);
    setHost(p.host);
    setPort(p.port);
    setSecure(p.secure);
    setAcceptInvalidTls(false);
    if (!name.trim()) setName(p.label);
    setSmtp((cur) => ({ ...cur, host: p.smtp.host, port: p.smtp.port, secure: p.smtp.secure }));
    setAccMsg(null);
  }

  function accountInput(): NewAccountInput {    return {
      name: name.trim() || undefined,
      protocol,
      host: host.trim(),
      port: port.trim() ? Number(port.trim()) : undefined,
      secure,
      acceptInvalidTls,
      username: username.trim(),
      password,
      ...smtpInputForAdd(smtp),
    };
  }

  async function testAccount() {
    if (!api) return;
    setAccMsg(null);
    if (!host.trim() || !username.trim() || !password) {
      setAccMsg({ tone: 'error', text: '服务器、用户名、授权码为必填' });
      return;
    }
    setAccBusy('test');
    try {
      const r = await api.testAccount(accountInput());
      // 后端会纠正明显的手误（如 imap.google.com → imap.gmail.com），把结果同步回表单，
      // 否则用户看着自己填的错地址、却被提示"连接成功"，会以为程序在骗他
      if (r.corrected?.length && r.host) setHost(r.host);
      const fixNote = r.corrected?.length ? `服务器地址已自动更正为 ${r.host}；` : '';
      const detail =
        r.folderCount !== undefined ? `发现 ${r.folderCount} 个文件夹` : r.messageCount !== undefined ? `服务器上有 ${r.messageCount} 封邮件` : '';
      // 收信通了不代表能发信：SMTP 是另一条链路，单独报
      if (r.smtp && r.smtp.ok === false) {
        setAccMsg({
          tone: 'error',
          text: `${fixNote}收信正常${detail ? `（${detail}）` : ''}，但发信通道连接失败：${r.smtp.error ?? '未知错误'}`,
        });
      } else if (r.smtp && r.smtp.ok === true) {
        // 服务器要求另一种加密方式时，把开关同步改对，保存后就能直接发信
        const secure = !!r.smtp.secure;
        if (r.smtp.fellBack) {
          setSmtp((cur) => ({ ...cur, secure, port: r.smtp?.port ? String(r.smtp.port) : cur.port }));
          setShowSmtp(true);
        }
        setAccMsg({
          tone: 'ok',
          text: `${fixNote}收信${detail ? `（${detail}）` : ''}与发信都正常，发信服务器 ${r.smtp.host}:${r.smtp.port}${
            r.smtp.fellBack ? `（这个端口需要${secure ? ' SSL 直连' : '关闭 SSL 走 STARTTLS'}，已自动调好开关）` : ''
          }`,
        });
      } else {
        setAccMsg({ tone: 'ok', text: `${fixNote}连接成功${detail ? `，${detail}` : ''}` });
      }
    } catch (e) {
      setAccMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setAccBusy(null);
    }
  }

  async function saveAccount() {
    if (!api) return;
    setAccMsg(null);
    if (!host.trim() || !username.trim() || !password) {
      setAccMsg({ tone: 'error', text: '服务器、用户名、授权码为必填' });
      return;
    }
    setAccBusy('save');
    try {
      const acc = await api.addAccount(accountInput());
      setAccMsg({
        tone: 'ok',
        text: acc.canSend
          ? `已添加「${acc.name}」，发信走 ${acc.smtpHost}:${acc.smtpPort ?? ''}，正在后台首次同步`
          : `已添加「${acc.name}」，正在后台首次同步；发信还没配置，可在列表里点「编辑」补上。`,
      });
      setAdding(false);
      setName('');
      setHost('');
      setPort('');
      setUsername('');
      setPassword('');
      setSmtp(EMPTY_SMTP);
      setShowSmtp(false);
      setPresetKey(null);
      await loadAccounts();
      onAccountsChanged();
    } catch (e) {
      setAccMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setAccBusy(null);
    }
  }

  function startEdit(acc: Account, mode: 'smtp' | 'credential' = 'smtp') {
    setEdit({ id: acc.id, mode, form: smtpFormFrom(acc), password: '', archiveFolderId: acc.archiveFolderId ?? null });
    setEditFolders([]);
    setEditMsg(null);
    setAccMsg(null);
    if (api && mode === 'smtp' && acc.protocol === 'imap') {
      void api
        .folders()
        .then((all) => setEditFolders(all.filter((f) => f.accountId === acc.id)))
        .catch(() => setEditFolders([]));
    }
  }

  async function retrySync(account: Account) {
    if (!api || retrying || account.status === 'syncing') return;
    setRetrying(account.id);
    setAccMsg(null);
    try {
      await api.syncAccount(account.id);
      refreshSyncStatus();
    } catch (err) {
      setAccMsg({ tone: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setRetrying(null);
    }
  }

  async function testSmtp() {
    if (!api || !edit) return;
    setEditBusy('test');
    setEditMsg(null);
    try {
      const r = await api.smtpTest(edit.id, smtpPatchFor(edit.form, edit.password));
      if (r.ok) {
        if (r.fellBack) {
          // 服务器要求另一种加密方式：直接把开关与端口改对，用户点保存即可
          const secure = !!r.secure;
          setEdit((cur) =>
            cur ? { ...cur, form: { ...cur.form, secure, port: r.port ? String(r.port) : cur.form.port } } : cur,
          );
          setEditMsg({
            tone: 'ok',
            text: `连接成功，但这个端口需要${secure ? ' SSL 直连（已打开开关）' : '关闭 SSL 走 STARTTLS（已关掉开关）'}，设置已自动改好，点「保存」即可。`,
          });
        } else {
          setEditMsg({ tone: 'ok', text: `发信通道连接成功：${r.host}:${r.port}（${r.username}）` });
        }
      } else {
        setEditMsg({ tone: 'error', text: r.error ?? '发信通道连接失败' });
      }
    } catch (e) {
      setEditMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setEditBusy(null);
    }
  }

  async function saveAccountSettings() {
    if (!api || !edit) return;
    const credentialOnly = edit.mode === 'credential';
    if (credentialOnly && !edit.password.trim()) {
      setEditMsg({ tone: 'error', text: '请填写新的邮箱授权码或应用专用密码' });
      return;
    }
    if (!credentialOnly && !edit.form.host.trim()) {
      setEditMsg({ tone: 'error', text: '请填写发信服务器，例如 smtp.qq.com' });
      return;
    }
    setEditBusy('save');
    setEditMsg(null);
    try {
      const patch = credentialOnly
        ? { password: edit.password.trim() }
        : { ...smtpPatchFor(edit.form, edit.password), archiveFolderId: edit.archiveFolderId };
      const acc = await api.patchAccount(edit.id, patch);
      setEdit(null);
      await loadAccounts();
      if (edit.password.trim()) refreshSyncStatus();
      onAccountsChanged();
      setAccMsg({
        tone: 'ok',
        text: credentialOnly ? `「${acc.name}」的授权码已更新，已安排收信同步。` : `「${acc.name}」的发信设置已保存，发信走 ${acc.smtpHost}:${acc.smtpPort ?? ''}`,
      });
    } catch (e) {
      setEditMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setEditBusy(null);
    }
  }

  /** 保存签名：只发 signature 一个字段，不动 SMTP 与授权码 */
  async function saveSignature(text: string) {
    if (!api || !sigEdit) return;
    setSigBusy(true);
    setSigError(null);
    try {
      const acc = await api.patchAccount(sigEdit.id, { signature: text });
      setSigEdit(null);
      await loadAccounts();
      onAccountsChanged();
      setAccMsg({
        tone: 'ok',
        text: acc.signature
          ? `「${acc.name}」的邮件签名已保存，下次写新邮件就会带上`
          : `已清空「${acc.name}」的邮件签名`,
      });
    } catch (e) {
      setSigError(e instanceof Error ? e.message : String(e));
    } finally {
      setSigBusy(false);
    }
  }

  function removeAccount(acc: Account) {
    if (!api) return;
    askConfirm('删除账号', `「${acc.name}」下已同步的邮件与附件会一起删除，此操作不可撤销。`, () => {
      void (async () => {
        try {
          await api.deleteAccount(acc.id);
          await loadAccounts();
          onAccountsChanged();
        } catch (e) {
          setAccMsg({ tone: 'error', text: e instanceof Error ? e.message : String(e) });
        }
      })();
    });
  }

  return (
    <View style={styles.page}>
      <View style={[styles.header, { paddingTop: 10 + insets.top }]}>
        {onBack ? (
          <Pressable accessibilityRole="button" accessibilityLabel="返回" onPress={onBack} style={styles.backBtn}>
            <Icon name="back" size={17} color={colors.accent} />
            <Text style={styles.backText}>返回</Text>
          </Pressable>
        ) : (
          <View style={styles.backBtn} />
        )}
        <Text style={styles.headerTitle}>{onBack ? '设置' : '连接到后端'}</Text>
        <View style={{ width: 62 }} />
      </View>

      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <View style={styles.column}>
          <Card title="外观" desc="界面配色，选择后保存在本机；没选过时按系统的深色设置自动决定。">
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Segmented
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'light' as const, label: '浅色' },
                  { value: 'dark' as const, label: '深色' },
                ]}
              />
              <Text style={styles.fieldHint}>深色模式在夜间和低亮度屏上更省眼</Text>
            </View>
          </Card>

          <Card title="后端服务" desc="客户端把邮件聚合在自建后端上，这里填写它的地址与访问令牌。">
            <Field
              label="服务地址"
              value={baseUrl}
              onChangeText={setBaseUrl}
              placeholder="https://mail.example.com 或 http://192.168.1.10:3000"
            />
            <Field
              label="API Token"
              value={token}
              onChangeText={setToken}
              placeholder="见后端 data/token.txt"
              secure
              hint="Token 保存在本机，用于访问你的后端；不会上传到任何第三方。"
            />
            <View style={styles.row}>
              <SolidButton
                label="测试并保存"
                icon="check"
                onPress={() => void submitConnection()}
                busy={connBusy}
                disabled={connBusy}
              />
              {connMsg ? (
                <Text style={[styles.msg, { color: connMsg.tone === 'error' ? colors.danger : colors.ok }]}>
                  {connMsg.text}
                </Text>
              ) : null}
            </View>
          </Card>

          <Card
            title={`邮箱账号${accounts.length ? ` · ${accounts.length}` : ''}`}
            desc="收信支持 IMAP 与 POP3，发信统一走 SMTP（两套参数分开存）。授权码只保存在后端，并用 AES-256-GCM 加密落盘。"
          >
            {!api ? (
              <Text style={styles.emptyText}>先连接后端，才能管理邮箱账号。</Text>
            ) : accountsLoading && accounts.length === 0 ? (
              <ActivityIndicator color={colors.accent} style={{ alignSelf: 'flex-start' }} />
            ) : accounts.length === 0 ? (
              <Text style={styles.emptyText}>还没有账号。</Text>
            ) : (
              <View style={{ gap: 8 }}>
                {accounts.map((a) => {
                  const st = STATUS_LABEL[a.status] ?? STATUS_LABEL.pending;
                  return (
                    <View key={a.id} style={{ gap: 8 }}>
                      <View style={styles.accRow}>
                        <View style={styles.accIcon}>
                          <Icon name="server" size={16} color={colors.sub} />
                        </View>
                        <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
                          <Text style={styles.accName} numberOfLines={1}>
                            {a.name}
                          </Text>
                          <Text style={styles.accMeta} numberOfLines={1}>
                            {a.protocol.toUpperCase()}
                            {a.authType === 'oauth_microsoft' || a.authType === 'oauth_google' ? ' · OAuth2' : ''} · {a.host}:{a.port} · {a.username}
                          </Text>
                          {a.canSend ? (
                            <Text style={styles.accSend} numberOfLines={1}>
                              发信 {a.smtpHost}
                              {a.smtpPort ? `:${a.smtpPort}` : ''}
                              {a.fromName ? ` · ${a.fromName}` : ''}
                            </Text>
                          ) : (
                            <Text style={styles.accNoSend} numberOfLines={1}>
                              未配置发信 · 点右侧铅笔补 SMTP
                            </Text>
                          )}
                        </View>
                        <View style={styles.statusPill}>
                          <View style={[styles.statusDot, { backgroundColor: st.color }]} />
                          <Text style={[styles.statusText, { color: st.color }]}>{st.text}</Text>
                        </View>
                        <IconButton
                          icon="signature"
                          label={`设置签名 ${a.name}`}
                          active={Boolean(a.signature)}
                          size={30}
                          iconSize={14}
                          onPress={() => {
                            setSigError(null);
                            setSigEdit(a);
                          }}
                        />
                        <IconButton
                          icon="pencil"
                          label={`编辑账号 ${a.name}`}
                          active={edit?.id === a.id}
                          size={30}
                          iconSize={14}
                          onPress={() => (edit?.id === a.id ? setEdit(null) : startEdit(a))}
                        />
                        <IconButton
                          icon="close"
                          label={`删除账号 ${a.name}`}
                          tone="danger"
                          size={30}
                          iconSize={14}
                          onPress={() => removeAccount(a)}
                        />
                      </View>

                      {a.lastSyncAttemptAt || a.lastSyncAt || a.status === 'partial' || a.status === 'error' ? (
                        <View style={styles.syncDetails}>
                          <Text style={styles.accMeta}>上次成功 {a.lastSyncAt ? fmtFullTime(a.lastSyncAt) : '暂无记录'}</Text>
                          {a.lastSyncAttemptAt ? <Text style={styles.accMeta}>最近尝试 {fmtFullTime(a.lastSyncAttemptAt)}</Text> : null}
                          {a.status === 'error' || a.status === 'partial' ? (
                            <>
                              {a.lastError ? <Text style={styles.accError}>{a.lastError}</Text> : null}
                              {a.failedFolders?.map((folder) => (
                                <Text key={folder.id} style={styles.accError}>{folder.name}{folder.error ? ` · ${folder.error}` : ''}</Text>
                              ))}
                              {a.nextSyncAt ? <Text style={styles.accMeta}>下次重试 {fmtFullTime(a.nextSyncAt)}</Text> : null}
                              {a.syncErrorKind === 'auth' ? (
                                a.authType === 'oauth_microsoft' || a.authType === 'oauth_google' ? (
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={`重新授权 ${a.name}`}
                                    onPress={() => {
                                      setEdit(null);
                                      setReauthAcc(a);
                                    }}
                                    style={styles.textBtn}
                                  >
                                    <Text style={styles.textBtnLabel}>
                                      {a.authType === 'oauth_google' ? '重新授权 Gmail' : '重新授权 Outlook'}
                                    </Text>
                                  </Pressable>
                                ) : (
                                  <Pressable accessibilityRole="button" accessibilityLabel={`更新授权码 ${a.name}`} onPress={() => startEdit(a, 'credential')} style={styles.textBtn}>
                                    <Text style={styles.textBtnLabel}>更新授权码</Text>
                                  </Pressable>
                                )
                              ) : (
                                <Pressable accessibilityRole="button" accessibilityLabel={`重试同步 ${a.name}`} disabled={retrying !== null} onPress={() => void retrySync(a)} style={styles.textBtn}>
                                  <Text style={styles.textBtnLabel}>{retrying === a.id ? '正在请求同步' : '立即重试'}</Text>
                                </Pressable>
                              )}
                            </>
                          ) : null}
                        </View>
                      ) : null}

                      {reauthAcc?.id === a.id && api ? (
                        a.authType === 'oauth_google' ? (
                          <GmailOAuthPanel
                            api={api}
                            reauthAccount={a}
                            onCancel={() => setReauthAcc(null)}
                            onSuccess={(updated) => {
                              setReauthAcc(null);
                              void loadAccounts();
                              refreshSyncStatus();
                              onAccountsChanged();
                              setAccMsg({ tone: 'ok', text: `「${updated.name}」已重新完成 Gmail 授权并开始同步` });
                            }}
                          />
                        ) : (
                          <OutlookOAuthPanel
                            api={api}
                            reauthAccount={a}
                            onCancel={() => setReauthAcc(null)}
                            onSuccess={(updated) => {
                              setReauthAcc(null);
                              void loadAccounts();
                              refreshSyncStatus();
                              onAccountsChanged();
                              setAccMsg({ tone: 'ok', text: `「${updated.name}」已重新完成 Outlook 授权并开始同步` });
                            }}
                          />
                        )
                      ) : null}

                      {edit?.id === a.id ? (
                        <View style={styles.form}>
                          <Text style={styles.subTitle}>{edit.mode === 'credential' ? '更新邮箱授权码' : '发信设置（SMTP）'}</Text>
                          {edit.mode === 'smtp' ? (
                            <>
                              <Text style={styles.fieldHint}>
                                {a.canSend
                                  ? '收件人看到的发件地址仍是上面的收信账号，这里只调整投递通道。'
                                  : `这个账号还没有发信配置，收信协议是 POP3 也一样能发。已按域名推断为 ${
                                      a.smtpGuess?.host ?? '（需手填）'
                                    }${a.smtpGuess?.port ? `:${a.smtpGuess.port}` : ''}，测试通过后点「保存」就能发信。`}
                              </Text>
                              <SmtpFields
                                value={edit.form}
                                onChange={(patch) => setEdit((cur) => (cur ? { ...cur, form: { ...cur.form, ...patch } } : cur))}
                              />
                              {a.protocol === 'imap' ? (
                                <View style={{ gap: 6 }}>
                                  <Text style={styles.fieldLabel}>归档文件夹（可选）</Text>
                                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                                    {[
                                      { id: null as string | null, label: '自动识别（默认）' },
                                      ...editFolders
                                        .filter((f) => {
                                          const su = (f.specialUse || '').toLowerCase();
                                          return f.path.toUpperCase() !== 'INBOX' && !['\\sent', '\\drafts', '\\trash', '\\junk', '\\spam'].includes(su);
                                        })
                                        .map((f) => ({ id: f.id, label: f.path })),
                                    ].map((opt) => {
                                      const active = (edit.archiveFolderId ?? null) === opt.id;
                                      return (
                                        <Pressable
                                          key={opt.id ?? '__auto__'}
                                          accessibilityRole="button"
                                          onPress={() => setEdit((cur) => (cur ? { ...cur, archiveFolderId: opt.id } : cur))}
                                          style={[
                                            styles.secondaryBtn,
                                            { height: 28, paddingHorizontal: 10 },
                                            active && { backgroundColor: colors.accentSoft, borderColor: colors.accent },
                                          ]}
                                        >
                                          <Text style={[styles.secondaryText, { fontSize: 12 }, active && { color: colors.accent }]}>
                                            {opt.label}
                                          </Text>
                                        </Pressable>
                                      );
                                    })}
                                  </View>
                                  <Text style={styles.fieldHint}>
                                    按 E 或点「归档」时将邮件移入该目录；找不到归档目录时不会自动新建，可先在侧边栏新建文件夹再选这里。
                                  </Text>
                                </View>
                              ) : null}
                            </>
                          ) : null}
                          {a.authType === 'oauth_microsoft' || a.authType === 'oauth_google' ? (
                            <View style={styles.row}>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => {
                                  setEdit(null);
                                  setReauthAcc(a);
                                }}
                                style={styles.secondaryBtn}
                              >
                                <Text style={styles.secondaryText}>
                                  {a.authType === 'oauth_google' ? '重新授权 Gmail OAuth' : '重新授权 Outlook OAuth'}
                                </Text>
                              </Pressable>
                              <Text style={styles.fieldHint}>OAuth 账号不使用密码，令牌到期前由后端自动刷新。</Text>
                            </View>
                          ) : (
                            <Field
                              label="授权码 / 密码"
                              value={edit.password}
                              onChangeText={(v) => setEdit((cur) => (cur ? { ...cur, password: v } : cur))}
                              placeholder={edit.mode === 'credential' ? '新的授权码或应用专用密码' : '留空沿用原授权码'}
                              secure
                              hint={edit.mode === 'credential' ? '保存后会重新同步。使用同一授权码的发信通道也会采用新值。' : '填写新授权码会同时更新收信所用的凭据。'}
                            />
                          )}
                          <View style={styles.row}>
                            {edit.mode === 'smtp' ? (
                              <SolidButton
                                label="测试发信"
                                icon="send"
                                onPress={() => void testSmtp()}
                                busy={editBusy === 'test'}
                                disabled={editBusy !== null}
                              />
                            ) : null}
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={edit.mode === 'credential' ? '保存新授权码' : '保存发信设置'}
                              onPress={() => void saveAccountSettings()}
                              disabled={editBusy !== null}
                              style={[styles.secondaryBtn, editBusy !== null && { opacity: 0.6 }]}
                            >
                              {editBusy === 'save' ? (
                                <ActivityIndicator size="small" color={colors.ink2} />
                              ) : (
                                <Text style={styles.secondaryText}>保存</Text>
                              )}
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel="取消编辑账号"
                              onPress={() => {
                                setEdit(null);
                                setEditMsg(null);
                              }}
                              style={styles.textBtn}
                            >
                              <Text style={styles.textBtnLabel}>取消</Text>
                            </Pressable>
                          </View>
                          {editMsg ? (
                            <Text style={[styles.msg, { color: editMsg.tone === 'error' ? colors.danger : colors.ok }]}>
                              {editMsg.text}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            )}

            {api ? (
              adding ? (
                <View style={styles.form}>
                  <View style={{ gap: 6 }}>
                    <Text style={styles.fieldLabel}>快速填充</Text>
                    <View style={styles.presetRow}>
                      {PRESETS.map((p) => (
                        <Pressable
                          key={p.key}
                          accessibilityRole="button"
                          accessibilityLabel={`快速填充 ${p.label}`}
                          onPress={() => applyPreset(p)}
                          style={[styles.presetChip, presetKey === p.key ? styles.presetChipActive : null]}
                        >
                          <Text style={[styles.presetChipText, presetKey === p.key ? styles.presetChipTextActive : null]}>
                            {p.label}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                    {activePreset?.note ? <Text style={styles.presetNote}>{activePreset.note}</Text> : null}
                    {presetKey === 'outlook' ? (
                      <Segmented
                        value={outlookOAuthMode ? 'oauth' : 'password'}
                        onChange={(v) => setOutlookOAuthMode(v === 'oauth')}
                        options={[
                          { value: 'oauth', label: 'OAuth 设备码登录（推荐）' },
                          { value: 'password', label: '密码 / 旧版认证' },
                        ]}
                      />
                    ) : null}
                    {presetKey === 'gmail' ? (
                      <Segmented
                        value={gmailOAuthMode ? 'oauth' : 'password'}
                        onChange={(v) => setGmailOAuthMode(v === 'oauth')}
                        options={[
                          { value: 'oauth', label: 'OAuth2 授权登录（推荐）' },
                          { value: 'password', label: '应用专用密码' },
                        ]}
                      />
                    ) : null}
                  </View>

                  {presetKey === 'outlook' && outlookOAuthMode ? (
                    <OutlookOAuthPanel
                      api={api}
                      onCancel={() => {
                        setAdding(false);
                        setOutlookOAuthMode(false);
                        setPresetKey(null);
                      }}
                      onSuccess={(created) => {
                        setAdding(false);
                        setOutlookOAuthMode(false);
                        setPresetKey(null);
                        void loadAccounts();
                        refreshSyncStatus();
                        onAccountsChanged();
                        setAccMsg({ tone: 'ok', text: `已通过 OAuth2 添加「${created.name}」，正在后台首次同步` });
                      }}
                    />
                  ) : presetKey === 'gmail' && gmailOAuthMode ? (
                    <GmailOAuthPanel
                      api={api}
                      onCancel={() => {
                        setAdding(false);
                        setGmailOAuthMode(false);
                        setPresetKey(null);
                      }}
                      onSuccess={(created) => {
                        setAdding(false);
                        setGmailOAuthMode(false);
                        setPresetKey(null);
                        void loadAccounts();
                        refreshSyncStatus();
                        onAccountsChanged();
                        setAccMsg({ tone: 'ok', text: `已通过 Gmail OAuth2 添加「${created.name}」，正在后台首次同步` });
                      }}
                    />
                  ) : (
                    <>
                  <View style={styles.row}>
                    <View style={{ flex: 1, gap: 5 }}>
                      <Text style={styles.fieldLabel}>协议</Text>
                      <Segmented
                        value={protocol}
                        onChange={(v) => {
                          setProtocol(v);
                          setPort('');
                        }}
                        options={[
                          { value: 'imap', label: 'IMAP' },
                          { value: 'pop3', label: 'POP3' },
                        ]}
                      />
                    </View>
                    <Field label="显示名称（可选）" value={name} onChangeText={setName} placeholder="如 工作邮箱" flex={1.4} />
                  </View>

                  <View style={styles.row}>
                    <Field
                      label="服务器地址"
                      value={host}
                      onChangeText={setHost}
                      placeholder={protocol === 'pop3' ? 'pop.example.com' : 'imap.example.com'}
                      flex={3}
                    />
                    <Field
                      label="端口"
                      value={port}
                      onChangeText={setPort}
                      placeholder={protocol === 'pop3' ? (secure ? '995' : '110') : secure ? '993' : '143'}
                      keyboardType="numeric"
                      flex={1}
                    />
                  </View>

                  <Field label="用户名" value={username} onChangeText={setUsername} placeholder="通常是完整邮箱地址" />
                  <Field
                    label="授权码 / 密码"
                    value={password}
                    onChangeText={setPassword}
                    placeholder={protocol === 'imap' ? 'IMAP 授权码' : 'POP3 授权码'}
                    hint="Gmail 要用 16 位「应用专用密码」；从 Google 页面复制时带的那 4 个空格会被自动去掉。"
                    secure
                  />

                  <View style={styles.toggles}>
                    <Toggle label="SSL / TLS 加密" value={secure} onChange={setSecure} />
                    <Toggle label="允许自签名证书" value={acceptInvalidTls} onChange={setAcceptInvalidTls} />
                  </View>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="发信设置"
                    accessibilityState={{ expanded: showSmtp }}
                    onPress={() => setShowSmtp((v) => !v)}
                    style={styles.smtpToggle}
                  >
                    <Icon name={showSmtp ? 'chevronDown' : 'chevronRight'} size={13} color={colors.accent} />
                    <Text style={styles.smtpToggleText}>
                      {showSmtp ? '收起发信设置' : '发信设置（可选，不填则按邮箱域名自动识别）'}
                    </Text>
                  </Pressable>
                  {showSmtp ? (
                    <View style={{ gap: 12 }}>
                      <SmtpFields value={smtp} onChange={(patch) => setSmtp((cur) => ({ ...cur, ...patch }))} />
                    </View>
                  ) : null}

                  <View style={styles.row}>
                    <SolidButton
                      label="测试连接"
                      icon="sync"
                      onPress={() => void testAccount()}
                      busy={accBusy === 'test'}
                      disabled={accBusy !== null}
                    />
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="保存账号"
                      onPress={() => void saveAccount()}
                      disabled={accBusy !== null}
                      style={[styles.secondaryBtn, accBusy !== null && { opacity: 0.6 }]}
                    >
                      {accBusy === 'save' ? (
                        <ActivityIndicator size="small" color={colors.ink2} />
                      ) : (
                        <Text style={styles.secondaryText}>保存账号</Text>
                      )}
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="取消添加"
                      onPress={() => {
                        setAdding(false);
                        setAccMsg(null);
                      }}
                      style={styles.textBtn}
                    >
                      <Text style={styles.textBtnLabel}>取消</Text>
                    </Pressable>
                  </View>
                  {accMsg ? (
                    <Text style={[styles.msg, { color: accMsg.tone === 'error' ? colors.danger : colors.ok }]}>
                      {accMsg.text}
                    </Text>
                  ) : null}
                    </>
                  )}
                </View>
              ) : (
                <View style={styles.row}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="添加邮箱账号"
                    onPress={() => setAdding(true)}
                    style={styles.addBtn}
                  >
                    <Icon name="server" size={15} color={colors.accent} />
                    <Text style={styles.addBtnText}>添加邮箱账号</Text>
                  </Pressable>

                  {/* 换电脑 / 备份：账号和授权码一起打包带走 */}
                  <View style={styles.ioGroup}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="导出账号配置"
                      disabled={accounts.length === 0}
                      onPress={() => setTransfer('export')}
                      style={[styles.ioBtn, accounts.length === 0 && { opacity: 0.45 }]}
                    >
                      <Icon name="download" size={14} color={colors.ink2} />
                      <Text style={styles.ioBtnText}>导出配置</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="导入账号配置"
                      onPress={() => setTransfer('import')}
                      style={styles.ioBtn}
                    >
                      <Icon name="upload" size={14} color={colors.ink2} />
                      <Text style={styles.ioBtnText}>导入配置</Text>
                    </Pressable>
                  </View>

                  {accMsg ? (
                    <Text style={[styles.msg, { color: accMsg.tone === 'error' ? colors.danger : colors.ok }]}>
                      {accMsg.text}
                    </Text>
                  ) : null}
                </View>
              )
            ) : null}
          </Card>

          {api ? <NotificationCard api={api} accounts={accounts} /> : null}
          {api ? <BriefingCard api={api} accounts={accounts} /> : null}

          <Text style={styles.footnote}>邮件助理 v0.1.0 · 邮件聚在本机后端，可收可发；已读与星标会同步回邮箱。</Text>
        </View>
      </ScrollView>

      {api && transfer === 'export' ? <ExportDialog api={api} onClose={() => setTransfer(null)} /> : null}
      {api && sigEdit ? (
        <SignatureDialog
          accountName={sigEdit.name}
          initial={sigEdit.signature}
          busy={sigBusy}
          error={sigError}
          onCancel={() => {
            setSigEdit(null);
            setSigError(null);
          }}
          onSave={(text) => void saveSignature(text)}
        />
      ) : null}
      {api && transfer === 'import' ? (
        <ImportDialog
          api={api}
          onClose={() => setTransfer(null)}
          onImported={(list) => {
            setAccounts(list);
            onAccountsChanged();
            setAccMsg({
              tone: 'ok',
              text: '账号配置已导入，正在后台同步；首次拉取邮件需要一点时间。',
            });
          }}
        />
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette, shadow: Shadows) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: colors.canvas },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 16,
      height: 56,
      backgroundColor: colors.surface,
      borderBottomWidth: hairline,
      borderBottomColor: colors.line,
    },
    backBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, width: 62, cursor: 'pointer' },
    backText: { fontFamily: font.family, fontSize: 14, color: colors.accent, fontWeight: '600' },
    headerTitle: { fontFamily: font.family, fontSize: 15, fontWeight: '700', color: colors.ink },

    scroll: { padding: 20, alignItems: 'center' },
    column: { width: '100%', maxWidth: 720, gap: 16, paddingBottom: 40 },

    card: {
      backgroundColor: colors.surface,
      borderRadius: radius.lg,
      borderWidth: hairline,
      borderColor: colors.line,
      padding: 20,
      ...shadow.card,
    },
    cardTitle: { fontFamily: font.family, fontSize: 15, fontWeight: '700', color: colors.ink },
    cardDesc: { fontFamily: font.family, fontSize: 12.5, lineHeight: 19, color: colors.sub, marginTop: 4 },

    fieldLabel: { fontFamily: font.family, fontSize: 11.5, fontWeight: '600', color: colors.sub, letterSpacing: 0.2 },
    input: {
      height: 38,
      paddingHorizontal: 10,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.field,
      fontFamily: font.family,
      fontSize: 13.5,
      color: colors.ink,
    },
    fieldHint: { fontFamily: font.family, fontSize: 11, color: colors.faint, lineHeight: 15, flexShrink: 1 },

    row: { flexDirection: 'row', alignItems: 'flex-end', gap: 10, flexWrap: 'wrap' },
    msg: { flex: 1, fontFamily: font.family, fontSize: 12, lineHeight: 17, minWidth: 160 },

    segmented: {
      flexDirection: 'row',
      backgroundColor: colors.sunken,
      borderRadius: radius.md,
      padding: 2,
      height: 38,
      gap: 2,
    },
    segment: { paddingHorizontal: 14, borderRadius: radius.sm, justifyContent: 'center', alignItems: 'center', cursor: 'pointer' },
    segmentActive: { backgroundColor: colors.raised, ...shadow.card },
    segmentText: { fontFamily: font.family, fontSize: 12.5, color: colors.sub, fontWeight: '600' },
    segmentTextActive: { color: colors.ink },

    toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 8, cursor: 'pointer' },
    track: {
      width: 38,
      height: 22,
      borderRadius: 11,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.sunken,
      justifyContent: 'center',
    },
    knob: {
      position: 'absolute',
      width: 16,
      height: 16,
      borderRadius: 8,
      // 开关滑块始终用纯白：轨道无论是深灰（关）还是蓝（开）都能看清
      backgroundColor: colors.white,
      ...shadow.card,
    },
    toggleLabel: { fontFamily: font.family, fontSize: 12.5, color: colors.ink2 },
    toggles: { flexDirection: 'row', gap: 18, flexWrap: 'wrap' },

    accRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      padding: 10,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineSoft,
      backgroundColor: colors.surfaceAlt,
    },
    accIcon: {
      width: 32,
      height: 32,
      borderRadius: radius.sm,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: hairline,
      borderColor: colors.line,
    },
    accName: { fontFamily: font.family, fontSize: 13, fontWeight: '600', color: colors.ink },
    accMeta: { fontFamily: font.family, fontSize: 11.5, color: colors.faint },
    accSend: { fontFamily: font.family, fontSize: 11.5, color: colors.ok },
    accNoSend: { fontFamily: font.family, fontSize: 11.5, color: colors.warn },
    accError: { fontFamily: font.family, fontSize: 11.5, color: colors.danger },
    syncDetails: { gap: 4, paddingHorizontal: 12, paddingBottom: 6 },
    statusPill: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    statusDot: { width: 6, height: 6, borderRadius: 3 },
    statusText: { fontFamily: font.family, fontSize: 11.5, fontWeight: '600' },

    form: {
      gap: 12,
      padding: 14,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surfaceAlt,
    },
    subTitle: { fontFamily: font.family, fontSize: 12.5, fontWeight: '700', color: colors.ink2 },
    smtpToggle: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 4, cursor: 'pointer' },
    smtpToggleText: { fontFamily: font.family, fontSize: 12.5, fontWeight: '600', color: colors.accent },
    presetRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
    presetChip: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: radius.sm,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.raised,
      cursor: 'pointer',
    },
    presetChipActive: { borderColor: colors.accent, backgroundColor: colors.accentSoft },
    presetChipText: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.sub },
    presetChipTextActive: { color: colors.accent },
    presetNote: { fontFamily: font.family, fontSize: 11.5, lineHeight: 17, color: colors.sub },
    addBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 34,
      paddingHorizontal: 12,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.accentSoft2,
      backgroundColor: colors.accentSoft,
      cursor: 'pointer',
    },
    addBtnText: { fontFamily: font.family, fontSize: 13, fontWeight: '600', color: colors.accent },
    /** 导入导出按钮：贴右侧，只有键盘用户会用到，做次级样式 */
    ioGroup: { flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: 'auto' },
    ioBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      height: 30,
      paddingHorizontal: 10,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surface,
      cursor: 'pointer',
    },
    ioBtnText: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.ink2 },
    secondaryBtn: {
      height: 42,
      paddingHorizontal: 16,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
      cursor: 'pointer',
    },
    secondaryText: { fontFamily: font.family, fontSize: 14, fontWeight: '600', color: colors.ink2 },
    textBtn: { height: 42, justifyContent: 'center', paddingHorizontal: 4, cursor: 'pointer' },
    textBtnLabel: { fontFamily: font.family, fontSize: 13, color: colors.sub },
    emptyText: { fontFamily: font.family, fontSize: 12.5, color: colors.faint },
    footnote: { fontFamily: font.family, fontSize: 11.5, color: colors.faint, textAlign: 'center', marginTop: 4 },
  });

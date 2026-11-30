/**
 * 账号配置的导入 / 导出弹层（设置 → 邮箱账号）。
 *
 * 为什么是「文件 / 粘贴」而不是自动同步：客户端连的是自建后端，账号存在后端库里，
 * 换一台电脑只是换前端，账号本来就在；真正要搬的场景是「换后端」或「备份」，
 * 所以做成一份可带走、可留档的 JSON，加密与否由用户决定。
 *
 * 口令只在本地参与加密，不会写进文件。
 */
import { useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextStyle,
} from 'react-native';
import type { Account, Api, ImportResult } from '../api';
import { font, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';
import { DialogButton, DialogShell } from './Dialog';
import { canUseFiles, copyText, downloadText, exportFileName, pickTextFile } from '../lib/files';

// react-native-web 的 TextInput 在 web 上是原生 input，去掉聚焦时那圈默认描边
const fieldStyle = (colors: Palette): TextStyle => ({
  ...(Platform.OS === 'web' ? ({ outlineStyle: 'none' } as unknown as TextStyle) : null),
  borderWidth: hairline,
  borderColor: colors.lineStrong,
  backgroundColor: colors.field,
  color: colors.ink,
});

/** 单选小标签（冲突处理用） */
function Choice<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string; hint: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <View style={styles.choiceRow}>
      {options.map((o) => {
        const active = o.value === value;
        return (
          <Pressable
            key={o.value}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            accessibilityLabel={o.label}
            onPress={() => onChange(o.value)}
            style={[
              styles.choice,
              { borderColor: active ? colors.accent : colors.lineStrong, backgroundColor: active ? colors.accentSoft : colors.field },
            ]}
          >
            <Text style={[styles.choiceLabel, { color: active ? colors.accent : colors.ink2 }]}>{o.label}</Text>
            <Text style={styles.choiceHint}>{o.hint}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** 导出：先选口令（可留空），再生成 / 复制 / 保存文件 */
export function ExportDialog({ api, onClose }: { api: Api; onClose: () => void }) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [flash, setFlash] = useState<string | null>(null);

  const pw = passphrase.trim();

  async function generate() {
    setBusy(true);
    setError(null);
    setFlash(null);
    setText(null);
    setWarnings([]);
    try {
      const payload = await api.exportAccounts(pw || undefined);
      setText(JSON.stringify(payload, null, 2));
      setWarnings(payload.warnings ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <DialogShell
      title="导出账号配置"
      hint="把账号、授权码与各自的邮件签名打包成一份 JSON，另一台电脑在「导入账号配置」里还原。授权码会一起导出，建议设个口令。"
      onClose={onClose}
      maxWidth={520}
      footer={<DialogButton label="完成" primary onPress={onClose} />}
    >
      <Text style={styles.label}>口令（可选）</Text>
      <TextInput
        style={styles.input}
        value={passphrase}
        onChangeText={(v) => {
          setPassphrase(v);
          // 口令变了，之前生成的内容就作废，避免「看着是加密的、其实是旧明文的」
          setText(null);
          setFlash(null);
        }}
        placeholder="设一个只有你记得的口令，导入时要填"
        placeholderTextColor={colors.faint}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="导出口令"
      />
      <Text style={pw ? styles.hintOk : styles.hintWarn}>
        {pw
          ? '文件内容会用这个口令加密（scrypt + AES-256-GCM），口令不会写进文件 —— 忘了就再也解不开。'
          : '不设口令 = 文件里是明文授权码。文件被谁拿到，谁就能收发你的邮件；只在可信的电脑之间传就还好。'}
      </Text>

      <View style={styles.row}>
        <DialogButton label="生成导出内容" primary busy={busy} onPress={() => void generate()} />
        {text ? <Text style={styles.dim}>共 {text.length} 字符</Text> : null}
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {text ? (
        <>
          <ScrollView style={styles.jsonBox} contentContainerStyle={styles.jsonInner} showsVerticalScrollIndicator>
            <TextInput
              style={styles.jsonText}
              value={text}
              multiline
              editable={false}
              selectTextOnFocus
              accessibilityLabel="导出内容"
            />
          </ScrollView>
          <View style={styles.row}>
            <DialogButton
              label="复制"
              onPress={() => {
                void copyText(text).then((ok) =>
                  setFlash(ok ? '已复制到剪贴板' : '复制被系统拦下了，请点进文本框 Ctrl+A 全选复制'),
                );
              }}
            />
            {canUseFiles ? (
              <DialogButton
                label="保存为 .json"
                onPress={() => {
                  const ok = downloadText(exportFileName(), text);
                  setFlash(ok ? '已保存到下载目录' : '当前环境不支持直接保存，请手动全选复制');
                }}
              />
            ) : null}
            {flash ? <Text style={styles.ok}>{flash}</Text> : null}
          </View>
          {warnings.length > 0 ? (
            <View style={styles.warnBox}>
              {warnings.map((w) => (
                <Text key={w} style={styles.warnText}>
                  · {w}
                </Text>
              ))}
            </View>
          ) : null}
          <Text style={styles.hintNeutral}>
            导入完成后建议把这个文件（和剪贴板）清掉：它等价于一串邮箱密码。
          </Text>
        </>
      ) : null}
    </DialogShell>
  );
}

/** 导入：粘贴 / 选文件 → 填口令（若加密）→ 选冲突处理 → 导入 */
export function ImportDialog({
  api,
  onClose,
  onImported,
}: {
  api: Api;
  onClose: () => void;
  onImported: (accounts: Account[]) => void;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const [raw, setRaw] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [mode, setMode] = useState<'skip' | 'overwrite'>('skip');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  async function pickFile() {
    setError(null);
    const f = await pickTextFile();
    if (!f) return;
    setRaw(f.text);
    setFileName(f.name);
    setResult(null);
  }

  async function submit() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const json = await api.importAccounts({
        data: raw,
        passphrase: passphrase.trim() || undefined,
        mode,
      });
      setResult(json);
      onImported(json.accounts);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const done = result !== null;

  return (
    <DialogShell
      title="导入账号配置"
      hint="把另一台电脑导出的 JSON 粘贴进来，或选择一个 .json 文件。导入后会立刻开始后台同步。"
      onClose={onClose}
      maxWidth={560}
      footer={
        <>
          <DialogButton label={done ? '完成' : '取消'} onPress={onClose} />
          {done ? null : <DialogButton label="导入" primary busy={busy} onPress={() => void submit()} />}
        </>
      }
    >
      <View style={styles.row}>
        {canUseFiles ? <DialogButton label="选择文件…" onPress={() => void pickFile()} /> : null}
        <Text style={styles.dim} numberOfLines={1}>
          {fileName ? `已读取 ${fileName}` : '也可以直接粘贴 JSON 内容'}
        </Text>
      </View>

      <TextInput
        style={styles.textarea}
        value={raw}
        onChangeText={(v) => {
          setRaw(v);
          setResult(null);
          setError(null);
        }}
        placeholder={'在这里粘贴导出内容，以 { 开头\n（约 1–3 KB，粘贴后会自动折行显示）'}
        placeholderTextColor={colors.faint}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="导入内容"
      />

      <Text style={styles.label}>口令</Text>
      <TextInput
        style={styles.input}
        value={passphrase}
        onChangeText={setPassphrase}
        placeholder="文件设了口令才需要填"
        placeholderTextColor={colors.faint}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="导入口令"
      />

      <Text style={styles.label}>同一个账号已经存在时</Text>
      <Choice
        value={mode}
        onChange={setMode}
        options={[
          { value: 'skip', label: '跳过', hint: '保留本机现有配置，不覆盖' },
          { value: 'overwrite', label: '覆盖', hint: '用文件里的配置更新，已同步的邮件不丢' },
        ]}
      />

      {error ? <Text style={styles.error}>{error}</Text> : null}

      {result ? (
        <View style={styles.resultBox}>
          <Text style={styles.resultTitle}>
            导入完成：新增 {result.added.length} 个
            {result.updated.length ? ` · 覆盖 ${result.updated.length} 个` : ''}
            {result.skipped.length ? ` · 跳过 ${result.skipped.length} 个` : ''}
            {result.failed.length ? ` · 失败 ${result.failed.length} 个` : ''}
          </Text>
          {result.updated.length ? <Text style={styles.resultLine}>已覆盖：{result.updated.join('、')}</Text> : null}
          {result.skipped.length ? <Text style={styles.resultLine}>已跳过：{result.skipped.map((s) => s.name).join('、')}</Text> : null}
          {result.failed.map((f) => (
            <Text key={`${f.name}-${f.reason}`} style={styles.resultFail}>
              · {f.name}：{f.reason}
            </Text>
          ))}
          {result.added.length || result.updated.length ? (
            <Text style={styles.resultHint}>首次同步会拉取最近的邮件，稍等片刻回到主界面就能看到。</Text>
          ) : null}
        </View>
      ) : busy ? (
        <View style={styles.busyRow}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text style={styles.dim}>正在导入…</Text>
        </View>
      ) : null}
    </DialogShell>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    label: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.ink2, marginTop: 2 },
    input: {
      height: 34,
      paddingHorizontal: 10,
      borderRadius: radius.md,
      fontFamily: font.family,
      fontSize: 13,
      ...fieldStyle(colors),
    },
    textarea: {
      height: 132,
      paddingHorizontal: 10,
      paddingTop: 8,
      paddingBottom: 8,
      borderRadius: radius.md,
      fontFamily: font.mono,
      fontSize: 11.5,
      lineHeight: 16,
      textAlignVertical: 'top',
      ...fieldStyle(colors),
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    dim: { fontFamily: font.family, fontSize: 11.5, color: colors.faint },
    ok: { fontFamily: font.family, fontSize: 11.5, color: colors.ok },
    error: { fontFamily: font.family, fontSize: 12, color: colors.danger, lineHeight: 18 },
    hintWarn: { fontFamily: font.family, fontSize: 11.5, lineHeight: 17, color: colors.danger },
    hintOk: { fontFamily: font.family, fontSize: 11.5, lineHeight: 17, color: colors.ok },
    hintNeutral: { fontFamily: font.family, fontSize: 11.5, lineHeight: 17, color: colors.faint },
    jsonBox: {
      maxHeight: 150,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.sunken,
    },
    jsonInner: { padding: 8 },
    jsonText: {
      minHeight: 120,
      fontFamily: font.mono,
      fontSize: 10.5,
      lineHeight: 15,
      color: colors.ink2,
    },
    warnBox: {
      gap: 3,
      padding: 8,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surfaceAlt,
    },
    warnText: { fontFamily: font.family, fontSize: 11, lineHeight: 16, color: colors.ink2 },
    resultBox: {
      gap: 4,
      padding: 10,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.accentSoft2,
      backgroundColor: colors.accentSoft,
    },
    resultTitle: { fontFamily: font.family, fontSize: 12.5, fontWeight: '700', color: colors.ink },
    resultLine: { fontFamily: font.family, fontSize: 11.5, lineHeight: 17, color: colors.ink2 },
    resultFail: { fontFamily: font.family, fontSize: 11.5, lineHeight: 17, color: colors.danger },
    resultHint: { fontFamily: font.family, fontSize: 11.5, lineHeight: 17, color: colors.sub },
    busyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    choiceRow: { flexDirection: 'row', gap: 8 },
    choice: {
      flex: 1,
      gap: 2,
      paddingVertical: 8,
      paddingHorizontal: 10,
      borderRadius: radius.md,
      borderWidth: hairline,
      cursor: 'pointer',
    },
    choiceLabel: { fontFamily: font.family, fontSize: 12.5, fontWeight: '600' },
    choiceHint: { fontFamily: font.family, fontSize: 11, lineHeight: 15, color: colors.faint },
  });

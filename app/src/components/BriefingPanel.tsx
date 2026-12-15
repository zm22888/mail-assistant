/** 每日晨报查看与即时生成弹层：支持历史切换、一键生成、复制 Markdown、点击相关邮件直达阅读页 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { Api, BriefingHighlight, BriefingItem, BriefingRefMessage } from '../api';
import Icon from './Icon';
import { IconButton, SolidButton } from './Buttons';
import { fmtFullTime, font, hairline, radius, type Palette, type Shadows } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';
import { useShortcuts } from '../lib/useShortcuts';

const WINDOWS = [24, 48, 72];

export default function BriefingPanel({
  api,
  onClose,
  onOpenMessage,
  onOpenSettings,
}: {
  api: Api;
  onClose: () => void;
  onOpenMessage: (messageId: string) => void;
  onOpenSettings: () => void;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const [list, setList] = useState<BriefingItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [windowHours, setWindowHours] = useState(24);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await api.briefings(20);
      setList(items);
      setSelectedId((prev) => (prev && items.some((x) => x.id === prev) ? prev : items[0]?.id ?? null));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useShortcuts({ keys: { Escape: onClose }, inInput: { Escape: onClose } }, true);

  const current = useMemo(() => list.find((x) => x.id === selectedId) ?? list[0] ?? null, [list, selectedId]);
  const refMap = useMemo(() => {
    const map = new Map<string, BriefingRefMessage>();
    if (current) {
      for (const r of current.references) map.set(r.id, r);
    }
    return map;
  }, [current]);

  async function runGenerate(forceMode?: 'local') {
    setGenerating(true);
    setError(null);
    try {
      const created = await api.generateBriefing({
        windowHours,
        ...(forceMode ? { mode: forceMode } : {}),
      });
      setList((prev) => [created, ...prev.filter((x) => x.id !== created.id)]);
      setSelectedId(created.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setGenerating(false);
    }
  }

  async function removeBriefing(id: string) {
    try {
      await api.deleteBriefing(id);
      setList((prev) => {
        const next = prev.filter((x) => x.id !== id);
        if (selectedId === id) setSelectedId(next[0]?.id ?? null);
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function copyMarkdown() {
    if (!current) return;
    try {
      if (Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(current.markdown);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      /* 忽略剪贴板权限错误 */
    }
  }

  function prioStyle(p: BriefingHighlight['priority']) {
    if (p === 'high') return { bg: colors.dangerSoft, fg: colors.danger, label: '高优先' };
    if (p === 'low') return { bg: colors.surfaceAlt, fg: colors.sub, label: '常规' };
    return { bg: colors.accentSoft, fg: colors.accent, label: '待关注' };
  }

  return (
    <Modal transparent animationType="fade" visible onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.sheet}>
          <View style={styles.header}>
            <View style={styles.headerTitleWrap}>
              <View style={styles.badgeIcon}>
                <Icon name="sparkle" size={16} color={colors.accent} />
              </View>
              <View>
                <Text style={styles.title}>每日晨报</Text>
                <Text style={styles.subtitle}>自动提炼近期收件箱重点待办与分类概览</Text>
              </View>
            </View>
            <View style={styles.headerActions}>
              <View style={styles.windowGroup}>
                {WINDOWS.map((h) => {
                  const active = windowHours === h;
                  return (
                    <Pressable
                      key={h}
                      accessibilityRole="button"
                      onPress={() => setWindowHours(h)}
                      style={[styles.windowBtn, active && { backgroundColor: colors.accentSoft }]}
                    >
                      <Text style={[styles.windowText, active && { color: colors.accent }]}>{h}h</Text>
                    </Pressable>
                  );
                })}
              </View>
              <SolidButton
                label={generating ? '生成中' : '立即生成'}
                icon="sparkle"
                busy={generating}
                disabled={generating}
                onPress={() => void runGenerate()}
              />
              <IconButton
                icon="settings"
                label="晨报设置"
                onPress={() => {
                  onClose();
                  onOpenSettings();
                }}
                size={34}
              />
              <IconButton icon="close" label="关闭" onPress={onClose} size={34} />
            </View>
          </View>

          {error ? (
            <View style={styles.errBanner}>
              <Text style={styles.errText}>{error}</Text>
              <View style={styles.errActions}>
                <Pressable accessibilityRole="button" onPress={() => void runGenerate('local')} style={styles.errLinkBtn}>
                  <Text style={styles.errLinkText}>改用本地规则生成</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    onClose();
                    onOpenSettings();
                  }}
                  style={styles.errLinkBtn}
                >
                  <Text style={styles.errLinkText}>前往配置 AI 接口</Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {list.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.historyStrip}
              contentContainerStyle={styles.historyContent}
            >
              {list.map((b) => {
                const active = b.id === current?.id;
                return (
                  <Pressable
                    key={b.id}
                    accessibilityRole="button"
                    onPress={() => setSelectedId(b.id)}
                    style={[
                      styles.historyChip,
                      active && { backgroundColor: colors.accentSoft, borderColor: colors.accent },
                    ]}
                  >
                    <Text style={[styles.historyDate, active && { color: colors.accent }]}>
                      {b.dateKey} · {b.messageCount} 封
                    </Text>
                    <Text style={styles.historyMeta}>
                      {b.mode === 'llm' ? b.model || 'AI' : '本地规则'}
                      {b.trigger === 'schedule' ? ' · 定时' : ''}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            {loading ? (
              <View style={styles.center}>
                <ActivityIndicator color={colors.accent} />
                <Text style={styles.muted}>正在读取历史晨报…</Text>
              </View>
            ) : !current ? (
              <View style={styles.center}>
                <Icon name="sparkle" size={32} color={colors.faint} />
                <Text style={styles.emptyTitle}>还没有生成过晨报</Text>
                <Text style={styles.muted}>
                  点击右上角「立即生成」，即可按当前配置整理近 {windowHours} 小时的收件箱邮件。未配置 AI API Key 时也可先用本地规则体验。
                </Text>
                <View style={styles.emptyActions}>
                  <SolidButton
                    label="按当前配置生成"
                    icon="sparkle"
                    busy={generating}
                    disabled={generating}
                    onPress={() => void runGenerate()}
                  />
                  <Pressable
                    accessibilityRole="button"
                    disabled={generating}
                    onPress={() => void runGenerate('local')}
                    style={styles.secondaryBtn}
                  >
                    <Text style={styles.secondaryText}>本地规则快速生成</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View style={{ gap: 16 }}>
                <View style={styles.metaBar}>
                  <Text style={styles.metaText}>
                    生成于 {fmtFullTime(current.createdAt)} · 覆盖近 {current.windowHours} 小时共 {current.messageCount} 封（未读{' '}
                    {current.unreadCount}）· {current.mode === 'llm' ? `AI (${current.model || 'LLM'})` : '本地规则'}
                    {current.pushed ? ' · 已推送' : ''}
                  </Text>
                  <View style={styles.metaBtns}>
                    {Platform.OS === 'web' ? (
                      <Pressable accessibilityRole="button" onPress={() => void copyMarkdown()} style={styles.miniBtn}>
                        <Text style={styles.miniBtnText}>{copied ? '已复制' : '复制 Markdown'}</Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => void removeBriefing(current.id)}
                      style={styles.miniBtn}
                    >
                      <Text style={[styles.miniBtnText, { color: colors.danger }]}>删除</Text>
                    </Pressable>
                  </View>
                </View>

                <View style={styles.headlineCard}>
                  <Text style={styles.sectionLabel}>今日总览</Text>
                  <Text style={styles.headlineText}>{current.headline}</Text>
                </View>

                {current.warnings && current.warnings.length > 0 ? (
                  <Text style={[styles.muted, { color: colors.warn }]}>提示：{current.warnings.join('；')}</Text>
                ) : null}

                {current.highlights.length > 0 ? (
                  <View style={styles.section}>
                    <Text style={styles.sectionTitle}>重点与待办（{current.highlights.length}）</Text>
                    <View style={{ gap: 10 }}>
                      {current.highlights.map((h, idx) => {
                        const badge = prioStyle(h.priority);
                        return (
                          <View key={`${h.title}-${idx}`} style={styles.itemCard}>
                            <View style={styles.itemHead}>
                              <View style={[styles.prioPill, { backgroundColor: badge.bg }]}>
                                <Text style={[styles.prioText, { color: badge.fg }]}>{badge.label}</Text>
                              </View>
                              <Text style={styles.itemTitle}>{h.title}</Text>
                            </View>
                            <Text style={styles.itemSummary}>{h.summary}</Text>
                            {h.action ? <Text style={styles.itemAction}>建议：{h.action}</Text> : null}
                            {h.messageIds.length > 0 ? (
                              <View style={styles.refWrap}>
                                {h.messageIds.map((mid) => {
                                  const ref = refMap.get(mid);
                                  if (!ref) return null;
                                  return (
                                    <Pressable
                                      key={mid}
                                      accessibilityRole="button"
                                      onPress={() => {
                                        onClose();
                                        onOpenMessage(mid);
                                      }}
                                      style={styles.refChip}
                                    >
                                      <Icon name="mail" size={12} color={colors.accent} />
                                      <Text style={styles.refText} numberOfLines={1}>
                                        {ref.from} · {ref.subject}
                                      </Text>
                                    </Pressable>
                                  );
                                })}
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {current.categories.length > 0 ? (
                  <View style={styles.section}>
                    <Text style={styles.sectionTitle}>分类概览</Text>
                    <View style={{ gap: 8 }}>
                      {current.categories.map((c, idx) => (
                        <View key={`${c.name}-${idx}`} style={styles.catCard}>
                          <View style={styles.catHead}>
                            <Text style={styles.catName}>{c.name}</Text>
                            <Text style={styles.catCount}>{c.count} 封</Text>
                          </View>
                          {c.summary ? <Text style={styles.itemSummary}>{c.summary}</Text> : null}
                          {c.messageIds.length > 0 ? (
                            <View style={styles.refWrap}>
                              {c.messageIds.slice(0, 5).map((mid) => {
                                const ref = refMap.get(mid);
                                if (!ref) return null;
                                return (
                                  <Pressable
                                    key={mid}
                                    accessibilityRole="button"
                                    onPress={() => {
                                      onClose();
                                      onOpenMessage(mid);
                                    }}
                                    style={styles.refChip}
                                  >
                                    <Text style={styles.refText} numberOfLines={1}>
                                      {ref.subject}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          ) : null}
                        </View>
                      ))}
                    </View>
                  </View>
                ) : null}
              </View>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette, shadow: Shadows) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.42)',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 16,
    },
    sheet: {
      width: '100%',
      maxWidth: 820,
      maxHeight: '88%',
      backgroundColor: colors.surface,
      borderRadius: radius.xl,
      borderWidth: hairline,
      borderColor: colors.line,
      overflow: 'hidden',
      ...shadow.pop,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 10,
      paddingHorizontal: 18,
      paddingVertical: 14,
      borderBottomWidth: hairline,
      borderBottomColor: colors.line,
      backgroundColor: colors.surface,
    },
    headerTitleWrap: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    badgeIcon: {
      width: 34,
      height: 34,
      borderRadius: 10,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    title: { fontFamily: font.family, fontSize: 16, fontWeight: '700', color: colors.ink },
    subtitle: { fontFamily: font.family, fontSize: 12, color: colors.sub },
    headerActions: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
    windowGroup: {
      flexDirection: 'row',
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surfaceAlt,
      padding: 2,
    },
    windowBtn: { paddingHorizontal: 8, paddingVertical: 5, borderRadius: radius.sm },
    windowText: { fontFamily: font.mono, fontSize: 11.5, fontWeight: '600', color: colors.sub },
    errBanner: {
      paddingHorizontal: 18,
      paddingVertical: 10,
      backgroundColor: colors.dangerSoft,
      borderBottomWidth: hairline,
      borderBottomColor: colors.line,
      gap: 6,
    },
    errText: { fontFamily: font.family, fontSize: 12.5, color: colors.danger, lineHeight: 18 },
    errActions: { flexDirection: 'row', gap: 14 },
    errLinkBtn: { paddingVertical: 2 },
    errLinkText: { fontFamily: font.family, fontSize: 12, fontWeight: '700', color: colors.accent },
    historyStrip: {
      maxHeight: 54,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
      backgroundColor: colors.surfaceAlt,
    },
    historyContent: { paddingHorizontal: 16, paddingVertical: 8, gap: 8, alignItems: 'center' },
    historyChip: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surface,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    historyDate: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.ink2 },
    historyMeta: { fontFamily: font.family, fontSize: 11, color: colors.faint },
    body: { flex: 1 },
    bodyContent: { padding: 18, paddingBottom: 28 },
    center: { alignItems: 'center', justifyContent: 'center', paddingVertical: 48, gap: 10 },
    emptyTitle: { fontFamily: font.family, fontSize: 15, fontWeight: '700', color: colors.ink },
    muted: { fontFamily: font.family, fontSize: 12.5, color: colors.sub, textAlign: 'center', lineHeight: 19, maxWidth: 460 },
    emptyActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 6 },
    secondaryBtn: {
      height: 36,
      paddingHorizontal: 14,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surfaceAlt,
      alignItems: 'center',
      justifyContent: 'center',
    },
    secondaryText: { fontFamily: font.family, fontSize: 13, fontWeight: '600', color: colors.ink2 },
    metaBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'wrap',
      gap: 8,
    },
    metaText: { fontFamily: font.family, fontSize: 12, color: colors.faint },
    metaBtns: { flexDirection: 'row', gap: 8 },
    miniBtn: {
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: radius.sm,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surfaceAlt,
    },
    miniBtnText: { fontFamily: font.family, fontSize: 11.5, fontWeight: '600', color: colors.ink2 },
    headlineCard: {
      padding: 14,
      borderRadius: radius.lg,
      backgroundColor: colors.accentSoft,
      borderWidth: hairline,
      borderColor: colors.line,
      gap: 4,
    },
    sectionLabel: { fontFamily: font.family, fontSize: 11, fontWeight: '700', color: colors.accent, letterSpacing: 0.4 },
    headlineText: { fontFamily: font.family, fontSize: 14.5, fontWeight: '600', color: colors.ink, lineHeight: 22 },
    section: { gap: 8 },
    sectionTitle: { fontFamily: font.family, fontSize: 13.5, fontWeight: '700', color: colors.ink },
    itemCard: {
      padding: 13,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surfaceAlt,
      gap: 6,
    },
    itemHead: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    prioPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill },
    prioText: { fontFamily: font.family, fontSize: 11, fontWeight: '700' },
    itemTitle: { fontFamily: font.family, fontSize: 13.5, fontWeight: '700', color: colors.ink, flex: 1 },
    itemSummary: { fontFamily: font.family, fontSize: 12.5, color: colors.ink2, lineHeight: 19 },
    itemAction: { fontFamily: font.family, fontSize: 12, color: colors.accent, fontWeight: '600' },
    refWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 2 },
    refChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      maxWidth: '100%',
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: radius.pill,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.surface,
    },
    refText: { fontFamily: font.family, fontSize: 11.5, color: colors.ink2, maxWidth: 320 },
    catCard: {
      padding: 12,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineSoft,
      backgroundColor: colors.surface,
      gap: 5,
    },
    catHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
    catName: { fontFamily: font.family, fontSize: 13, fontWeight: '700', color: colors.ink },
    catCount: { fontFamily: font.mono, fontSize: 11.5, color: colors.sub },
  });

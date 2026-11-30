/** 入口：设置页 / 收件箱两个页面；桌面端在收件箱内做三栏，不额外跳页 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { Api, loadSettings, type Settings } from './src/api';
import Setup from './src/screens/Setup';
import Home from './src/screens/Home';
import Icon from './src/components/Icon';
import { ThemeProvider, useColors, useStyles, useTheme } from './src/ThemeProvider';
import type { Palette } from './src/theme';

export default function App() {
  return (
    <ThemeProvider>
      <Shell />
    </ThemeProvider>
  );
}

function Shell() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [ready, setReady] = useState(false);
  const [route, setRoute] = useState<'home' | 'setup'>('home');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** 从设置页返回时自增，通知收件箱重新拉账号与列表 */
  const [refreshTick, setRefreshTick] = useState(0);
  const { dark } = useTheme();
  const styles = useStyles(makeStyles);
  const colors = useColors();

  useEffect(() => {
    loadSettings().then((s) => {
      setSettings(s);
      setReady(true);
    });
  }, []);

  const api = useMemo(() => (settings ? new Api(settings.baseUrl, settings.token) : null), [settings]);

  const handleSaved = useCallback((s: Settings) => {
    const firstTime = settings === null;
    setSettings(s);
    // 首次配置完成后直接进收件箱；后续在设置页保存则留在原地
    if (firstTime) setRoute('home');
    setRefreshTick((n) => n + 1);
  }, [settings]);

  if (!ready) {
    return (
      <SafeAreaProvider>
        <StatusBar style={dark ? 'light' : 'dark'} />
        <View style={styles.splash}>
          <View style={styles.mark}>
            <Icon name="mail" size={22} color={colors.white} strokeWidth={1.9} />
          </View>
          <ActivityIndicator color={colors.accent} style={{ marginTop: 18 }} />
        </View>
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style={dark ? 'light' : 'dark'} />
      {!api || route === 'setup' ? (
        <Setup
          api={api}
          initial={settings ?? undefined}
          onSaved={handleSaved}
          onBack={api ? () => setRoute('home') : undefined}
          onAccountsChanged={() => setRefreshTick((n) => n + 1)}
        />
      ) : (
        <Home
          api={api}
          refreshToken={refreshTick}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onOpenSettings={() => setRoute('setup')}
        />
      )}
    </SafeAreaProvider>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    splash: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.canvas },
    mark: {
      width: 44,
      height: 44,
      borderRadius: 13,
      backgroundColor: colors.accentFill,
      alignItems: 'center',
      justifyContent: 'center',
    },
  });

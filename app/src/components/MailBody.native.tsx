/** 原生端邮件正文渲染：WebView 沙箱（禁 JS） */
import { Text } from 'react-native';
import { WebView } from 'react-native-webview';
import type { MailBodyProps } from '../theme';

export default function MailBody({ html, text }: MailBodyProps) {
  if (html) {
    return (
      <WebView
        source={{ html }}
        originWhitelist={['*']}
        javaScriptEnabled={false}
        setSupportMultipleWindows={false}
        style={{ flex: 1, backgroundColor: '#fff', minHeight: 560 }}
      />
    );
  }
  return (
    <Text style={{ color: '#1c1e21', fontSize: 15, lineHeight: 24, padding: 4 }}>
      {text || '（无正文）'}
    </Text>
  );
}

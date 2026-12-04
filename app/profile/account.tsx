import { useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Button } from '../../src/components/common/button';
import { Screen } from '../../src/components/layout/screen';
import { TopBar } from '../../src/components/layout/top-bar';
import { useAccountSession } from '../../src/components/auth/account-session-context';
import { useEmailCodeCooldown } from '../../src/hooks/use-email-code-cooldown';
import {
  AccountAuthError, deleteAccount, logoutAccount, requestAccountDeletionEmailCode,
} from '../../src/services/account-auth';
import { colors } from '../../src/theme/tokens';

export default function AccountScreen() {
  const router = useRouter();
  const { session } = useAccountSession();
  const cooldown = useEmailCodeCooldown(`delete:${session?.user.id ?? 'anonymous'}`);
  const [showDelete, setShowDelete] = useState(false);
  const [password, setPassword] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [maskedEmail, setMaskedEmail] = useState('');
  const [error, setError] = useState('');
  const [sendError, setSendError] = useState('');
  const [busy, setBusy] = useState<'send' | 'delete' | 'logout'>();
  const pending = useRef(false);

  const clearChallenge = () => {
    setEmailCode('');
    setChallengeId('');
    setMaskedEmail('');
  };

  const goBack = () => {
    if (pending.current) return;
    if (showDelete) {
      setShowDelete(false);
      setPassword('');
      clearChallenge();
      setError('');
      setSendError('');
    } else if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/profile');
  };

  const run = async (action: NonNullable<typeof busy>, operation: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(action);
    setError('');
    try {
      await operation();
    } finally {
      pending.current = false;
      setBusy(undefined);
    }
  };

  const signOut = () => Alert.alert('退出登录', '退出后需要使用账号和密码重新登录。', [
    { text: '取消', style: 'cancel' },
    { text: '退出登录', style: 'destructive', onPress: () => {
      void run('logout', async () => {
        try {
          const result = await logoutAccount();
          router.replace('/auth/login');
          if (!result.serverRevoked) Alert.alert('已退出本机', '网络未连接，服务端会话将在有效期后失效。');
        } catch {
          Alert.alert('暂时无法退出', '请检查网络后重试。');
        }
      });
    } },
  ]);

  const sendCode = () => {
    if (pending.current || cooldown.remaining > 0) return;
    if (password.length < 8 || password.length > 128) return setSendError('请输入当前密码（8 至 128 位）。');
    setSendError('');
    void run('send', async () => {
      try {
        const challenge = await requestAccountDeletionEmailCode(password);
        setChallengeId(challenge.challengeId);
        setMaskedEmail(challenge.maskedEmail ?? '已验证邮箱');
        setEmailCode('');
        cooldown.start();
      } catch (caught) {
        if (caught instanceof AccountAuthError && caught.code === 'email_code_cooldown' && caught.retryAfterSeconds) {
          cooldown.start(caught.retryAfterSeconds);
        }
        setSendError(caught instanceof AccountAuthError ? caught.message : '验证码发送失败，请重试。');
      }
    });
  };

  const confirmDeletion = () => {
    if (pending.current) return;
    if (!password) return setError('请输入当前密码。');
    if (!challengeId || !/^\d{6}$/.test(emailCode)) return setError('请先获取并输入6位邮箱验证码。');
    void run('delete', async () => {
      try {
        const result = await deleteAccount(password, challengeId, emailCode);
        router.replace('/auth/login');
        if (result.cleanupPending) Alert.alert('账号已注销', '账号和关联业务数据已删除，剩余媒体文件正在后台重试清理。');
      } catch (caught) {
        setError(caught instanceof AccountAuthError ? caught.message : '账号注销暂时未完成，请重试。');
      }
    });
  };

  const codeLabel = cooldown.remaining > 0 ? `${cooldown.remaining}秒后重新发送`
    : busy === 'send' ? '正在发送验证码' : challengeId ? '重新发送邮箱验证码' : '发送邮箱验证码';

  return (
    <Screen keyboardInsets header={<TopBar title={showDelete ? '永久注销账号' : '账号管理'} onBackPress={goBack} backDisabled={!!busy} />}>
      {showDelete ? (
        <View style={styles.group}>
          <Text style={styles.caption}>此操作会删除账号、日记、素材、聊天和相关记录，且无法恢复。请输入当前密码并验证账号邮箱。</Text>
          <TextInput
            accessibilityLabel="注销确认密码"
            autoCapitalize="none"
            editable={!busy}
            onChangeText={value => { setPassword(value); clearChallenge(); setError(''); setSendError(''); }}
            placeholder="当前密码"
            placeholderTextColor={colors.textMuted}
            secureTextEntry
            style={styles.input}
            value={password}
          />
          <Button label={codeLabel} variant="secondary" onPress={sendCode} disabled={!!busy || cooldown.remaining > 0} loading={busy === 'send'} loadingLabel="正在发送验证码" />
          {sendError ? <Text selectable accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.danger}>{sendError}</Text> : null}
          {maskedEmail ? <Text accessibilityLiveRegion="polite" style={styles.caption}>验证码已发送至 {maskedEmail}，10分钟内有效。</Text> : null}
          <TextInput
            accessibilityLabel="注销邮箱验证码"
            editable={!busy}
            keyboardType="number-pad"
            maxLength={6}
            onChangeText={setEmailCode}
            placeholder="6位邮箱验证码"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
            value={emailCode}
          />
          {error ? <Text selectable accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.danger}>{error}</Text> : null}
          <AccountAction label={busy === 'delete' ? '正在注销…' : '确认永久注销'} destructive disabled={!!busy} onPress={confirmDeletion} />
          <AccountAction label="暂不注销" disabled={!!busy} onPress={goBack} />
        </View>
      ) : (
        <>
          <View style={styles.identity}>
            <Text style={styles.caption}>当前账号</Text>
            <Text selectable style={[styles.label, styles.username]}>{session?.user.username}</Text>
          </View>
          <View style={styles.group}>
            <AccountAction label="修改密码" disabled={!!busy} onPress={() => router.push('/profile/change-password')} />
            <AccountAction label={busy === 'logout' ? '正在退出…' : '退出登录'} disabled={!!busy} onPress={signOut} />
            <AccountAction label="注销账号" destructive disabled={!!busy} onPress={() => setShowDelete(true)} />
          </View>
        </>
      )}
    </Screen>
  );
}

function AccountAction({ label, disabled, destructive, onPress }: {
  label: string; disabled: boolean; destructive?: boolean; onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.action, destructive && styles.dangerBorder, { opacity: disabled ? 0.5 : pressed ? 0.75 : 1 }]}
    >
      <Text style={[styles.label, destructive && styles.danger]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  identity: { gap: 6, padding: 16, borderRadius: 16, backgroundColor: colors.surfaceAlt },
  group: { gap: 12 },
  caption: { fontSize: 14, lineHeight: 22, color: colors.textSecondary },
  action: { minHeight: 56, padding: 14, borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 17, fontWeight: '600', color: colors.textPrimary, textAlign: 'center' },
  username: { textAlign: 'left' },
  danger: { color: colors.danger },
  dangerBorder: { borderColor: colors.danger },
  input: { minHeight: 48, paddingHorizontal: 14, borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, color: colors.textPrimary, fontSize: 15 },
});

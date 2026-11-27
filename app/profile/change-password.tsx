import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Button } from '../../src/components/common/button';
import { Screen } from '../../src/components/layout/screen';
import { useAccountSession } from '../../src/components/auth/account-session-context';
import { useEmailCodeCooldown } from '../../src/hooks/use-email-code-cooldown';
import { AccountAuthError, changeAccountPassword, requestPasswordChangeEmailCode } from '../../src/services/account-auth';
import { colors } from '../../src/theme/tokens';

export default function ChangePasswordScreen() {
  const router = useRouter();
  const { session } = useAccountSession();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [maskedEmail, setMaskedEmail] = useState('');
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const cooldown = useEmailCodeCooldown(`change:${session?.user.id ?? 'anonymous'}`);
  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/profile');
  };

  const sendCode = async () => {
    if (busy || sending || cooldown.remaining > 0) return;
    if (!currentPassword) {
      setError('请先输入当前密码。');
      return;
    }
    setSending(true);
    setError('');
    setChallengeId('');
    setMaskedEmail('');
    setEmailCode('');
    try {
      const challenge = await requestPasswordChangeEmailCode(currentPassword);
      setChallengeId(challenge.challengeId);
      cooldown.start();
      setMaskedEmail(challenge.maskedEmail ?? '已验证邮箱');
    } catch (caught) {
      if (caught instanceof AccountAuthError && caught.code === 'email_code_cooldown' && caught.retryAfterSeconds) {
        cooldown.start(caught.retryAfterSeconds);
      }
      setError(caught instanceof AccountAuthError ? caught.message : '验证码发送失败，请重试。');
    } finally {
      setSending(false);
    }
  };

  const submit = async () => {
    if (busy || sending) return;
    if (!currentPassword) {
      setError('请输入当前密码。');
      return;
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      setError('新密码长度需为8至128位。');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致。');
      return;
    }
    if (newPassword === currentPassword) {
      setError('新密码不能与当前密码相同。');
      return;
    }
    if (!challengeId || !/^\d{6}$/.test(emailCode)) {
      setError('请先获取并输入6位邮箱验证码。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await changeAccountPassword(currentPassword, newPassword, confirmPassword, challengeId, emailCode);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setEmailCode('');
      setChallengeId('');
      setDone(true);
    } catch (caught) {
      setError(caught instanceof AccountAuthError && (caught.code === 'timeout' || caught.code === 'network_error')
        ? '暂时无法确认结果，请尝试使用新密码登录，或重新获取验证码。'
        : caught instanceof AccountAuthError ? caught.message : '修改密码未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen contentStyle={styles.content}>
      <View style={styles.heading}>
        <Text style={styles.title}>修改密码</Text>
        <Text style={styles.subtitle}>验证当前密码和账号邮箱，再设置新密码</Text>
      </View>
      {done ? (
        <Text accessibilityLiveRegion="polite" style={styles.notice}>密码修改成功，当前登录状态保持不变。</Text>
      ) : (
        <View style={styles.form}>
          <TextInput
            accessibilityLabel="当前密码"
            autoCapitalize="none"
            editable={!busy && !sending}
            onChangeText={value => {
              setCurrentPassword(value);
              setChallengeId('');
              setMaskedEmail('');
              setEmailCode('');
            }}
            placeholder="当前密码"
            placeholderTextColor={colors.textMuted}
            secureTextEntry
            style={styles.input}
            value={currentPassword}
          />
          <Button
            label={cooldown.remaining > 0 ? `${cooldown.remaining}秒后重新发送` : challengeId ? '重新发送邮箱验证码' : '发送邮箱验证码'}
            onPress={() => void sendCode()}
            disabled={busy || sending || cooldown.remaining > 0}
            loading={sending}
            loadingLabel="正在发送验证码"
          />
          {maskedEmail ? <Text accessibilityLiveRegion="polite" style={styles.notice}>验证码已发送至 {maskedEmail}，10分钟内有效。</Text> : null}
          <TextInput
            accessibilityLabel="修改密码邮箱验证码"
            editable={!busy && !sending}
            keyboardType="number-pad"
            maxLength={6}
            onChangeText={setEmailCode}
            placeholder="6位邮箱验证码"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
            value={emailCode}
          />
          <TextInput
            accessibilityLabel="新密码"
            autoCapitalize="none"
            editable={!busy && !sending}
            onChangeText={setNewPassword}
            placeholder="新密码（至少8位）"
            placeholderTextColor={colors.textMuted}
            secureTextEntry
            style={styles.input}
            value={newPassword}
          />
          <TextInput
            accessibilityLabel="确认新密码"
            autoCapitalize="none"
            editable={!busy && !sending}
            onChangeText={setConfirmPassword}
            placeholder="再次输入新密码"
            placeholderTextColor={colors.textMuted}
            secureTextEntry
            style={styles.input}
            value={confirmPassword}
          />
          {error ? <Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
          <Button label="确认修改密码" onPress={() => void submit()} disabled={busy || sending} loading={busy} loadingLabel="正在修改密码" />
        </View>
      )}
      <Pressable accessibilityRole="button" disabled={busy || sending} onPress={goBack} style={styles.link}>
        <Text style={styles.linkText}>返回个人主页</Text>
      </Pressable>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'center', gap: 22, paddingTop: 28, paddingBottom: 28 },
  heading: { gap: 8, alignItems: 'center' },
  title: { color: colors.textPrimary, fontSize: 27, fontWeight: '700' },
  subtitle: { color: colors.textSecondary, fontSize: 14, textAlign: 'center' },
  form: { gap: 12 },
  input: { minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, color: colors.textPrimary, paddingHorizontal: 14, fontSize: 15 },
  notice: { color: colors.textSecondary, fontSize: 12, lineHeight: 18 },
  error: { color: colors.danger, fontSize: 13, lineHeight: 20 },
  link: { alignItems: 'center', paddingVertical: 6 },
  linkText: { color: colors.brandStrong, fontSize: 14, fontWeight: '600' },
});

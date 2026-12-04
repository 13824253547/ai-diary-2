import { useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Button } from '../../src/components/common/button';
import { Screen } from '../../src/components/layout/screen';
import { TopBar } from '../../src/components/layout/top-bar';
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
  const [sendError, setSendError] = useState('');
  const sendPending = useRef(false);
  const cooldown = useEmailCodeCooldown(`change:${session?.user.id ?? 'anonymous'}`);
  const goBack = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/profile/account');
  };

  const sendCode = async () => {
    if (busy || sendPending.current || cooldown.remaining > 0) return;
    if (currentPassword.length < 8 || currentPassword.length > 128) {
      setSendError('请输入当前密码（8 至 128 位）。');
      return;
    }
    sendPending.current = true;
    setSending(true);
    setError('');
    setSendError('');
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
      setSendError(caught instanceof AccountAuthError ? caught.message : '验证码发送失败，请重试。');
    } finally {
      sendPending.current = false;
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
    <Screen
      keyboardInsets
      contentStyle={styles.content}
      header={<TopBar title="修改密码" onBackPress={goBack} backDisabled={busy || sending} />}
    >
      {done ? (
        <View style={styles.form}>
          <Text selectable accessibilityLiveRegion="polite" style={styles.notice}>密码修改成功，当前登录状态保持不变。</Text>
          <Button label="返回账号管理" variant="secondary" onPress={goBack} />
        </View>
      ) : (
        <View style={styles.sections}>
          <View style={styles.form}>
            <View style={styles.heading}>
              <Text accessibilityRole="header" style={styles.title}>验证身份</Text>
              <Text style={styles.notice}>输入当前密码，再验证绑定邮箱。</Text>
            </View>
            <TextInput
              accessibilityLabel="当前密码"
              autoCapitalize="none"
              editable={!busy && !sending}
              onChangeText={value => {
                setCurrentPassword(value);
                setSendError('');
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
              label={cooldown.remaining > 0 ? `${cooldown.remaining}秒后重新发送` : sending ? '正在发送验证码' : challengeId ? '重新发送邮箱验证码' : '发送邮箱验证码'}
              variant="secondary"
              onPress={() => void sendCode()}
              disabled={busy || sending || cooldown.remaining > 0}
              loading={sending}
              loadingLabel="正在发送验证码"
            />
            {sendError ? <Text selectable accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>{sendError}</Text> : null}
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
          </View>
          <View style={styles.form}>
            <View style={styles.heading}>
              <Text accessibilityRole="header" style={styles.title}>设置新密码</Text>
              <Text style={styles.notice}>新密码需为 8 至 128 位，且不能与当前密码相同。</Text>
            </View>
            <TextInput
              accessibilityLabel="新密码"
              autoCapitalize="none"
              editable={!busy && !sending}
              onChangeText={setNewPassword}
              placeholder="新密码"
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
          </View>
          {error ? <Text selectable accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
          <Button label="确认修改密码" onPress={() => void submit()} disabled={busy || sending} loading={busy} loadingLabel="正在修改密码" />
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { gap: 16, paddingTop: 16, paddingBottom: 28 },
  sections: { gap: 16 },
  heading: { gap: 4 },
  title: { color: colors.textPrimary, fontSize: 16, fontWeight: '700' },
  form: { gap: 12, padding: 16, borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  input: { minHeight: 48, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background, color: colors.textPrimary, paddingHorizontal: 12, fontSize: 15 },
  notice: { color: colors.textSecondary, fontSize: 13, lineHeight: 20 },
  error: { color: colors.danger, fontSize: 13, lineHeight: 20 },
});

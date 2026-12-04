import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { PuzzleCaptcha, type PuzzleCaptchaHandle } from '../../src/components/auth/puzzle-captcha';
import { Button } from '../../src/components/common/button';
import { Screen } from '../../src/components/layout/screen';
import { useEmailCodeCooldown } from '../../src/hooks/use-email-code-cooldown';
import { AccountAuthError, requestPasswordResetEmailCode, resetPasswordByEmail } from '../../src/services/account-auth';
import { colors } from '../../src/theme/tokens';

export default function ForgotPasswordScreen() {
  const router = useRouter();
  const captcha = useRef<PuzzleCaptchaHandle>(null);
  const sendPending = useRef(false);
  const [email, setEmail] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [sendError, setSendError] = useState('');
  const cooldown = useEmailCodeCooldown(`reset:${email.trim().toLowerCase()}`);

  const sendCode = async () => {
    if (busy || sendPending.current || cooldown.remaining > 0) return;
    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setSendError('请输入有效邮箱地址。');
      return;
    }
    const proof = captcha.current?.getProof();
    if (!proof) {
      setSendError('请先完成图形验证。');
      return;
    }
    sendPending.current = true;
    setSending(true);
    setError('');
    setSendError('');
    setNotice('');
    setChallengeId('');
    setEmailCode('');
    try {
      const result = await requestPasswordResetEmailCode(normalizedEmail, proof.challengeId, proof.x);
      setChallengeId(result.challengeId);
      cooldown.start();
      setNotice('如果该邮箱已注册，验证码将发送至该邮箱，10分钟内有效。');
    } catch (caught) {
      if (caught instanceof AccountAuthError && caught.code === 'email_code_cooldown' && caught.retryAfterSeconds) {
        cooldown.start(caught.retryAfterSeconds);
      }
      setSendError(caught instanceof AccountAuthError ? caught.message : '验证码发送失败，请重试。');
    } finally {
      try {
        await captcha.current?.refresh();
      } finally {
        sendPending.current = false;
        setSending(false);
      }
    }
  };

  const submit = async () => {
    if (busy || sending) return;
    if (!challengeId || !/^\d{6}$/.test(emailCode)) {
      setError('请先完成图形验证并输入6位邮箱验证码。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await resetPasswordByEmail(email.trim().toLowerCase(), challengeId, emailCode);
      setEmailCode('');
      setChallengeId('');
      setDone(true);
      setNotice('新密码和用户名已发送至邮箱，请查收后返回登录。原有登录状态已失效。');
    } catch (caught) {
      setError(caught instanceof AccountAuthError && (caught.code === 'timeout' || caught.code === 'network_error')
        ? '暂时无法确认结果，请先查看邮箱；如未收到新密码，请重新获取验证码。'
        : caught instanceof AccountAuthError ? caught.message : '密码找回未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen contentStyle={styles.content}>
      <View style={styles.brand}>
        <Text style={styles.title}>找回密码</Text>
        <Text style={styles.subtitle}>验证注册邮箱后，我们将发送新的登录密码</Text>
      </View>
      {!done ? (
        <View style={styles.form}>
          <TextInput
            accessibilityLabel="注册邮箱"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy && !sending}
            keyboardType="email-address"
            onChangeText={value => {
              setEmail(value);
              setChallengeId('');
              setEmailCode('');
              setNotice('');
              setSendError('');
            }}
            placeholder="注册邮箱"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
            value={email}
          />
          <PuzzleCaptcha ref={captcha} purpose="reset" />
          <Button
            label={cooldown.remaining > 0 ? `${cooldown.remaining}秒后重新发送` : sending ? '正在发送验证码' : challengeId ? '重新发送邮箱验证码' : '发送邮箱验证码'}
            onPress={() => void sendCode()}
            disabled={busy || sending || cooldown.remaining > 0}
            loading={sending}
            loadingLabel="正在发送验证码"
          />
          {sendError ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.error}>{sendError}</Text> : null}
          <TextInput
            accessibilityLabel="邮箱验证码"
            editable={!busy && !sending}
            keyboardType="number-pad"
            maxLength={6}
            onChangeText={setEmailCode}
            placeholder="6位邮箱验证码"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
            value={emailCode}
          />
          {error ? <Text accessibilityLiveRegion="polite" style={styles.error}>{error}</Text> : null}
          <Button label="发送新密码" onPress={() => void submit()} disabled={busy || sending} loading={busy} loadingLabel="正在发送新密码" />
        </View>
      ) : null}
      {notice ? <Text accessibilityLiveRegion="polite" style={styles.notice}>{notice}</Text> : null}
      <Pressable accessibilityRole="button" onPress={() => router.replace('/auth/login')} style={styles.link}>
        <Text style={styles.linkText}>返回登录</Text>
      </Pressable>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'center', gap: 22, paddingTop: 28, paddingBottom: 28 },
  brand: { gap: 8, alignItems: 'center' },
  title: { color: colors.textPrimary, fontSize: 27, fontWeight: '700' },
  subtitle: { color: colors.textSecondary, fontSize: 14, textAlign: 'center' },
  form: { gap: 12 },
  input: { minHeight: 48, borderRadius: 14, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, color: colors.textPrimary, paddingHorizontal: 14, fontSize: 15 },
  notice: { color: colors.textSecondary, fontSize: 12, lineHeight: 18 },
  error: { color: colors.danger, fontSize: 13, lineHeight: 20 },
  link: { alignItems: 'center', paddingVertical: 6 },
  linkText: { color: colors.brandStrong, fontSize: 14, fontWeight: '600' },
});

import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import ForgotPasswordScreen from '../auth/forgot-password';
import { clearEmailCodeCooldowns } from '../../src/hooks/use-email-code-cooldown';
import { AccountAuthError, requestPasswordResetEmailCode, resetPasswordByEmail } from '../../src/services/account-auth';

const mockRouter = { replace: jest.fn() };

jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('../../src/components/layout/screen', () => ({
  Screen: ({ children }: { children: React.ReactNode }) => {
    const { View } = require('react-native');
    return <View>{children}</View>;
  },
}));
jest.mock('../../src/components/auth/puzzle-captcha', () => {
  const ReactModule = require('react');
  const { Text } = require('react-native');
  return {
    PuzzleCaptcha: ReactModule.forwardRef((_props: unknown, ref: React.Ref<unknown>) => {
      ReactModule.useImperativeHandle(ref, () => ({
        getProof: () => ({ challengeId: 'captcha-reset', x: 200 }),
        refresh: jest.fn(async () => undefined),
      }));
      return <Text>图形验证</Text>;
    }),
  };
});
jest.mock('../../src/services/account-auth', () => ({
  AccountAuthError: class AccountAuthError extends Error {
    constructor(message: string, readonly code = 'test_error', readonly status = 0, readonly retryAfterSeconds = 0) { super(message); }
  },
  requestPasswordResetEmailCode: jest.fn(),
  resetPasswordByEmail: jest.fn(),
}));

describe('password recovery', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearEmailCodeCooldowns();
    jest.mocked(requestPasswordResetEmailCode).mockResolvedValue({
      challengeId: 'email-reset', expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    jest.mocked(resetPasswordByEmail).mockResolvedValue(undefined);
  });

  test('sends a verified reset request and tells the user to check email', async () => {
    const screen = await render(<ForgotPasswordScreen />);
    await fireEvent.changeText(screen.getByLabelText('注册邮箱'), 'User@Example.com');
    await fireEvent.press(screen.getByRole('button', { name: '发送邮箱验证码' }));
    expect(requestPasswordResetEmailCode).toHaveBeenCalledWith('user@example.com', 'captcha-reset', 200);
    expect(screen.getByRole('button', { name: '60秒后重新发送' }).props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(screen.getByLabelText('邮箱验证码'), '123456');
    await fireEvent.press(screen.getByRole('button', { name: '发送新密码' }));
    expect(resetPasswordByEmail).toHaveBeenCalledWith('user@example.com', 'email-reset', '123456');
    await waitFor(() => expect(screen.getByText(/新密码和用户名已发送至邮箱/)).toBeTruthy());
  });

  test('clears the prior challenge when the email changes', async () => {
    const screen = await render(<ForgotPasswordScreen />);
    await fireEvent.changeText(screen.getByLabelText('注册邮箱'), 'first@example.com');
    await fireEvent.press(screen.getByRole('button', { name: '发送邮箱验证码' }));
    await fireEvent.changeText(screen.getByLabelText('注册邮箱'), 'second@example.com');
    await fireEvent.changeText(screen.getByLabelText('邮箱验证码'), '123456');
    await fireEvent.press(screen.getByRole('button', { name: '发送新密码' }));
    expect(resetPasswordByEmail).not.toHaveBeenCalled();
    expect(screen.getByText('请先完成图形验证并输入6位邮箱验证码。')).toBeTruthy();
  });

  test('restores the countdown from a server cooldown response', async () => {
    jest.mocked(requestPasswordResetEmailCode).mockRejectedValueOnce(
      new AccountAuthError('请稍后再试。', 'email_code_cooldown', 429, 23),
    );
    const screen = await render(<ForgotPasswordScreen />);
    await fireEvent.changeText(screen.getByLabelText('注册邮箱'), 'user@example.com');
    await fireEvent.press(screen.getByRole('button', { name: '发送邮箱验证码' }));
    expect(screen.getByRole('button', { name: '23秒后重新发送' }).props.accessibilityState.disabled).toBe(true);
  });
});

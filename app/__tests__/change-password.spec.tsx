import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import ChangePasswordScreen from '../profile/change-password';
import { clearEmailCodeCooldowns } from '../../src/hooks/use-email-code-cooldown';
import { changeAccountPassword, requestPasswordChangeEmailCode } from '../../src/services/account-auth';

const mockRouter = { canGoBack: jest.fn(() => true), back: jest.fn(), replace: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('../../src/components/layout/screen', () => ({
  Screen: ({ children }: { children: React.ReactNode }) => {
    const { View } = require('react-native');
    return <View>{children}</View>;
  },
}));
jest.mock('../../src/services/account-auth', () => ({
  AccountAuthError: class AccountAuthError extends Error {
    constructor(message: string, readonly code = 'test_error') { super(message); }
  },
  changeAccountPassword: jest.fn(),
  requestPasswordChangeEmailCode: jest.fn(),
}));

describe('change password', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearEmailCodeCooldowns();
    jest.mocked(requestPasswordChangeEmailCode).mockResolvedValue({
      challengeId: 'change-1', expiresAt: new Date(Date.now() + 600_000).toISOString(), maskedEmail: 'u***@example.com',
    });
    jest.mocked(changeAccountPassword).mockResolvedValue(undefined);
  });

  test('verifies current password and email before updating password twice', async () => {
    const screen = await render(<ChangePasswordScreen />);
    await fireEvent.changeText(screen.getByLabelText('当前密码'), 'old-password');
    await fireEvent.press(screen.getByRole('button', { name: '发送邮箱验证码' }));
    expect(requestPasswordChangeEmailCode).toHaveBeenCalledWith('old-password');
    expect(screen.getByRole('button', { name: '60秒后重新发送' }).props.accessibilityState.disabled).toBe(true);
    expect(screen.getByText(/u\*\*\*@example.com/)).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText('修改密码邮箱验证码'), '123456');
    await fireEvent.changeText(screen.getByLabelText('新密码'), 'new-password');
    await fireEvent.changeText(screen.getByLabelText('确认新密码'), 'new-password');
    await fireEvent.press(screen.getByRole('button', { name: '确认修改密码' }));
    expect(changeAccountPassword).toHaveBeenCalledWith('old-password', 'new-password', 'new-password', 'change-1', '123456');
    await waitFor(() => expect(screen.getByText('密码修改成功，当前登录状态保持不变。')).toBeTruthy());
  });

  test('rejects mismatched passwords and clears the challenge if current password changes', async () => {
    const screen = await render(<ChangePasswordScreen />);
    await fireEvent.changeText(screen.getByLabelText('当前密码'), 'old-password');
    await fireEvent.press(screen.getByRole('button', { name: '发送邮箱验证码' }));
    await fireEvent.changeText(screen.getByLabelText('修改密码邮箱验证码'), '123456');
    await fireEvent.changeText(screen.getByLabelText('新密码'), 'new-password');
    await fireEvent.changeText(screen.getByLabelText('确认新密码'), 'wrong-password');
    await fireEvent.press(screen.getByRole('button', { name: '确认修改密码' }));
    expect(screen.getByText('两次输入的新密码不一致。')).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText('当前密码'), 'other-password');
    await fireEvent.changeText(screen.getByLabelText('确认新密码'), 'new-password');
    await fireEvent.changeText(screen.getByLabelText('修改密码邮箱验证码'), '123456');
    await fireEvent.press(screen.getByRole('button', { name: '确认修改密码' }));
    expect(screen.getByText('请先获取并输入6位邮箱验证码。')).toBeTruthy();
    expect(changeAccountPassword).not.toHaveBeenCalled();
  });
});

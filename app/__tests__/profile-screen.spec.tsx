import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import ProfileScreen from '../(tabs)/profile';
import AccountScreen from '../profile/account';
import { createTestStore } from '../../src/test-utils/create-test-store';
import { useAppStore } from '../../src/store/use-app-store';
import type { AppStore } from '../../src/store/use-app-store';
import type { DiaryItem } from '../../src/types/diary';
import * as accountAuth from '../../src/services/account-auth';
import { clearEmailCodeCooldowns } from '../../src/hooks/use-email-code-cooldown';

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  dismissAll: jest.fn(),
  setParams: jest.fn(),
  canGoBack: jest.fn(),
  back: jest.fn(),
};

jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
}));

jest.mock('../../src/components/layout/screen', () => ({
  Screen: ({ children, header, footer }: { children: React.ReactNode; header?: React.ReactNode; footer?: React.ReactNode }) => {
    const { View } = require('react-native');
    return (
      <View>
        {header}
        {children}
        {footer}
      </View>
    );
  },
}));

jest.mock('../../src/components/navigation/bottom-tabs', () => ({
  BottomTabs: () => null,
}));

jest.mock('../../src/components/profile/growth-entry-card', () => ({
  GrowthEntryCard: () => null,
}));

jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: { children: React.ReactNode }) => {
    const React = require('react');
    return <React.Fragment>{children}</React.Fragment>;
  },
}));

jest.mock('@expo/vector-icons', () => {
  const { Text: MockText } = require('react-native');
  return {
    Ionicons: ({ name }: { name: string }) => <MockText>{name}</MockText>,
  };
});

function resetAppStore() {
  const current = useAppStore.getState() as Record<string, unknown>;
  const fresh = createTestStore().store.getState() as Record<string, unknown>;
  const next = Object.fromEntries(
    Object.keys(current).map(key => [key, typeof current[key] === 'function' ? current[key] : fresh[key]]),
  );
  useAppStore.setState(next as AppStore, true);
}

function buildDiary(overrides: Partial<DiaryItem>): DiaryItem {
  return {
    id: overrides.id ?? 'diary-test',
    type: overrides.type ?? 'travel',
    status: 'ready',
    title: overrides.title ?? '测试回忆',
    subtitle: overrides.subtitle ?? '测试副标题',
    location: overrides.location ?? '厦门',
    date: overrides.date ?? '2026.01.10',
    summary: overrides.summary ?? '测试摘要',
    helperMessage: overrides.helperMessage ?? '测试提示',
    characterId: overrides.characterId ?? 'character-blue',
    companionName: overrides.companionName ?? '自己',
    privacy: overrides.privacy ?? 'private',
    photoIds: overrides.photoIds ?? ['photo-1', 'photo-2', 'photo-3'],
    coverPhotoId: overrides.coverPhotoId ?? 'photo-1',
    blocks: overrides.blocks ?? [
      {
        id: 'block-1',
        type: 'text',
        title: '测试段落',
        content: '测试内容',
        photoIds: ['photo-1'],
      },
    ],
    exportedImage: overrides.exportedImage ?? false,
    exportedPdf: overrides.exportedPdf ?? false,
    shareModes: overrides.shareModes ?? [],
    exportModes: overrides.exportModes ?? [],
    version: overrides.version ?? 1,
    createdInSession: overrides.createdInSession,
    people: overrides.people,
    posterPhotoIds: overrides.posterPhotoIds,
    publicBlockIds: overrides.publicBlockIds,
    anonymous: overrides.anonymous,
  };
}

describe('Profile screen monthly entry', () => {
  beforeEach(() => {
    resetAppStore();
    jest.clearAllMocks();
    clearEmailCodeCooldowns();
  });

  test('uses real monthly groups instead of fixed demo month params', async () => {
    useAppStore.setState({
      diaries: [
        buildDiary({ id: 'diary-oct-1', title: '十月回忆', date: '2026.10.14' }),
        buildDiary({ id: 'diary-aug-1', title: '八月回忆', date: '2026.08.27' }),
      ],
    });

    const { getByLabelText, getByText } = await render(<ProfileScreen />);

    await waitFor(() => {
      expect(getByLabelText('打开2026年10月月度装订')).toBeTruthy();
      expect(getByLabelText('打开2026年8月月度装订')).toBeTruthy();
      expect(getByText('2026年10月')).toBeTruthy();
      expect(getByText('2026年8月')).toBeTruthy();
    });

    fireEvent.press(getByLabelText('打开2026年10月月度装订'));

    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/profile/monthly',
      params: { month: '2026-10' },
    });
  });

  test('does not fabricate monthly shortcuts when there are no saved diaries', async () => {
    useAppStore.setState({ diaries: [] });

    const { queryByLabelText } = await render(<ProfileScreen />);

    expect(queryByLabelText('打开2026年1月月度装订')).toBeNull();
  });

  test('does not display a seeded account name or membership badge', async () => {
    const { getByText, queryByText } = await render(<ProfileScreen />);

    expect(getByText('个人主页')).toBeTruthy();
    expect(queryByText('橘子的日记本')).toBeNull();
    expect(queryByText('VIP')).toBeNull();
  });

  test('does not render unused notifications and settings icons', async () => {
    const { queryByText } = await render(<ProfileScreen />);

    expect(queryByText('notifications-outline')).toBeNull();
    expect(queryByText('settings-outline')).toBeNull();
  });

  test('opens the hosted privacy policy from the personal profile', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    const { getByLabelText } = await render(<ProfileScreen />);

    fireEvent.press(getByLabelText('隐私政策'));

    await waitFor(() => {
      expect(openURL).toHaveBeenCalledWith('https://www.comiaite.com/privacy-policy');
    });
    openURL.mockRestore();
  });

  test('opens account settings without exposing separate account actions on the profile', async () => {
    const screen = await render(<ProfileScreen />);
    for (const name of ['修改密码', '退出登录', '注销账号']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    await fireEvent.press(screen.getByRole('button', { name: '账号管理' }));
    expect(mockRouter.push).toHaveBeenCalledWith('/profile/account');
  });

  test('opens password change from account settings', async () => {
    const screen = await render(<AccountScreen />);
    await fireEvent.press(screen.getByRole('button', { name: '修改密码' }));
    expect(mockRouter.push).toHaveBeenCalledWith('/profile/change-password');
  });

  test('returns to account settings and clears the password after cancelling deletion', async () => {
    const screen = await render(<AccountScreen />);
    await fireEvent.press(screen.getByRole('button', { name: '注销账号' }));
    await fireEvent.changeText(screen.getByLabelText('注销确认密码'), 'secret-pass-123');
    await fireEvent.press(screen.getByRole('button', { name: '暂不注销' }));
    expect(screen.queryByLabelText('注销确认密码')).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: '注销账号' }));
    expect(screen.getByLabelText('注销确认密码').props.value).toBe('');
  });

  test('requires a password and email code before requesting account deletion', async () => {
    const requestCode = jest.spyOn(accountAuth, 'requestAccountDeletionEmailCode').mockResolvedValue({
      challengeId: 'delete-challenge',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      maskedEmail: 'd***@perspectivar.com',
    });
    const deleteAccount = jest.spyOn(accountAuth, 'deleteAccount').mockResolvedValue({ cleanupPending: false });
    const screen = await render(<AccountScreen />);

    await fireEvent.press(screen.getByRole('button', { name: '注销账号' }));
    expect(screen.getByText('永久注销账号')).toBeTruthy();
    expect(requestCode).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: '确认永久注销' }));
    expect(deleteAccount).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByLabelText('注销确认密码'), 'secret-pass-123');
    await fireEvent.press(screen.getByRole('button', { name: '发送邮箱验证码' }));

    await waitFor(() => {
      expect(requestCode).toHaveBeenCalledWith('secret-pass-123');
      expect(screen.getByText(/d\*\*\*@perspectivar\.com/)).toBeTruthy();
      expect(screen.getByRole('button', { name: '60秒后重新发送' }).props.accessibilityState.disabled).toBe(true);
    });
    await fireEvent.changeText(screen.getByLabelText('注销邮箱验证码'), '001234');
    await fireEvent.press(screen.getByRole('button', { name: '确认永久注销' }));

    await waitFor(() => {
      expect(deleteAccount).toHaveBeenCalledWith('secret-pass-123', 'delete-challenge', '001234');
      expect(mockRouter.replace).toHaveBeenCalledWith('/auth/login');
    });
    requestCode.mockRestore();
    deleteAccount.mockRestore();
  });
});

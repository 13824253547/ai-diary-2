import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import BlockedAuthors from '../profile/blocked-authors';

const mockList = jest.fn();
const mockUnblock = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ back: jest.fn() }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}));
jest.mock('../../src/store/adapters/backend-discovery-adapter', () => ({
  createBackendDiscoveryRepository: () => ({ listBlocks: mockList, unblock: mockUnblock }),
}));

test('retains the author after an error and refreshes after a successful unblock', async () => {
  mockList.mockResolvedValueOnce({
    items: [{ id: 'block-1', displayName: '测试作者', createdAt: '2026-11-30T00:00:00Z' }],
    hasMore: false,
  }).mockResolvedValueOnce({ items: [], hasMore: false });
  mockUnblock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ blocked: false });
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  try {
    const view = await render(<BlockedAuthors />);
    await fireEvent.press(await view.findByText('解除屏蔽'));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('解除屏蔽失败', expect.any(String)));
    expect(view.getByText('测试作者')).toBeTruthy();
    await fireEvent.press(view.getByText('解除屏蔽'));
    expect(await view.findByText('还没有屏蔽任何作者')).toBeTruthy();
    expect(mockUnblock).toHaveBeenLastCalledWith('block-1', { signal: expect.any(AbortSignal) });
  } finally {
    alert.mockRestore();
  }
});

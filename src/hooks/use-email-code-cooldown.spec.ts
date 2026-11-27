import { act, renderHook } from '@testing-library/react-native';
import { clearEmailCodeCooldowns, useEmailCodeCooldown } from './use-email-code-cooldown';

describe('email code cooldown', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    clearEmailCodeCooldowns();
  });

  afterEach(() => {
    clearEmailCodeCooldowns();
    jest.useRealTimers();
  });

  test('counts down by elapsed time and survives remounting', async () => {
    const first = await renderHook(() => useEmailCodeCooldown('register:user@example.com'));
    await act(() => first.result.current.start());
    expect(first.result.current.remaining).toBe(60);
    await act(() => { jest.advanceTimersByTime(59_000); });
    expect(first.result.current.remaining).toBe(1);
    await first.unmount();
    const second = await renderHook(() => useEmailCodeCooldown('register:user@example.com'));
    expect(second.result.current.remaining).toBe(1);
    await act(() => { jest.advanceTimersByTime(1_000); });
    expect(second.result.current.remaining).toBe(0);
  });

  test('uses server-provided remaining seconds independently for each purpose', async () => {
    const first = await renderHook(() => useEmailCodeCooldown('reset:user@example.com'));
    const second = await renderHook(() => useEmailCodeCooldown('register:user@example.com'));
    await act(() => first.result.current.start(23));
    expect(first.result.current.remaining).toBe(23);
    expect(second.result.current.remaining).toBe(0);
  });
});

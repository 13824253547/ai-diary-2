import { useCallback, useEffect, useState } from 'react';
import { AppState } from 'react-native';

const deadlines = new Map<string, number>();

export function clearEmailCodeCooldowns() {
  deadlines.clear();
}

export function useEmailCodeCooldown(key: string) {
  const [, setTick] = useState(0);
  const remaining = Math.max(0, Math.ceil(((deadlines.get(key) ?? 0) - Date.now()) / 1000));

  const start = useCallback((seconds = 60) => {
    for (const [entry, deadline] of deadlines) {
      if (deadline <= Date.now()) deadlines.delete(entry);
    }
    const deadline = Date.now() + Math.max(0, seconds) * 1000;
    deadlines.set(key, Math.max(deadlines.get(key) ?? 0, deadline));
    setTick(value => value + 1);
  }, [key]);

  useEffect(() => {
    if (remaining <= 0) return;
    const timer = setInterval(() => setTick(value => value + 1), 1000);
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') setTick(value => value + 1);
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [key, remaining > 0]);

  return { remaining, start };
}

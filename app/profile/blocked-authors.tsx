import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { Button } from '../../src/components/common/button';
import { Screen } from '../../src/components/layout/screen';
import { TopBar } from '../../src/components/layout/top-bar';
import type { DiscoveryBlocksPage } from '../../src/contracts/discovery-contract';
import { createBackendDiscoveryRepository } from '../../src/store/adapters/backend-discovery-adapter';
import { colors } from '../../src/theme/tokens';

export default function BlockedAuthors() {
  const router = useRouter();
  const [data, setData] = useState<DiscoveryBlocksPage>();
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState(false);
  const [busyId, setBusyId] = useState<string>();
  const focus = useRef<AbortController | null>(null);
  const unblockPending = useRef(false);
  useFocusEffect(useCallback(() => {
    const controller = new AbortController();
    focus.current = controller;
    setData(undefined);
    setError(false);
    setBusyId(undefined);
    unblockPending.current = false;
    void createBackendDiscoveryRepository().listBlocks(page, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!result.items.length && page > 1) setPage(page - 1);
      else setData(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [page, refresh]));

  const unblock = async (id: string) => {
    const signal = focus.current?.signal;
    if (unblockPending.current || !signal || signal.aborted) return;
    unblockPending.current = true;
    setBusyId(id);
    try {
      await createBackendDiscoveryRepository().unblock(id, { signal });
      if (!signal.aborted) setRefresh(value => value + 1);
    } catch {
      if (!signal.aborted) Alert.alert('解除屏蔽失败', '请稍后重试。');
    } finally {
      if (!signal.aborted) {
        unblockPending.current = false;
        setBusyId(undefined);
      }
    }
  };

  return (
    <Screen header={<TopBar title="已屏蔽的作者" onBackPress={() => router.back()} />}>
      <Text style={{ color: colors.textSecondary }}>你不会在发现页看到这些作者的日记。</Text>
      {error ? <Button label="加载失败，重试" onPress={() => setRefresh(value => value + 1)} />
        : !data ? <ActivityIndicator accessibilityLabel="正在加载已屏蔽的作者" color={colors.brand} />
          : !data.items.length ? <Text style={{ color: colors.textPrimary }}>还没有屏蔽任何作者</Text>
            : data.items.map(row => (
              <View key={row.id} style={{ gap: 8, padding: 12, borderRadius: 16, backgroundColor: colors.surface }}>
                <Text style={{ color: colors.textPrimary }}>{row.displayName || '日记作者'}</Text>
                <Button label="解除屏蔽" disabled={!!busyId} loading={busyId === row.id} onPress={() => { void unblock(row.id); }} />
              </View>
            ))}
      {data && page > 1 ? <Button label="上一页" disabled={!!busyId} onPress={() => setPage(page - 1)} /> : null}
      {data?.hasMore ? <Button label="下一页" disabled={!!busyId} onPress={() => setPage(page + 1)} /> : null}
    </Screen>
  );
}

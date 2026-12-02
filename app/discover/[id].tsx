import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useCallback, useRef, useState } from 'react';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Screen } from '../../src/components/layout/screen';
import { TopBar } from '../../src/components/layout/top-bar';
import { EmptyResult } from '../../src/components/common/support-ui';
import { Button } from '../../src/components/common/button';
import { createBackendDiscoveryRepository } from '../../src/store/adapters/backend-discovery-adapter';
import { DISCOVERY_REPORT_REASONS, type DiscoveryReportReason, type DiscoveryStoryContract } from '../../src/contracts/discovery-contract';
import { DiscoveryRepositoryError } from '../../src/repositories/discovery-repository';
import { DiscoveryStoryPaper } from '../../src/components/diary/discovery-story-paper';
import { colors } from '../../src/theme/tokens';

export default function DiscoverDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [item, setItem] = useState<DiscoveryStoryContract>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [liking, setLiking] = useState(false);
  const [panel, setPanel] = useState<'closed' | 'menu' | 'report'>('closed');
  const [reason, setReason] = useState<DiscoveryReportReason>();
  const [busy, setBusy] = useState(false);
  const focus = useRef<AbortController | null>(null);
  const moderationPending = useRef(false);
  useFocusEffect(useCallback(() => {
    const controller = new AbortController();
    focus.current = controller;
    setItem(undefined);
    setError(false);
    setLiking(false);
    setPanel('closed');
    setReason(undefined);
    setBusy(false);
    moderationPending.current = false;
    if (!id) {
      setLoading(false);
      return () => controller.abort();
    }
    setLoading(true);
    void createBackendDiscoveryRepository().getStory(id, { signal: controller.signal }).then(story => {
      if (!controller.signal.aborted) setItem(story);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [id]));
  const toggleLike = async () => {
    const signal = focus.current?.signal;
    if (!item?.likesEnabled || liking || !signal || signal.aborted) return;
    setLiking(true);
    try {
      const result = await createBackendDiscoveryRepository().setLike(item.id, !item.liked, { signal });
      if (!signal.aborted) setItem(current => current ? { ...current, liked: result.liked, likeCount: result.likeCount } : current);
    } catch {
      if (!signal.aborted) setError(true);
    } finally {
      if (!signal.aborted) setLiking(false);
    }
  };
  const moderate = async (action: 'report' | 'block') => {
    const signal = focus.current?.signal;
    if (!item || item.isOwnStory !== false || moderationPending.current || !signal || signal.aborted || (action === 'report' && !reason)) return;
    moderationPending.current = true;
    setBusy(true);
    try {
      const repo = createBackendDiscoveryRepository();
      if (action === 'report' && reason) {
        await repo.report(item.id, reason, { signal });
        if (signal.aborted) return;
        setPanel('closed');
        setReason(undefined);
        Alert.alert('已收到举报', '谢谢你的反馈。');
      } else {
        await repo.blockAuthor(item.id, { signal });
        if (signal.aborted) return;
        setItem(undefined);
        router.dismissTo('/(tabs)/discover');
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof DiscoveryRepositoryError && cause.code === 'not_found') {
        setItem(undefined);
        setPanel('closed');
      }
      Alert.alert('操作未完成', cause instanceof DiscoveryRepositoryError ? cause.message : '请稍后重试。');
    } finally {
      if (!signal.aborted) {
        moderationPending.current = false;
        setBusy(false);
      }
    }
  };
  const confirmBlock = () => {
    const current = focus.current;
    Alert.alert('屏蔽此作者？', '你将不再看到该作者的公开日记，可以在「我的」解除屏蔽。', [
      { text: '取消', style: 'cancel' },
      { text: '屏蔽', style: 'destructive', onPress: () => {
        if (current === focus.current) void moderate('block');
      } },
    ]);
  };
  return (
    <Screen header={<TopBar onBackPress={() => router.back()} trailing={item?.isOwnStory === false && !error
      ? <Pressable accessibilityRole="button" accessibilityLabel="更多操作" hitSlop={10} disabled={busy}
          onPress={() => setPanel(current => current === 'closed' ? 'menu' : 'closed')}>
          <Ionicons name="ellipsis-horizontal" size={24} color={colors.textPrimary} />
        </Pressable>
      : null} />}>
      {loading ? (
        <ActivityIndicator accessibilityLabel="正在加载故事" color={colors.brand} />
      ) : error || !item ? (
        <EmptyResult title={error ? '故事暂时无法加载' : '这篇故事暂时不在这里'}>
          <Button label="返回发现" onPress={() => router.replace('/(tabs)/discover')} />
        </EmptyResult>
      ) : (
        <>
          {panel !== 'closed' ? <View style={s.actions}>
            {panel === 'menu' ? <>
              <Button label="举报这篇日记" disabled={busy} onPress={() => setPanel('report')} />
              <Button label="屏蔽此作者" disabled={busy} onPress={confirmBlock} />
            </> : <>
              <Text accessibilityRole="header" style={s.likeText}>选择举报原因</Text>
              {(Object.keys(DISCOVERY_REPORT_REASONS) as DiscoveryReportReason[]).map(key => (
                <Pressable key={key} accessibilityRole="radio" accessibilityState={{ checked: reason === key }}
                  style={s.like} disabled={busy} onPress={() => setReason(key)}>
                  <Ionicons name={reason === key ? 'radio-button-on' : 'radio-button-off'} size={20} color={colors.brand} />
                  <Text style={s.likeText}>{DISCOVERY_REPORT_REASONS[key]}</Text>
                </Pressable>
              ))}
              <Button label="提交举报" disabled={!reason || busy} loading={busy} onPress={() => { void moderate('report'); }} />
            </>}
            <Button label="取消" disabled={busy} onPress={() => { setPanel('closed'); setReason(undefined); }} />
          </View> : null}
          <DiscoveryStoryPaper story={item} />
          <Text style={s.author}>{item.author}</Text>
          {item.likesEnabled ? (
            <Pressable
              accessibilityLabel={item.liked ? '取消点赞' : '点赞'}
              accessibilityState={{ selected: item.liked, disabled: liking }}
              disabled={liking}
              onPress={() => { void toggleLike(); }}
              style={s.like}
            >
              <Ionicons name={item.liked ? 'heart' : 'heart-outline'} size={23} color={colors.brand} />
              <Text style={s.likeText}>{item.likeCount} 人喜欢这个瞬间</Text>
            </Pressable>
          ) : null}
        </>
      )}
    </Screen>
  );
}
const s = StyleSheet.create({
  author: { fontSize: 12, color: '#A79685' },
  actions: { gap: 8, padding: 12, borderRadius: 16, backgroundColor: colors.surface },
  like: { flexDirection: 'row', alignItems: 'center', gap: 9, padding: 17, borderRadius: 16, borderColor: colors.border, borderWidth: 1, backgroundColor: colors.surface },
  likeText: { fontSize: 16, lineHeight: 24, color: colors.textSecondary },
});

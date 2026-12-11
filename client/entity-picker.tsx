import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsRow,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { searchEntitiesRpc, type EntitySearchItem } from "../shared/contracts";

function parseSelectedList(csv: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of csv.split(/[\n,，]+/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

interface EntityMultiPickerRowProps {
  theme: PluginSurfaceProps["theme"];
  kind: "chat" | "sender";
  chatTypeFilter?: "all" | "p2p" | "group";
  label: string;
  hint?: string;
  value: string;
  disabled?: boolean;
  onChange(nextCsv: string): void;
}

export function EntityMultiPickerRow({
  theme,
  kind,
  chatTypeFilter = "all",
  label,
  hint,
  value,
  disabled,
  onChange,
}: EntityMultiPickerRowProps) {
  const toast = useToast();
  const searchEntities = useRpc(searchEntitiesRpc);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<EntitySearchItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [labelMap, setLabelMap] = useState<Record<string, string>>({});
  const reqSeqRef = useRef(0);

  const selectedIds = useMemo(() => parseSelectedList(value), [value]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;

  const missingLabelIds = useMemo(
    () => selectedIds.filter((id) => /^\d+$/.test(id) && !labelMap[id]),
    [selectedIds, labelMap],
  );

  // Resolve display names for any numeric IDs already saved in settings
  useEffect(() => {
    if (missingLabelIds.length === 0) return;
    let cancelled = false;
    void searchEntities({
      kind,
      chatTypeFilter,
      query: "",
      online: false,
      limit: 1,
      resolveIds: missingLabelIds,
    })
      .then((res) => {
        if (cancelled) return;
        if (Object.keys(res.resolvedLabels).length > 0) {
          setLabelMap((prev) => ({ ...prev, ...res.resolvedLabels }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [kind, missingLabelIds, searchEntities]);

  const runSearch = useCallback(
    async (q: string, online: boolean, manual = false) => {
      const seq = ++reqSeqRef.current;
      if (online) setOnlineLoading(true);
      else setLoading(true);
      try {
        const res = await searchEntities({
          kind,
          chatTypeFilter,
          query: q,
          online,
          limit: 40,
          resolveIds: selectedIdsRef.current,
        });
        if (seq !== reqSeqRef.current) return;
        setItems(res.items);
        if (Object.keys(res.resolvedLabels).length > 0) {
          setLabelMap((prev) => ({ ...prev, ...res.resolvedLabels }));
        }
        if (online && res.onlineError && manual) {
          toast.error(res.onlineError);
        }
      } catch (err) {
        if (seq === reqSeqRef.current && online && manual) {
          toast.error(err instanceof Error ? err.message : "搜索失败");
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
          setOnlineLoading(false);
        }
      }
    },
    [chatTypeFilter, kind, searchEntities, toast],
  );

  // When query is empty, load recent local items immediately.
  // When user types a query, return local hits fast and automatically run online Feishu search.
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setOnlineLoading(false);
      void runSearch("", false, false);
      return;
    }

    const localTimer = setTimeout(() => {
      void runSearch(trimmed, false, false);
    }, 150);

    const onlineTimer = setTimeout(() => {
      void runSearch(trimmed, true, false);
    }, 380);

    return () => {
      clearTimeout(localTimer);
      clearTimeout(onlineTimer);
    };
  }, [open, query, runSearch]);

  const toggleId = useCallback(
    (id: string, displayLabel?: string) => {
      const trimmed = id.trim();
      if (!trimmed) return;
      if (displayLabel && displayLabel !== trimmed) {
        setLabelMap((prev) => ({ ...prev, [trimmed]: displayLabel }));
      }
      const next = selectedSet.has(trimmed)
        ? selectedIds.filter((x) => x !== trimmed)
        : [...selectedIds, trimmed];
      onChange(next.join(", "));
    },
    [onChange, selectedIds, selectedSet],
  );

  const removeId = useCallback(
    (id: string) => {
      const next = selectedIds.filter((x) => x !== id);
      onChange(next.join(", "));
    },
    [onChange, selectedIds],
  );

  const styles = useMemo(
    () =>
      StyleSheet.create({
        rowControl: {
          alignItems: "flex-end",
          gap: 8,
          maxWidth: 360,
          flexShrink: 1,
        },
        trigger: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 11,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        triggerText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "500",
        },
        chipWrap: {
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          gap: 5,
        },
        chipWrapLeft: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        chip: {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          maxWidth: 180,
        },
        chipText: {
          color: theme.colors.foreground,
          fontSize: 11.5,
          fontWeight: "500",
          flexShrink: 1,
        },
        modalBody: {
          gap: 12,
        },
        searchRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        searchInput: {
          flex: 1,
          height: 38,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          fontSize: 13,
        },
        onlineBtn: {
          height: 38,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 11,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
        },
        onlineBtnText: {
          color: theme.colors.foreground,
          fontSize: 12.5,
          fontWeight: "600",
        },
        selectedBox: {
          gap: 6,
          padding: 10,
          borderRadius: 10,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        selectedHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        },
        selectedTitle: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
        },
        clearText: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.statusDanger,
        },
        list: {
          gap: 6,
        },
        item: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        itemActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        itemMain: {
          flex: 1,
          minWidth: 0,
          gap: 3,
        },
        itemTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        itemTitle: {
          color: theme.colors.foreground,
          fontSize: 13.5,
          fontWeight: "600",
          flexShrink: 1,
        },
        badge: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 999,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        badgeText: {
          fontSize: 10.5,
          color: theme.colors.foregroundMuted,
          fontWeight: "500",
        },
        itemSub: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
        },
        checkBox: {
          width: 20,
          height: 20,
          borderRadius: 6,
          borderWidth: 1.5,
          borderColor: theme.colors.border,
          alignItems: "center",
          justifyContent: "center",
        },
        checkBoxActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.accent,
        },
        emptyText: {
          color: theme.colors.foregroundMuted,
          fontSize: 12.5,
          textAlign: "center",
          paddingVertical: 20,
        },
        manualAddBtn: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          paddingVertical: 10,
          paddingHorizontal: 12,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        manualAddText: {
          fontSize: 12.5,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
      }),
    [theme],
  );

  const trimmedQuery = query.trim();
  const canManualAdd =
    trimmedQuery.length > 0 &&
    !selectedSet.has(trimmedQuery) &&
    !items.some((i) => i.id === trimmedQuery);

  const displayChipText = (id: string): string => {
    const resolved = labelMap[id];
    if (!resolved || resolved === id) return id;
    return resolved;
  };

  return (
    <>
      <SettingsRow label={label} hint={hint}>
        <View style={styles.rowControl}>
          <Pressable
            onPress={() => {
              if (disabled) return;
              setQuery("");
              setOpen(true);
            }}
            disabled={disabled}
            style={[styles.trigger, disabled && { opacity: 0.5 }]}
          >
            <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
            <Text style={styles.triggerText}>
              {selectedIds.length > 0 ? `已选 ${selectedIds.length} 项 · 搜索管理` : "搜索并选择"}
            </Text>
            <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
          {selectedIds.length > 0 ? (
            <View style={styles.chipWrap}>
              {selectedIds.map((id) => (
                <View key={id} style={styles.chip}>
                  <Text style={styles.chipText} numberOfLines={1}>
                    {displayChipText(id)}
                  </Text>
                  <Pressable
                    onPress={() => !disabled && removeId(id)}
                    hitSlop={6}
                    disabled={disabled}
                  >
                    <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      </SettingsRow>

      <Modal
        title={label}
        icon={
          <Icon
            name={kind === "chat" ? "MessageSquare" : "User"}
            size={18}
            color={theme.colors.foreground}
          />
        }
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setQuery("");
        }}
      >
        <Modal.Content>
          <View style={styles.modalBody}>
            <View style={styles.searchRow}>
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder={
                  kind === "chat"
                    ? chatTypeFilter === "group"
                      ? "搜索群聊名称或 chat_id..."
                      : chatTypeFilter === "p2p"
                        ? "搜索私聊联系人名称或 chat_id..."
                        : "搜索群聊/联系人名称或 chat_id..."
                    : "搜索发送者姓名或 user_id..."
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                style={styles.searchInput}
                autoFocus
              />
              <Pressable
                onPress={() => void runSearch(trimmedQuery, true, true)}
                disabled={!trimmedQuery || onlineLoading}
                style={[styles.onlineBtn, (!trimmedQuery || onlineLoading) && { opacity: 0.45 }]}
              >
                <Icon name="Globe" size={13} color={theme.colors.foreground} />
                <Text style={styles.onlineBtnText}>
                  {onlineLoading ? "联网中..." : "重搜"}
                </Text>
              </Pressable>
            </View>

            {selectedIds.length > 0 ? (
              <View style={styles.selectedBox}>
                <View style={styles.selectedHeader}>
                  <Text style={styles.selectedTitle}>已选择（{selectedIds.length}）</Text>
                  <Pressable onPress={() => onChange("")}>
                    <Text style={styles.clearText}>清空</Text>
                  </Pressable>
                </View>
                <View style={styles.chipWrapLeft}>
                  {selectedIds.map((id) => (
                    <Pressable
                      key={id}
                      onPress={() => removeId(id)}
                      style={styles.chip}
                    >
                      <Text style={styles.chipText} numberOfLines={1}>
                        {displayChipText(id)}
                      </Text>
                      <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}

            <View style={styles.list}>
              {(loading || onlineLoading) && items.length === 0 ? (
                <Text style={styles.emptyText}>
                  {onlineLoading ? "正在联网搜索飞书通讯录..." : "正在读取本地飞书记录..."}
                </Text>
              ) : items.length === 0 ? (
                <Text style={styles.emptyText}>
                  {trimmedQuery
                    ? "本地和飞书均未找到匹配项，可直接点击下方手动添加"
                    : "本地暂无记录，输入关键词即可自动联网搜索飞书"}
                </Text>
              ) : (
                items.map((item) => {
                  const isSelected = selectedSet.has(item.id);
                  return (
                    <Pressable
                      key={`${item.source}-${item.id}`}
                      onPress={() => toggleId(item.id, item.label)}
                      style={[styles.item, isSelected && styles.itemActive]}
                    >
                      <View style={styles.itemMain}>
                        <View style={styles.itemTitleRow}>
                          <Text style={styles.itemTitle} numberOfLines={1}>
                            {item.label}
                          </Text>
                          <View style={styles.badge}>
                            <Text style={styles.badgeText}>{item.badge}</Text>
                          </View>
                        </View>
                        <Text style={styles.itemSub} numberOfLines={1}>
                          {item.subtitle}
                        </Text>
                      </View>
                      <View style={[styles.checkBox, isSelected && styles.checkBoxActive]}>
                        {isSelected ? (
                          <Icon name="Check" size={13} color={theme.colors.accentForeground} />
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })
              )}

              {canManualAdd ? (
                <Pressable
                  onPress={() => {
                    toggleId(trimmedQuery);
                    setQuery("");
                  }}
                  style={styles.manualAddBtn}
                >
                  <Icon name="Plus" size={14} color={theme.colors.foreground} />
                  <Text style={styles.manualAddText}>手动添加「{trimmedQuery}」</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}

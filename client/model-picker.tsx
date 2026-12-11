import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  SettingsRow,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

export interface ProviderModelEntry {
  id: string;
  label: string;
  isDefault: boolean;
}

export interface ProviderCatalogItem {
  id: string;
  label: string;
  models: ProviderModelEntry[];
}

interface ModelPickerRowProps {
  theme: PluginSurfaceProps["theme"];
  providers: ProviderCatalogItem[];
  value: string;
  disabled?: boolean;
  switching?: boolean;
  onSelect(providerModel: string): void;
}

export function ModelPickerRow({
  theme,
  providers,
  value,
  disabled,
  switching,
  onSelect,
}: ModelPickerRowProps) {
  const [open, setOpen] = useState(false);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const current = useMemo(() => {
    const raw = (value || "").trim();
    const slash = raw.indexOf("/");
    const providerId = slash > 0 ? raw.slice(0, slash) : raw;
    const modelId = slash > 0 ? raw.slice(slash + 1) : "";
    const providerEntry = providers.find((p) => p.id === providerId) ?? null;
    const modelEntry = providerEntry?.models.find((m) => m.id === modelId) ?? null;
    return {
      providerId,
      modelId,
      providerLabel: providerEntry?.label || providerId || "未选择",
      modelLabel: modelEntry?.label || modelId || "默认模型",
    };
  }, [providers, value]);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === selectedProviderId) ?? null,
    [providers, selectedProviderId],
  );

  const filteredModels = useMemo(() => {
    if (!activeProvider) return [];
    const q = query.trim().toLowerCase();
    if (!q) return activeProvider.models;
    return activeProvider.models.filter(
      (m) => m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
    );
  }, [activeProvider, query]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        trigger: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          maxWidth: 320,
        },
        triggerText: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "500",
          flexShrink: 1,
        },
        list: {
          gap: 8,
        },
        item: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 11,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        itemActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        itemLeft: {
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          flex: 1,
        },
        itemTextCol: {
          flex: 1,
          gap: 2,
        },
        itemTitle: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600",
        },
        itemSub: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
        },
        itemRight: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        countBadge: {
          paddingHorizontal: 8,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        countText: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600",
        },
        backRow: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingBottom: 4,
        },
        backBtn: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 4,
          paddingHorizontal: 8,
          borderRadius: 6,
          backgroundColor: theme.colors.surface2,
        },
        backBtnText: {
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "500",
        },
        searchInput: {
          height: 38,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          fontSize: 13,
        },
        emptyText: {
          color: theme.colors.foregroundMuted,
          fontSize: 13,
          textAlign: "center",
          paddingVertical: 24,
        },
      }),
    [theme],
  );

  const handleOpen = () => {
    if (disabled) return;
    setSelectedProviderId(null);
    setQuery("");
    setOpen(true);
  };

  const handleClose = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setSelectedProviderId(null);
      setQuery("");
    }
  };

  const totalModels = useMemo(
    () => providers.reduce((sum, p) => sum + p.models.length, 0),
    [providers],
  );

  return (
    <>
      <SettingsRow
        label="飞书助手模型"
        hint={
          switching
            ? "正在切换模型并更新飞书消息助手..."
            : providers.length > 0
              ? `已发现 ${providers.length} 个可用 Provider（共 ${totalModels} 个模型），选完自动生效`
              : "正在加载远程开发机可用模型列表..."
        }
      >
        <Pressable
          onPress={handleOpen}
          disabled={disabled}
          style={[styles.trigger, disabled && { opacity: 0.5 }]}
        >
          <Icon name="Cpu" size={14} color={theme.colors.foregroundMuted} />
          <Text style={styles.triggerText} numberOfLines={1}>
            {switching ? "切换中..." : `${current.providerLabel} · ${current.modelLabel}`}
          </Text>
          <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </SettingsRow>

      <Modal
        title={activeProvider ? `${activeProvider.label} · 选择模型` : "选择模型 Provider"}
        icon={<Icon name="Cpu" size={18} color={theme.colors.foreground} />}
        open={open}
        onOpenChange={handleClose}
      >
        <Modal.Content>
          {!activeProvider ? (
            <View style={styles.list}>
              {providers.length === 0 ? (
                <Text style={styles.emptyText}>暂未读取到可用 Provider，请稍后重试</Text>
              ) : (
                providers.map((p) => {
                  const isCurrent = p.id === current.providerId;
                  return (
                    <Pressable
                      key={p.id}
                      onPress={() => {
                        setSelectedProviderId(p.id);
                        setQuery("");
                      }}
                      style={[styles.item, isCurrent && styles.itemActive]}
                    >
                      <View style={styles.itemLeft}>
                        <Icon name="Cpu" size={18} color={theme.colors.foregroundMuted} />
                        <View style={styles.itemTextCol}>
                          <Text style={styles.itemTitle}>{p.label}</Text>
                          <Text style={styles.itemSub}>{p.id}</Text>
                        </View>
                      </View>
                      <View style={styles.itemRight}>
                        <View style={styles.countBadge}>
                          <Text style={styles.countText}>{p.models.length} 个模型</Text>
                        </View>
                        {isCurrent ? (
                          <Icon name="Check" size={15} color={theme.colors.accent} />
                        ) : null}
                        <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
                      </View>
                    </Pressable>
                  );
                })
              )}
            </View>
          ) : (
            <View style={styles.list}>
              <View style={styles.backRow}>
                <Pressable
                  onPress={() => {
                    setSelectedProviderId(null);
                    setQuery("");
                  }}
                  style={styles.backBtn}
                >
                  <Icon name="ChevronLeft" size={14} color={theme.colors.foreground} />
                  <Text style={styles.backBtnText}>返回 Provider 列表</Text>
                </Pressable>
                <Text style={styles.itemSub}>共 {activeProvider.models.length} 个可用模型</Text>
              </View>

              {activeProvider.models.length > 6 ? (
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder="搜索模型名称或 ID..."
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={styles.searchInput}
                />
              ) : null}

              {filteredModels.length === 0 ? (
                <Text style={styles.emptyText}>没有匹配的模型</Text>
              ) : (
                filteredModels.map((m) => {
                  const isSelected =
                    activeProvider.id === current.providerId && m.id === current.modelId;
                  return (
                    <Pressable
                      key={m.id}
                      onPress={() => {
                        onSelect(`${activeProvider.id}/${m.id}`);
                        handleClose(false);
                      }}
                      style={[styles.item, isSelected && styles.itemActive]}
                    >
                      <View style={styles.itemTextCol}>
                        <Text style={styles.itemTitle}>
                          {m.label}
                          {m.isDefault ? "（默认）" : ""}
                        </Text>
                        <Text style={styles.itemSub}>{m.id}</Text>
                      </View>
                      {isSelected ? (
                        <Icon name="Check" size={16} color={theme.colors.accent} />
                      ) : null}
                    </Pressable>
                  );
                })
              )}
            </View>
          )}
        </Modal.Content>
      </Modal>
    </>
  );
}

import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  listProjectsRpc,
  searchEntitiesRpc,
  type ChatWorkspaceBinding,
  type PaseoProjectOption,
} from "../shared/contracts";

function normalizeCwdForCompare(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function projectKindLabel(kind: string): string {
  if (kind === "git") return "Git 仓库";
  if (kind === "non_git") return "项目目录";
  return "目录";
}

export function hasChatBinding(binding?: ChatWorkspaceBinding | null): boolean {
  return Boolean(binding?.projectId || binding?.workspaceId || binding?.agentId || binding?.cwd);
}

export function formatBindingLabel(binding?: ChatWorkspaceBinding | null): string {
  if (!binding) return "";
  if (binding.label) return binding.label;
  if (binding.cwd) return binding.cwd.split("/").filter(Boolean).pop() || binding.cwd;
  if (binding.projectId) return `项目 ${binding.projectId.slice(0, 8)}`;
  if (binding.agentId) return `会话 ${binding.agentId.slice(0, 8)}`;
  if (binding.workspaceId) return `工作区 ${binding.workspaceId.slice(0, 8)}`;
  return "";
}

export function formatBindingSubtitle(
  binding: ChatWorkspaceBinding | null | undefined,
  defaultWorkspaceCwd: string,
): string {
  if (!hasChatBinding(binding)) {
    return `跟随全局默认（${defaultWorkspaceCwd || "~"}）`;
  }
  if (binding?.projectId) {
    return binding.cwd ? `绑定项目 · ${binding.cwd}` : `绑定项目 · ${binding.projectId.slice(0, 8)}`;
  }
  if (binding?.agentId) {
    return binding.cwd ? `绑定会话（旧） · ${binding.cwd}` : `绑定会话（旧） · ${binding.agentId.slice(0, 8)}`;
  }
  if (binding?.workspaceId) {
    return binding.cwd ? `绑定工作区（旧） · ${binding.cwd}` : `绑定工作区（旧） · ${binding.workspaceId.slice(0, 8)}`;
  }
  return `绑定目录 · ${binding?.cwd || "~"}`;
}

export interface WorkspaceBindingModalProps {
  theme: PluginSurfaceProps["theme"];
  open: boolean;
  chatName: string;
  defaultWorkspaceCwd: string;
  binding: ChatWorkspaceBinding | null;
  saving?: boolean;
  onClose(): void;
  onSelect(binding: ChatWorkspaceBinding | null): void | Promise<void>;
}

export function WorkspaceBindingModal({
  theme,
  open,
  chatName,
  defaultWorkspaceCwd,
  binding,
  saving = false,
  onClose,
  onSelect,
}: WorkspaceBindingModalProps) {
  const listProjects = useRpc(listProjectsRpc);

  const [projects, setProjects] = useState<PaseoProjectOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [customCwd, setCustomCwd] = useState("");

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCustomCwd(
      binding && !binding.projectId && !binding.workspaceId && !binding.agentId ? binding.cwd : "",
    );
    setLoading(true);
    let cancelled = false;
    void listProjects({})
      .catch(() => ({ projects: [] }))
      .then((res) => {
        if (cancelled) return;
        setProjects(res.projects);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, binding, listProjects]);

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.cwd.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q),
    );
  }, [projects, query]);

  const isDefault = !hasChatBinding(binding);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        body: {
          gap: 12,
        },
        desc: {
          fontSize: 12.5,
          lineHeight: 18,
          color: theme.colors.foregroundMuted,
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
        tabRow: {
          flexDirection: "row",
          gap: 6,
          flexWrap: "wrap",
        },
        tabPill: {
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        tabPillActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        tabText: {
          fontSize: 12,
          fontWeight: "500",
          color: theme.colors.foregroundMuted,
        },
        tabTextActive: {
          color: theme.colors.accent,
          fontWeight: "600",
        },
        sectionLabel: {
          fontSize: 11.5,
          fontWeight: "600",
          color: theme.colors.foregroundMuted,
          marginTop: 2,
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
          gap: 2,
        },
        itemTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        itemTitle: {
          fontSize: 13.5,
          fontWeight: "600",
          color: theme.colors.foreground,
          flexShrink: 1,
        },
        itemSub: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
        },
        badge: {
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        badgeText: {
          fontSize: 10.5,
          fontWeight: "500",
          color: theme.colors.foregroundMuted,
        },
        emptyText: {
          fontSize: 12.5,
          color: theme.colors.foregroundMuted,
          textAlign: "center",
          paddingVertical: 10,
        },
        customRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        primaryBtn: {
          height: 38,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
          alignItems: "center",
          justifyContent: "center",
        },
        primaryBtnText: {
          fontSize: 12.5,
          fontWeight: "600",
          color: theme.colors.accentForeground,
        },
      }),
    [theme],
  );

  return (
    <Modal
      title={chatName ? `绑定项目 · ${chatName}` : "绑定项目"}
      icon={<Icon name="FolderGit2" size={18} color={theme.colors.foreground} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Modal.Content>
        <View style={styles.body}>
          <Text style={styles.desc}>
            绑定项目后，该项目下所有已有及新建的工作区与会话都会共享这份群绑定配置；群里的新消息也会默认在该项目目录下处理。
          </Text>

          <Pressable
            disabled={saving}
            onPress={() => void onSelect(null)}
            style={[styles.item, isDefault && styles.itemActive, saving && { opacity: 0.6 }]}
          >
            <View style={styles.itemMain}>
              <Text style={styles.itemTitle}>跟随全局默认工作目录</Text>
              <Text style={styles.itemSub} numberOfLines={1}>
                {defaultWorkspaceCwd || "~"}
              </Text>
            </View>
            {isDefault ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
          </Pressable>

          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索 Paseo 项目名称或路径..."
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.searchInput}
          />

          {loading ? (
            <Text style={styles.emptyText}>正在加载 Paseo 项目列表...</Text>
          ) : (
            <View style={styles.list}>
              <Text style={styles.sectionLabel}>
                Paseo 项目（{filteredProjects.length}）
              </Text>
              {filteredProjects.length === 0 ? (
                <Text style={styles.emptyText}>未找到匹配的 Paseo 项目</Text>
              ) : (
                filteredProjects.map((proj) => {
                  const active =
                    Boolean(binding?.projectId && binding.projectId === proj.id) ||
                    (!binding?.projectId &&
                      !binding?.workspaceId &&
                      !binding?.agentId &&
                      Boolean(binding?.cwd) &&
                      normalizeCwdForCompare(binding?.cwd) === normalizeCwdForCompare(proj.cwd));
                  return (
                    <Pressable
                      key={proj.id}
                      disabled={saving}
                      onPress={() =>
                        void onSelect({
                          projectId: proj.id,
                          workspaceId: "",
                          agentId: "",
                          cwd: proj.cwd,
                          label: proj.name,
                        })
                      }
                      style={[styles.item, active && styles.itemActive, saving && { opacity: 0.6 }]}
                    >
                      <View style={styles.itemMain}>
                        <View style={styles.itemTitleRow}>
                          <Icon name="FolderGit2" size={14} color={theme.colors.foregroundMuted} />
                          <Text style={styles.itemTitle} numberOfLines={1}>
                            {proj.name}
                          </Text>
                          <View style={styles.badge}>
                            <Text style={styles.badgeText}>{projectKindLabel(proj.kind)}</Text>
                          </View>
                        </View>
                        <Text style={styles.itemSub} numberOfLines={1}>
                          {proj.cwd}
                        </Text>
                      </View>
                      {active ? (
                        <Icon name="Check" size={16} color={theme.colors.accent} />
                      ) : null}
                    </Pressable>
                  );
                })
              )}
            </View>
          )}

          <View style={{ gap: 6, paddingTop: 4 }}>
            <Text style={styles.sectionLabel}>或直接绑定自定义本地目录</Text>
            <View style={styles.customRow}>
              <TextInput
                value={customCwd}
                onChangeText={setCustomCwd}
                placeholder="~/projects/your-repo"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[styles.searchInput, { flex: 1 }]}
              />
              <Pressable
                disabled={saving || !customCwd.trim()}
                onPress={() => {
                  const trimmed = customCwd.trim();
                  if (!trimmed) return;
                  void onSelect({
                    projectId: "",
                    workspaceId: "",
                    agentId: "",
                    cwd: trimmed,
                    label: trimmed.split("/").filter(Boolean).pop() || trimmed,
                  });
                }}
                style={[
                  styles.primaryBtn,
                  (saving || !customCwd.trim()) && { opacity: 0.45 },
                ]}
              >
                <Text style={styles.primaryBtnText}>绑定目录</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

interface ChatWorkspaceBindingsListProps {
  theme: PluginSurfaceProps["theme"];
  chatIds: string[];
  chatWorkspaces: Record<string, ChatWorkspaceBinding>;
  defaultWorkspaceCwd: string;
  disabled?: boolean;
  onChangeBinding(
    chatId: string,
    chatName: string,
    binding: ChatWorkspaceBinding | null,
  ): void | Promise<void>;
}

export function ChatWorkspaceBindingsList({
  theme,
  chatIds,
  chatWorkspaces,
  defaultWorkspaceCwd,
  disabled = false,
  onChangeBinding,
}: ChatWorkspaceBindingsListProps) {
  const searchEntities = useRpc(searchEntitiesRpc);
  const [labelMap, setLabelMap] = useState<Record<string, string>>({});
  const [activeChat, setActiveChat] = useState<{ chatId: string; chatName: string } | null>(null);

  const missingLabelIds = useMemo(
    () => chatIds.filter((id) => /^\d+$/.test(id) && !labelMap[id]),
    [chatIds, labelMap],
  );

  useEffect(() => {
    if (missingLabelIds.length === 0) return;
    let cancelled = false;
    void searchEntities({
      kind: "chat",
      chatTypeFilter: "group",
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
  }, [missingLabelIds, searchEntities]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          paddingHorizontal: 14,
          paddingTop: 12,
          paddingBottom: 14,
          gap: 10,
        },
        header: {
          gap: 2,
        },
        headerTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        headerHint: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
        },
        list: {
          gap: 8,
        },
        row: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          flexWrap: "wrap",
        },
        rowLeft: {
          flex: 1,
          minWidth: 160,
          gap: 2,
        },
        chatName: {
          fontSize: 13.5,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        bindingHint: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
        },
        rowRight: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          flexShrink: 1,
        },
        trigger: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          maxWidth: 260,
        },
        triggerBound: {
          borderColor: theme.colors.accent,
        },
        triggerText: {
          fontSize: 12.5,
          fontWeight: "500",
          color: theme.colors.foreground,
          flexShrink: 1,
        },
        triggerTextBound: {
          color: theme.colors.accent,
          fontWeight: "600",
        },
        clearBtn: {
          width: 28,
          height: 28,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          justifyContent: "center",
        },
      }),
    [theme],
  );

  if (chatIds.length === 0) return null;

  return (
    <>
      <View style={styles.container}>
        <View style={styles.header}>
          <Text style={styles.headerTitle}>群聊默认项目绑定</Text>
          <Text style={styles.headerHint}>
            每个已选群可绑定一个 Paseo 项目，该项目下所有已有及新建的工作区与会话共享这份绑定配置
          </Text>
        </View>

        <View style={styles.list}>
          {chatIds.map((chatId) => {
            const chatName = labelMap[chatId] || chatId;
            const binding = chatWorkspaces[chatId] ?? null;
            const bound = hasChatBinding(binding);
            const iconName = binding?.agentId ? "Bot" : "FolderGit2";
            const triggerLabel = bound
              ? `${binding?.agentId ? "会话 · " : ""}${formatBindingLabel(binding)}`
              : "选择项目";

            return (
              <View key={chatId} style={styles.row}>
                <View style={styles.rowLeft}>
                  <Text style={styles.chatName} numberOfLines={1}>
                    {chatName}
                  </Text>
                  <Text style={styles.bindingHint} numberOfLines={1}>
                    {formatBindingSubtitle(binding, defaultWorkspaceCwd)}
                  </Text>
                </View>

                <View style={styles.rowRight}>
                  <Pressable
                    disabled={disabled}
                    onPress={() => setActiveChat({ chatId, chatName })}
                    style={[
                      styles.trigger,
                      bound && styles.triggerBound,
                      disabled && { opacity: 0.5 },
                    ]}
                  >
                    <Icon
                      name={iconName}
                      size={13}
                      color={bound ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text
                      style={[styles.triggerText, bound && styles.triggerTextBound]}
                      numberOfLines={1}
                    >
                      {triggerLabel}
                    </Text>
                    <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
                  </Pressable>
                  {bound ? (
                    <Pressable
                      disabled={disabled}
                      onPress={() => void onChangeBinding(chatId, chatName, null)}
                      hitSlop={6}
                      style={[styles.clearBtn, disabled && { opacity: 0.5 }]}
                    >
                      <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      </View>

      <WorkspaceBindingModal
        theme={theme}
        open={Boolean(activeChat)}
        chatName={activeChat?.chatName ?? ""}
        defaultWorkspaceCwd={defaultWorkspaceCwd}
        binding={activeChat ? (chatWorkspaces[activeChat.chatId] ?? null) : null}
        saving={disabled}
        onClose={() => setActiveChat(null)}
        onSelect={async (nextBinding) => {
          if (!activeChat) return;
          await onChangeBinding(activeChat.chatId, activeChat.chatName, nextBinding);
          setActiveChat(null);
        }}
      />
    </>
  );
}

import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  listProjectsRpc,
  type ChatWorkspaceBinding,
  type PaseoProjectOption,
} from "../shared/contracts";

export interface PromoteTargetDir {
  projectId: string;
  workspaceId: string;
  cwd: string;
  label: string;
}

export interface PromoteSessionModalProps {
  theme: PluginSurfaceProps["theme"];
  open: boolean;
  chatName: string;
  defaultWorkspaceCwd: string;
  currentBinding: ChatWorkspaceBinding | null;
  submitting?: boolean;
  onClose(): void;
  onConfirm(options: {
    title: string;
    bindChat: boolean;
    targetOverridden: boolean;
    target: PromoteTargetDir | null;
  }): void | Promise<void>;
}

function normalizeCwdForCompare(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function basenameOfPath(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  return trimmed.split("/").filter(Boolean).pop() || trimmed;
}

function bindingToTarget(binding: ChatWorkspaceBinding | null): PromoteTargetDir | null {
  if (!binding) return null;
  const projectId = binding.projectId?.trim() || "";
  const workspaceId = binding.workspaceId?.trim() || "";
  const cwd = binding.cwd?.trim() || "";
  if (!projectId && !workspaceId && !cwd) return null;
  const label = binding.label?.trim() || basenameOfPath(cwd) || projectId.slice(0, 8);
  return { projectId, workspaceId, cwd, label };
}

export function PromoteSessionModal({
  theme,
  open,
  chatName,
  defaultWorkspaceCwd,
  currentBinding,
  submitting = false,
  onClose,
  onConfirm,
}: PromoteSessionModalProps) {
  const listProjects = useRpc(listProjectsRpc);

  const [title, setTitle] = useState("");
  const [bindChat, setBindChat] = useState(true);
  const [selectedTarget, setSelectedTarget] = useState<PromoteTargetDir | null>(null);
  const [targetOverridden, setTargetOverridden] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [projects, setProjects] = useState<PaseoProjectOption[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const [customCwd, setCustomCwd] = useState("");

  useEffect(() => {
    if (!open) return;
    setTitle(chatName ? `跟进 · ${chatName}` : "跟进任务");
    setBindChat(true);
    setSelectedTarget(bindingToTarget(currentBinding));
    setTargetOverridden(false);
    setPickerOpen(false);
    setProjectQuery("");
    setCustomCwd("");
  }, [open, chatName, currentBinding]);

  useEffect(() => {
    if (!open || !pickerOpen || projectsLoaded) return;
    setLoadingProjects(true);
    let cancelled = false;
    void listProjects({})
      .catch(() => ({ projects: [] }))
      .then((res) => {
        if (cancelled) return;
        setProjects(res.projects);
        setProjectsLoaded(true);
      })
      .finally(() => {
        if (!cancelled) setLoadingProjects(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, pickerOpen, projectsLoaded, listProjects]);

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.cwd.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q),
    );
  }, [projects, projectQuery]);

  const effectiveDirTitle = selectedTarget
    ? selectedTarget.label || basenameOfPath(selectedTarget.cwd) || selectedTarget.cwd
    : "跟随全局默认工作目录";
  const effectiveDirPath = selectedTarget?.cwd || defaultWorkspaceCwd || "~";

  const handleChooseTarget = (next: PromoteTargetDir | null) => {
    setSelectedTarget(next);
    setTargetOverridden(true);
    setPickerOpen(false);
  };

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
        label: {
          fontSize: 12,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        input: {
          height: 38,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          paddingHorizontal: 10,
          fontSize: 13,
        },
        optionCard: {
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        optionCardActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        optionMain: {
          flex: 1,
          minWidth: 0,
          gap: 3,
        },
        optionTitle: {
          fontSize: 13,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        optionSub: {
          fontSize: 11.5,
          lineHeight: 16.5,
          color: theme.colors.foregroundMuted,
        },
        dirCard: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 9,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: targetOverridden ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        dirMain: {
          flex: 1,
          minWidth: 0,
          gap: 2,
        },
        dirTitleRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        dirTitle: {
          fontSize: 12.5,
          fontWeight: "600",
          color: theme.colors.foreground,
          flexShrink: 1,
        },
        dirPath: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
        },
        switchBtn: {
          paddingHorizontal: 10,
          paddingVertical: 5,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        switchBtnText: {
          fontSize: 11.5,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        pickerBox: {
          gap: 8,
          padding: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
        pickerList: {
          maxHeight: 180,
        },
        pickerListContent: {
          gap: 6,
        },
        pickerItem: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
        pickerItemActive: {
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface2,
        },
        pickerItemTitle: {
          fontSize: 12.5,
          fontWeight: "600",
          color: theme.colors.foreground,
        },
        pickerItemSub: {
          fontSize: 11,
          color: theme.colors.foregroundMuted,
        },
        emptyText: {
          fontSize: 12,
          color: theme.colors.foregroundMuted,
          textAlign: "center",
          paddingVertical: 8,
        },
        customRow: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        smallBtn: {
          height: 36,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
          alignItems: "center",
          justifyContent: "center",
        },
        footer: {
          flexDirection: "row",
          justifyContent: "flex-end",
          alignItems: "center",
          gap: 8,
          marginTop: 4,
        },
        secondaryBtn: {
          height: 36,
          paddingHorizontal: 14,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          justifyContent: "center",
        },
        secondaryBtnText: {
          fontSize: 12.5,
          fontWeight: "500",
          color: theme.colors.foreground,
        },
        primaryBtn: {
          height: 36,
          paddingHorizontal: 14,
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
    [theme, targetOverridden],
  );

  return (
    <Modal
      title={chatName ? `转前台跟进 · ${chatName}` : "转前台跟进"}
      icon={<Icon name="ArrowUpRight" size={18} color={theme.colors.foreground} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
    >
      <Modal.Content>
        <View style={styles.body}>
          <Text style={styles.desc}>
            将当前会话的上下文提取到一个新的前台可见 Paseo 会话（显示在左侧边栏），方便你持续跟进。
          </Text>

          <View style={{ gap: 6 }}>
            <Text style={styles.label}>前台会话标题</Text>
            <TextInput
              value={title}
              onChangeText={setTitle}
              placeholder="输入任务标题..."
              placeholderTextColor={theme.colors.foregroundMuted}
              style={styles.input}
              editable={!submitting}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={styles.label}>目标工作目录</Text>
            <View style={styles.dirCard}>
              <View style={styles.dirMain}>
                <View style={styles.dirTitleRow}>
                  <Icon name="FolderGit2" size={14} color={theme.colors.foregroundMuted} />
                  <Text style={styles.dirTitle} numberOfLines={1}>
                    {effectiveDirTitle}
                  </Text>
                </View>
                <Text style={styles.dirPath} numberOfLines={1}>
                  {effectiveDirPath}
                </Text>
              </View>
              <Pressable
                disabled={submitting}
                onPress={() => setPickerOpen((prev) => !prev)}
                style={[styles.switchBtn, submitting && { opacity: 0.6 }]}
              >
                <Text style={styles.switchBtnText}>{pickerOpen ? "收起" : "切换目录"}</Text>
              </Pressable>
            </View>

            {pickerOpen ? (
              <View style={styles.pickerBox}>
                <Pressable
                  disabled={submitting}
                  onPress={() => handleChooseTarget(null)}
                  style={[styles.pickerItem, !selectedTarget && styles.pickerItemActive]}
                >
                  <View style={styles.dirMain}>
                    <Text style={styles.pickerItemTitle}>跟随全局默认工作目录</Text>
                    <Text style={styles.pickerItemSub} numberOfLines={1}>
                      {defaultWorkspaceCwd || "~"}
                    </Text>
                  </View>
                  {!selectedTarget ? (
                    <Icon name="Check" size={15} color={theme.colors.accent} />
                  ) : null}
                </Pressable>

                <TextInput
                  value={projectQuery}
                  onChangeText={setProjectQuery}
                  placeholder="搜索 Paseo 项目名称或路径..."
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={styles.input}
                  editable={!submitting}
                />

                {loadingProjects ? (
                  <Text style={styles.emptyText}>正在加载 Paseo 项目列表...</Text>
                ) : filteredProjects.length === 0 ? (
                  <Text style={styles.emptyText}>未找到匹配的 Paseo 项目</Text>
                ) : (
                  <ScrollView
                    style={styles.pickerList}
                    contentContainerStyle={styles.pickerListContent}
                  >
                    {filteredProjects.map((proj) => {
                      const active =
                        Boolean(selectedTarget?.projectId && selectedTarget.projectId === proj.id) ||
                        (!selectedTarget?.projectId &&
                          Boolean(selectedTarget?.cwd) &&
                          normalizeCwdForCompare(selectedTarget?.cwd) ===
                            normalizeCwdForCompare(proj.cwd));
                      return (
                        <Pressable
                          key={proj.id}
                          disabled={submitting}
                          onPress={() =>
                            handleChooseTarget({
                              projectId: proj.id,
                              workspaceId: "",
                              cwd: proj.cwd,
                              label: proj.name,
                            })
                          }
                          style={[styles.pickerItem, active && styles.pickerItemActive]}
                        >
                          <View style={styles.dirMain}>
                            <Text style={styles.pickerItemTitle} numberOfLines={1}>
                              {proj.name}
                            </Text>
                            <Text style={styles.pickerItemSub} numberOfLines={1}>
                              {proj.cwd}
                            </Text>
                          </View>
                          {active ? (
                            <Icon name="Check" size={15} color={theme.colors.accent} />
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                )}

                <View style={styles.customRow}>
                  <TextInput
                    value={customCwd}
                    onChangeText={setCustomCwd}
                    placeholder="或输入自定义本地目录，如 ~/workhub/repo"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[styles.input, { flex: 1 }]}
                    editable={!submitting}
                  />
                  <Pressable
                    disabled={submitting || !customCwd.trim()}
                    onPress={() => {
                      const trimmed = customCwd.trim();
                      if (!trimmed) return;
                      handleChooseTarget({
                        projectId: "",
                        workspaceId: "",
                        cwd: trimmed,
                        label: basenameOfPath(trimmed),
                      });
                    }}
                    style={[
                      styles.smallBtn,
                      (submitting || !customCwd.trim()) && { opacity: 0.45 },
                    ]}
                  >
                    <Text style={styles.primaryBtnText}>使用</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
          </View>

          <View style={{ gap: 6 }}>
            <Text style={styles.label}>是否同时绑定该飞书会话</Text>
            <Pressable
              disabled={submitting}
              onPress={() => setBindChat(true)}
              style={[
                styles.optionCard,
                bindChat && styles.optionCardActive,
                submitting && { opacity: 0.6 },
              ]}
            >
              <View style={styles.optionMain}>
                <Text style={styles.optionTitle}>同时绑定该飞书会话（默认）</Text>
                <Text style={styles.optionSub}>
                  后续「{chatName || "该会话"}」的新消息直接进入此前台会话（不受闲置自动轮换影响，即使群未加白名单也会自动接管），旧后台会话自动归档
                  {targetOverridden ? "，并更新该会话绑定目录" : ""}。
                </Text>
              </View>
              {bindChat ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
            </Pressable>

            <Pressable
              disabled={submitting}
              onPress={() => setBindChat(false)}
              style={[
                styles.optionCard,
                !bindChat && styles.optionCardActive,
                submitting && { opacity: 0.6 },
              ]}
            >
              <View style={styles.optionMain}>
                <Text style={styles.optionTitle}>不绑定 · 仅开启前台独立任务</Text>
                <Text style={styles.optionSub}>
                  只把当前背景带到新前台会话中作为独立任务推进，原飞书群/私聊仍保持默认路由（前置路由仍会将其纳入高优候选）。
                </Text>
              </View>
              {!bindChat ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
            </Pressable>
          </View>

          <View style={styles.footer}>
            <Pressable
              disabled={submitting}
              onPress={onClose}
              style={[styles.secondaryBtn, submitting && { opacity: 0.6 }]}
            >
              <Text style={styles.secondaryBtnText}>取消</Text>
            </Pressable>
            <Pressable
              disabled={submitting}
              onPress={() =>
                void onConfirm({
                  title: title.trim(),
                  bindChat,
                  targetOverridden,
                  target: selectedTarget,
                })
              }
              style={[styles.primaryBtn, submitting && { opacity: 0.6 }]}
            >
              <Text style={styles.primaryBtnText}>
                {submitting ? "创建中..." : "创建并打开前台会话"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

export interface PromoteSessionModalProps {
  theme: PluginSurfaceProps["theme"];
  open: boolean;
  chatName: string;
  targetDirLabel: string;
  submitting?: boolean;
  onClose(): void;
  onConfirm(options: { title: string; bindChat: boolean }): void | Promise<void>;
}

export function PromoteSessionModal({
  theme,
  open,
  chatName,
  targetDirLabel,
  submitting = false,
  onClose,
  onConfirm,
}: PromoteSessionModalProps) {
  const [title, setTitle] = useState("");
  const [bindChat, setBindChat] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTitle(chatName ? `跟进 · ${chatName}` : "跟进任务");
    setBindChat(false);
  }, [open, chatName]);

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
        metaText: {
          fontSize: 11.5,
          color: theme.colors.foregroundMuted,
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
    [theme],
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
            <Text style={styles.label}>是否同时绑定该飞书会话</Text>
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
                <Text style={styles.optionTitle}>不绑定 · 仅开启前台独立任务（默认）</Text>
                <Text style={styles.optionSub}>
                  只把当前背景带到新前台会话中作为独立任务推进，原飞书群/私聊仍保持默认路由。
                </Text>
              </View>
              {!bindChat ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
            </Pressable>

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
                <Text style={styles.optionTitle}>同时绑定该飞书会话</Text>
                <Text style={styles.optionSub}>
                  后续「{chatName || "该会话"}」的新消息直接进入此前台会话（不受闲置自动轮换影响），旧后台会话自动归档。
                </Text>
              </View>
              {bindChat ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
            </Pressable>
          </View>

          <Text style={styles.metaText} numberOfLines={1}>
            目标目录：{targetDirLabel || "~"}
          </Text>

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
              onPress={() => void onConfirm({ title: title.trim(), bindChat })}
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

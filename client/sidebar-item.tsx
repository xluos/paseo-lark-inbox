import { useSubscription, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { inboxWatch } from "../shared/contracts";

export function LarkInboxSidebarItem({
  currentScreen,
  openScreen,
  theme,
}: PluginSidebarItemProps) {
  const [pendingCount, setPendingCount] = useState(0);
  useSubscription(inboxWatch, {}, (snapshot) => {
    setPendingCount(snapshot.status.pendingCount);
  });

  const styles = useMemo(
    () =>
      StyleSheet.create({
        badge: {
          minWidth: 18,
          height: 18,
          borderRadius: 9,
          paddingHorizontal: 5,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.accent,
        },
        badgeText: {
          color: theme.colors.accentForeground,
          fontSize: 11,
          fontWeight: "600",
        },
      }),
    [theme],
  );

  return (
    <SidebarRow
      icon="MessageSquare"
      label="飞书收件箱"
      active={currentScreen?.screenId === "inbox"}
      onPress={() => openScreen({ screenId: "inbox" })}
      trailing={
        pendingCount > 0 ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>{pendingCount > 99 ? "99+" : String(pendingCount)}</Text>
          </View>
        ) : undefined
      }
    />
  );
}

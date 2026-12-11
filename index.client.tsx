import type { PluginClientContext } from "@getpaseo/plugin/client";
import { LarkInboxScreen } from "./client/inbox-screen";
import { LarkSettingsScreen } from "./client/settings-screen";
import { LarkInboxSidebarItem } from "./client/sidebar-item";

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: "inbox",
    title: "飞书收件箱",
    Component: LarkInboxScreen,
  });

  const removeSidebar = client.addSidebarHeaderItem({
    id: "inbox",
    title: "飞书收件箱",
    Component: LarkInboxSidebarItem,
  });

  const removeSettings = client.addSettingsScreen({
    id: "lark-inbox",
    title: "飞书收件箱",
    icon: "MessageSquare",
    Component: LarkSettingsScreen,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-lark-inbox",
    title: "打开飞书收件箱",
    icon: "MessageSquare",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "inbox" });
    },
  });

  const removeSettingsCommand = client.addCommandCenterItem({
    id: "open-lark-inbox-settings",
    title: "打开飞书收件箱配置",
    icon: "Settings",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "inbox", params: { tab: "settings" } });
    },
  });

  const removeNotification = client.onNotificationOpen(({ event, openScreen }) => {
    const draftId = typeof event.data?.draftId === "string" ? event.data.draftId : "";
    const tab = typeof event.data?.tab === "string" ? event.data.tab : "pending";
    openScreen({
      screenId: "inbox",
      params: draftId ? { draftId, tab } : { tab },
    });
  });

  return () => {
    removeNotification();
    removeSettingsCommand();
    removeCommand();
    removeSettings();
    removeSidebar();
    removeScreen();
  };
}

// Only fields persisted by the settings footer belong here. Theme, language and
// live service status are independent of the editable settings transaction.
const fields = {
  general: ["minimizeToTray", "preventSleep", "telemetryEnabled", "globalShortcut", "autoApprove",
    "isolateSameProxyKeepAlive", "sharedIpWarningEnabled", "maxWarmDesktopViews", "idleReclaimMins",
    "silentSyncIntervalMins", "enableProtocolTransport", "uiZoomPercent", "downloadDirectory",
    "replyNotificationEnabled", "replySoundEnabled", "replySoundPreset", "replySoundVolume",
    "replySoundCustomName", "replySoundCustomDataUrl", "notifyOnlyWhenBackground",
    "translationEngine", "translationTargetLang", "translationSecondaryLang", "translationMuseUuids",
    "museVideoAutoSwitchEnabled", "museVideoSwitchScope", "museVideoSwitchGroup", "museVideoCooldownHours",
    "museVideoMaxSwitches"],
  bridge: ["bridgeEnabled", "bridgePort", "bridgeMaxSteps", "bridgeRequireApproval"],
  computer: ["cuEnabledDraft", "cuApprovalModeDraft", "cuMaxStepsDraft", "cuBlocklistDraft",
    "cuAllowRemoteControlDraft", "cuSerializeShellFileDraft"],
  mcp: ["localMcpEnabledDraft", "localMcpPortDraft"],
  gateway: ["gwEnabledDraft", "gwPortDraft", "gwAllowLanDraft", "gwMediaEnabledDraft",
    "gwMinIntervalDraft", "gwErrorCooldownDraft"],
  pool: ["gwPoolNameDraft", "gwPoolAliasDraft", "gwPoolStrategyDraft", "gwPoolKeysDraft"],
} as const;
export type SettingsGroup = keyof typeof fields;
type Draft = Record<typeof fields[SettingsGroup][number], unknown>;
const groups = Object.keys(fields) as SettingsGroup[];
const baselines = new WeakMap<Draft, Map<SettingsGroup, string>>();

function snapshot(draft: Draft, group: SettingsGroup) {
  return JSON.stringify(fields[group].map(key => key === "globalShortcut" ? String(draft[key]).trim() : draft[key]));
}

export function acceptSettings(draft: Draft, ...saved: SettingsGroup[]) {
  const baseline = baselines.get(draft) ?? new Map();
  for (const group of saved.length ? saved : groups) baseline.set(group, snapshot(draft, group));
  baselines.set(draft, baseline);
}

export function changedSettings(draft: Draft) {
  const baseline = baselines.get(draft);
  return groups.filter(group => baseline?.get(group) !== snapshot(draft, group));
}

const ranges = [
  ["museVideoCooldownHours", "automation", "modal-muse-video-cooldown-input", 1, 168],
  ["museVideoMaxSwitches", "automation", "modal-muse-video-max-sw-input", 1, 10],
  ["maxWarmDesktopViews", "automation", "modal-max-warm-input", 2, 24],
  ["idleReclaimMins", "automation", "modal-idle-reclaim-input", 0, 180],
  ["silentSyncIntervalMins", "automation", "modal-sync-interval-input", 0, 120],
  ["cuMaxStepsDraft", "computer", "cu-max-steps-input", 0, 100],
  ["localMcpPortDraft", "mcp", "mcp-local-port", 1024, 65535],
  ["gwPortDraft", "gateway", "gw-port-input", 1024, 65535],
  ["gwMinIntervalDraft", "gateway", "gw-min-interval-input", 0, 600],
  ["gwErrorCooldownDraft", "gateway", "gw-error-cooldown-input", 5, 3600],
  ["bridgePort", "integrations", "modal-bridge-port-input", 1024, 65535],
  ["bridgeMaxSteps", "integrations", "modal-bridge-steps-input", 1, 30],
] as const;

export function invalidSetting(draft: Draft, onlyTab?: string) {
  for (const [key, tab, id, min, max] of ranges) {
    if (onlyTab && tab !== onlyTab) continue;
    const value = draft[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      return { tab, id, min, max };
    }
  }
}

export function nextSettingsTab(key: string, index: number, count: number) {
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowUp") return (index + count - 1) % count;
  if (key === "ArrowDown") return (index + 1) % count;
}

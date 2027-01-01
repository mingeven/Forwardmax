export const APP_VERSION = "2.3.334";
export const ANDROID_APP_VERSION = "2.4.22";
export const IOS_APP_VERSION = "2.4.22";
export const ANDROID_APK_RELEASE_VERSION = "2.3.334";
export const AGENT_VERSION = "2.2.234";
export const AGENT_MANAGED_PORT_VERSION = "2.2.232";

export const PANEL_AGENT_COMPATIBILITY_LIMIT = 5;
export const PANEL_AGENT_COMPATIBILITY: readonly { panelVersion: string; agentVersion: string; candidateTag?: string }[] = [
  { panelVersion: APP_VERSION, agentVersion: AGENT_VERSION },
  { panelVersion: "2.3.333", agentVersion: "2.2.233", candidateTag: "v2.3.333-monitor-rc.639abc97" },
  { panelVersion: "2.3.332", agentVersion: "2.2.232", candidateTag: "v2.3.332-ops-rc.1a7530e1" },
  { panelVersion: "2.3.331", agentVersion: "2.2.232", candidateTag: "v2.3.331-port-engines-rc.23cc5339" },
  { panelVersion: "2.3.330", agentVersion: "2.2.231", candidateTag: "v2.3.330-stability-rc.cd289cff" },
  { panelVersion: "2.3.329", agentVersion: "2.2.230", candidateTag: "v2.3.329-stability-rc.f643cd0c" },
  { panelVersion: "2.3.328", agentVersion: "2.2.229" },
  { panelVersion: "2.3.327", agentVersion: "2.2.228" },
  { panelVersion: "2.3.326", agentVersion: "2.2.228" },
  { panelVersion: "2.3.324", agentVersion: "2.2.226" },
  { panelVersion: "2.3.323", agentVersion: "2.2.225" },
  { panelVersion: "2.3.322", agentVersion: "2.2.225" },
  { panelVersion: "2.3.321", agentVersion: "2.2.224" },
  { panelVersion: "2.3.320", agentVersion: "2.2.224" },
  { panelVersion: "2.3.319", agentVersion: "2.2.223" },
  { panelVersion: "2.3.318", agentVersion: "2.2.223" },
  { panelVersion: "2.3.317", agentVersion: "2.2.223" },
  { panelVersion: "2.3.316", agentVersion: "2.2.223" },
  { panelVersion: "2.3.315", agentVersion: "2.2.222" },
  { panelVersion: "2.3.314", agentVersion: "2.2.222" },
  { panelVersion: "2.3.313", agentVersion: "2.2.221" },
  { panelVersion: "2.3.312", agentVersion: "2.2.221" },
  { panelVersion: "2.3.311", agentVersion: "2.2.220" },
  { panelVersion: "2.3.310", agentVersion: "2.2.220" },
  { panelVersion: "2.3.309", agentVersion: "2.2.219" },
  { panelVersion: "2.3.308", agentVersion: "2.2.218" },
  { panelVersion: "2.3.307", agentVersion: "2.2.217" },
  { panelVersion: "2.3.306", agentVersion: "2.2.217" },
  { panelVersion: "2.3.305", agentVersion: "2.2.216" },
] as const;

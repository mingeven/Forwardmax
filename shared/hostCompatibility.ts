export type HostCompatibilityDetails = {
  osName: string;
  osId: string;
  osVersion: string;
  platform: string;
  arch: string;
  kernel: string;
  gostVersion: string;
  fxpVersion: string;
};

const ubuntuTargets = ["20.04", "22.04", "24.04"];
const debianTargets = ["11", "12", "13"];

export function legacyHostCompatibility(osName: string) {
  const ubuntu = /^Ubuntu\s+(\d+\.\d+)(?:\.\d+)?(?:\s|$)/i.exec(osName);
  const debian = /^Debian(?: GNU\/Linux)?\s+(\d+)(?:\.\d+)?(?:\s|$)/i.exec(osName);
  const platformArch = /^([a-z]+)\/([a-z0-9_]+)$/i.exec(osName);
  return {
    osId: ubuntu ? "ubuntu" : debian ? "debian" : "",
    osVersion: ubuntu?.[1] ?? debian?.[1] ?? "",
    platform: ubuntu || debian ? "linux" : platformArch?.[1] ?? "",
    arch: platformArch?.[2] ?? "",
  };
}

export function agentCompatibilityTarget(details: Pick<HostCompatibilityDetails, "osId" | "osVersion" | "platform" | "arch">) {
  if ((details.platform && details.platform !== "linux") || (details.arch && !["amd64", "arm64"].includes(details.arch))) {
    return "outside";
  }
  if (!details.osId || !details.osVersion || !details.arch || !details.platform) return "unknown";
  if (details.osId === "ubuntu" && ubuntuTargets.includes(details.osVersion)) return "target";
  if (details.osId === "debian" && debianTargets.includes(details.osVersion)) return "extended";
  return "outside";
}

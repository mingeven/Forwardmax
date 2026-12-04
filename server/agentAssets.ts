import { createHash } from "node:crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { HYSTERIA_VERSION, REALITY_XRAY_VERSION } from "../shared/reality";
import { AGENT_VERSION, APP_VERSION } from "../shared/versions";


export const AGENT_ASSET_NAMES = [
  "forwardx-agent-linux-amd64",
  "forwardx-agent-linux-arm64",
  "forwardx-fxp-linux-amd64",
  "forwardx-fxp-linux-arm64",
  "forwardx-runtime-linux-amd64",
  "forwardx-runtime-linux-arm64",
] as const;

export const HYSTERIA_ASSET_NAMES = ["forwardmax-hysteria-linux-amd64", "forwardmax-hysteria-linux-arm64"] as const;
export const REALITY_ASSET_NAMES = ["forwardmax-xray-linux-amd64", "forwardmax-xray-linux-arm64"] as const;

export const AGENT_ASSET_NAME_SET = new Set<string>(AGENT_ASSET_NAMES);

const serverDir = typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));

function hasElfMagic(buffer: Uint8Array) {
  return buffer.length >= 4
    && buffer[0] === 0x7f
    && buffer[1] === 0x45
    && buffer[2] === 0x4c
    && buffer[3] === 0x46;
}

function isBundledElfAsset(filePath: string) {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    return bytesRead === header.length && hasElfMagic(header);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors while rejecting an invalid asset.
      }
    }
  }
}

function normalizeVersion(version: string | null | undefined) {
  return String(version || "").trim().replace(/^v/i, "");
}

function isSemver(version: string) {
  return /^\d+\.\d+\.\d+$/.test(version);
}

function getAgentAssetCandidates(version: string, asset: string) {
  const normalized = normalizeVersion(version);
  const agentVersion = normalizeVersion(AGENT_VERSION);
  const appVersion = normalizeVersion(APP_VERSION);
  const includeVersionless = normalized === agentVersion || normalized === appVersion;
  const versionDirs = [`v${normalized}`, normalized];
  if (normalized === agentVersion && appVersion !== agentVersion) {
    versionDirs.push(`v${appVersion}`, appVersion);
  } else if (normalized === appVersion && appVersion !== agentVersion) {
    versionDirs.push(`v${agentVersion}`, agentVersion);
  }
  const assetRoots = [
    path.resolve(process.cwd(), "dist", "agent"),
    path.resolve(process.cwd(), "data", "agent-assets"),
    path.resolve(process.cwd(), "agent-assets"),
    path.resolve(serverDir, "agent"),
    path.resolve(serverDir, "agent-assets"),
    path.resolve(serverDir, "..", "dist", "agent"),
    path.resolve(serverDir, "..", "agent-assets"),
  ];

  const candidates: string[] = [];
  for (const root of assetRoots) {
    if (includeVersionless) candidates.push(path.resolve(root, asset));
    for (const versionDir of versionDirs) {
      candidates.push(path.resolve(root, versionDir, asset));
    }
  }
  return Array.from(new Set(candidates));
}

export function isBundledAssetName(version: string, asset: string) {
  return AGENT_ASSET_NAME_SET.has(asset) ||
    (version === REALITY_XRAY_VERSION && REALITY_ASSET_NAMES.some(name => name === asset)) ||
    (version === HYSTERIA_VERSION && HYSTERIA_ASSET_NAMES.some(name => name === asset));
}

export function getBundledAgentAssetPath(version: string, asset: string) {
  const normalized = normalizeVersion(version);
  if (!isSemver(normalized) || !isBundledAssetName(normalized, asset)) return null;

  for (const candidate of getAgentAssetCandidates(normalized, asset)) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.size > 0 && isBundledElfAsset(candidate)) return candidate;
    } catch {
      // Try next bundled asset location.
    }
  }
  return null;
}

export async function hashBundledAgentAsset(filePath: string) {
  const hash = createHash("sha256");
  for await (const bytes of fs.createReadStream(filePath)) hash.update(bytes);
  return hash.digest("hex");
}

export function getMissingBundledAgentAssets(version = APP_VERSION) {
  const normalized = normalizeVersion(version);
  return AGENT_ASSET_NAMES.filter((asset) => !getBundledAgentAssetPath(normalized, asset));
}

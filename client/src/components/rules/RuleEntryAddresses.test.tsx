import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { activeClientEntries, clientEntryChoices } from "@shared/clientEntryAddresses";
import { transpileModule } from "typescript";
import { appendRuleEntryIpv6Addresses, filterRuleEntryAddressesForDisplay, getEntryAddressFamily, resolveRuleEntryHost } from "@/lib/ruleEntryDisplay";

const source = readFileSync("client/src/pages/Rules.tsx", "utf8");
const card = source.slice(source.indexOf("  const renderTransfer ="), source.indexOf("  const renderTableTransferEntry ="));
const table = source.slice(source.indexOf("  const renderTableTransferEntry ="), source.indexOf("  const renderTableTransferExit ="));

test("compact cards share inline entry/exit readouts while full cards retain their original layout", () => {
  assert.equal((card.match(/<div className=\{panelClass\}>/g) || []).length, 2);
  assert.equal((card.match(/<div className=\{labelClass\}>/g) || []).length, 2);
  assert.match(card, /rounded-xl border border-border\/50 px-2 py-1\.5/);
  assert.match(card, /rounded-xl border border-border\/50 px-2\.5 py-2/);
  assert.match(card, /compact \? "text-\[11px\] leading-4" : "text-xs leading-5"/);
  assert.match(card, /const inlineEndpoints = effectiveRuleCardSize === "compact"/);
  assert.match(card, /pearl-readout flex min-w-0 items-start gap-1\.5/);
  assert.match(card, /shrink-0 whitespace-nowrap py-0\.5/);
  assert.match(card, /renderEndpoint\(entry.value, Number\(rule.sourcePort\)/);
  assert.match(card, /inlineEndpoints \? "flex-1 truncate" : "break-all"/);
  assert.match(card, /renderEndpoint\(String\(rule.targetIp/);
  assert.doesNotMatch(card, /Popover|aria-haspopup/);
});

test("cards and table share separate address, port and full endpoint copy controls", () => {
  for (const view of [card, table]) {
    assert.match(view, /renderEndpoint\(entry.value, Number\(rule.sourcePort\)/);
    assert.doesNotMatch(view, /Popover|aria-haspopup/);
  }
  const endpoint = source.slice(source.indexOf("  const renderEndpoint ="), source.indexOf("  const renderResolvedStatusDot ="));
  assert.match(endpoint, /copyEndpointText\(address, "地址"\)/);
  assert.match(endpoint, /copyEndpointText\(String\(port\), "端口"\)/);
  assert.match(endpoint, /copyEndpointText\(full, "完整地址"\)/);
});

test("compact and standard endpoint labels share standard typography independently of layout", () => {
  const labelDefinition = card.slice(card.indexOf("    const labelClass ="), card.indexOf("    const valueClass ="));
  assert.match(labelDefinition, /cn\(\s*"text-xs font-medium leading-4 text-muted-foreground",/);
  assert.match(labelDefinition, /inlineEndpoints\s*\? "shrink-0 whitespace-nowrap py-0\.5"\s*: "mb-1 flex items-center gap-1"/);
  assert.doesNotMatch(labelDefinition, /text-\[11px\]/);
  assert.match(card, /pearl-transfer min-w-0 font-mono text-xs/);
});

test("compact and standard card addresses share font family, size, weight and line height", () => {
  const definition = card.match(/    const valueClass = cn\([\s\S]*?\n    \);/)?.[0];
  assert.ok(definition);
  const resolve = new Function("cn", "compact", "inlineEndpoints", `${definition}\nreturn valueClass;`);
  const cn = (...classes: string[]) => classes.join(" ");
  const typography = (inline: boolean) => resolve(cn, true, inline).split(" ").filter((token: string) => /^(font-|text-|leading-)/.test(token));
  assert.deepEqual(typography(true), ["font-mono", "font-normal", "text-[11px]", "leading-4"]);
  assert.deepEqual(typography(true), typography(false));
  assert.equal((card.match(/renderEndpoint\([^\n]+valueClass\)/g) || []).length, 2);
  const cards = source.slice(source.indexOf("  const renderRuleCard ="));
  assert.equal((cards.match(/renderTransfer\(rule, true\)/g) || []).length, 2);
});

test("IPv4/domain preference and directly copyable IPv6-only entries match the previous version", () => {
  const ipv6 = { label: "IPv6", value: "2001:db8::8" };
  const ipv4 = { label: "IPv4", value: "198.51.100.8" };
  const domain = { label: "DDNS", value: "entry.example.com" };
  assert.deepEqual(filterRuleEntryAddressesForDisplay([ipv4, ipv6]), [ipv4]);
  assert.deepEqual(filterRuleEntryAddressesForDisplay([domain, ipv6]), [domain]);
  assert.deepEqual(filterRuleEntryAddressesForDisplay([ipv6]), [ipv6]);
  assert.doesNotMatch(source, /partitionRuleEntryAddresses/);
});

test("only standard cards opt into IPv6 alternatives and label individually copyable addresses", () => {
  assert.match(card, /getRuleTransferDisplay\(rule, effectiveRuleCardSize === "standard"\)/);
  assert.match(table, /getRuleTransferDisplay\(rule\)/);
  assert.match(card, /entry.clientAlias \? entry.label/);
  assert.match(table, /entryAddresses.length > 1 \? entry.label/);
  assert.match(source, /filterRuleEntryAddressesForDisplay\(entryItems, includeIpv6\)/);
  assert.match(source, /getForwardChainEntryAddresses\(group, includeIpv6\)/);
  assert.match(source, /getForwardGroupEntryAddresses\(group, includeIpv6\)/);
  assert.match(source, /getTunnelEntryAddresses\(tunnel, includeIpv6\)/);
});

test("standard cards share native row tracks for headers, entries, exits and statistics", () => {
  const css = readFileSync("client/src/index.css", "utf8");
  const cards = source.slice(source.indexOf("  const renderRuleCard ="), source.indexOf("  return (\n    <div className=\"space-y-6\">"));
  const compact = cards.slice(0, cards.indexOf("rule-standard-card border-border"));
  assert.doesNotMatch(compact, /rule-standard-card-content|rule-standard-card-transfer/);
  assert.match(cards, /action-card-content rule-standard-card-content p-4/);
  assert.match(cards, /rule-standard-card-transfer min-w-0/);
  assert.match(card, /inlineEndpoints \? "space-y-1.5" : "rule-standard-transfer-sections"/);
  assert.match(css, /@supports \(grid-template-rows: subgrid\)/);
  for (const selector of [".rule-standard-card", ".rule-standard-card-content"]) {
    const blocks = [...css.matchAll(new RegExp(`${selector.replaceAll(".", "\\.")} \\{([^}]+)\\}`, "g"))];
    assert.ok(blocks.some((block) => /grid-row: span 7/.test(block[1]) && /grid-template-rows: subgrid/.test(block[1])));
  }
  assert.match(css, /\.rule-standard-card-transfer > \.rule-standard-transfer-sections\s*\{[^}]*grid-row: span 3;[^}]*grid-template-rows: subgrid;/);
});

// Exercise the actual page resolvers with small ACL-filtered resource payloads.
function entryResolvers(hosts: any[] = [], groups: any[] = [], tunnels: any[] = []) {
  const helpers = source.slice(source.indexOf("function pushUniqueEntryAddress("), source.indexOf("function getForwardGroupRouteLabel("));
  const resolvers = source.slice(source.indexOf("  const entryDomainForForwardGroup ="), source.indexOf("  const copyEndpointText ="));
  const body = transpileModule(`
    const { hosts, forwardGroupById, tunnelById, addressFamily, resolveRuleEntryHost,
      appendRuleEntryIpv6Addresses, enabledHostMembers, getTunnelHopIds, activeClientEntries, clientEntryChoices, translateText,
      getForwardGroupRouteLabel, getRuleEntryHost } = context;
    ${helpers}
    ${resolvers}
    return { getRuleEntries, getTunnelEntryAddresses, getForwardGroupEntryAddresses, getForwardChainEntryAddresses, formatAddressWithPort };
  `, {}).outputText;
  return new Function("context", body)({
    hosts,
    forwardGroupById: new Map(groups.map((group) => [group.id, group])),
    tunnelById: new Map(tunnels.map((tunnel) => [tunnel.id, tunnel])),
    addressFamily: getEntryAddressFamily, resolveRuleEntryHost, appendRuleEntryIpv6Addresses,
    activeClientEntries, clientEntryChoices, translateText: (value: string) => value,
    enabledHostMembers: (group: any) => group.members.filter((member: any) => member.isEnabled !== false && member.hostId),
    getTunnelHopIds: (tunnel: any) => [tunnel.entryHostId, tunnel.exitHostId],
    getForwardGroupRouteLabel: () => "入口组",
    getRuleEntryHost: (rule: any) => hosts.find((host) => host.id === rule.hostId),
  });
}

test("ordinary host and tunnel cards retain their preferred entry and add only enabled entry-host IPv6", () => {
  const entry = { id: 1, ipv4: "198.51.100.1", ipv6: "2001:db8::1" };
  const other = { id: 2, ipv6: "2001:db8::2" };
  const disabled = { id: 3, ipv6: "2001:db8::3" };
  const exit = { id: 4, ipv6: "2001:db8::4" };
  const entryGroup = { id: 10, groupMode: "entry", domain: "entry.example.com", members: [
    { hostId: 1, host: entry }, { hostId: 2, host: other }, { hostId: 3, host: disabled, isEnabled: false },
  ] };
  const tunnel = { id: 20, entryGroupId: 10, entryHostId: 1, exitHostId: 4, entryGroup, exitHost: exit };
  const api = entryResolvers([entry], [entryGroup], [tunnel]);
  assert.deepEqual(api.getRuleEntries({ hostId: 1 }, true).map((row: any) => row.value), [entry.ipv4, entry.ipv6]);
  assert.deepEqual(api.getRuleEntries({ tunnelId: 20 }).map((row: any) => row.value), [entryGroup.domain]);
  assert.deepEqual(api.getRuleEntries({ tunnelId: 20 }, true).map((row: any) => row.value), [entryGroup.domain, entry.ipv6, other.ipv6]);
  assert.equal(api.formatAddressWithPort(entry.ipv6, 8080), "[2001:db8::1]:8080");
});

test("failover group IPv6 alternatives follow the active member rather than an inactive host", () => {
  const group = { domain: "entry.example.com", activeMemberId: 2, members: [
    { id: 1, hostId: 1, priority: 0, host: { id: 1, ipv6: "2001:db8::1" } },
    { id: 2, hostId: 2, priority: 1, host: { id: 2, ipv4: "198.51.100.2", ipv6: "2001:db8::2" } },
  ] };
  const api = entryResolvers();
  assert.deepEqual(api.getForwardGroupEntryAddresses(group).map((row: any) => row.value), [group.domain]);
  assert.deepEqual(api.getForwardGroupEntryAddresses(group, true).map((row: any) => row.value), [group.domain, "2001:db8::2"]);
});

test("chain alternatives come from the entry group and never later relay members", () => {
  const entryGroup = { id: 10, groupMode: "entry", domain: "chain.example.com", members: [
    { hostId: 1, host: { id: 1, ipv6: "2001:db8::1" } },
    { hostId: 2, host: { id: 2, ipv6: "2001:db8::2" }, isEnabled: false },
  ] };
  const chain = { groupMode: "chain", entryGroupId: 10, members: [
    { hostId: 3, host: { id: 3, ipv6: "2001:db8::3" } },
  ] };
  const api = entryResolvers([], [entryGroup]);
  assert.deepEqual(api.getForwardChainEntryAddresses(chain).map((row: any) => row.value), [entryGroup.domain]);
  assert.deepEqual(api.getForwardChainEntryAddresses(chain, true).map((row: any) => row.value), [entryGroup.domain, "2001:db8::1"]);
});

test("manual rule and tunnel aliases take priority while an empty override follows the entry", () => {
  const host = {id:1, entryIp:"public.example.net", ipv4:"192.0.2.10"};
  const tunnel = {id:2, entryHostId:1, clientEntryAddress:"alternate.example.net"};
  const api = entryResolvers([host],[],[tunnel]);
  assert.equal(api.getRuleEntries({tunnelId:2})[0].value,"alternate.example.net");
  assert.equal(api.getRuleEntries({tunnelId:2, clientEntryAddress:"rule.example.net"})[0].value,"rule.example.net");
  assert.equal(api.getRuleEntries({hostId:1, clientEntryAddress:null})[0].value,"public.example.net");
});

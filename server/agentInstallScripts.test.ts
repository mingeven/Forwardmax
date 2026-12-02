import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import test from "node:test";

import { generateInstallScript } from "./agentInstallScripts";
import { hardenManagedServiceUnit } from "./agentActionCommands";

function scriptSection(script: string, start: string, end: string) {
  const startIndex = script.indexOf(start);
  const endIndex = script.indexOf(end, startIndex + start.length);
  assert.notEqual(startIndex, -1, `missing script section start: ${start}`);
  assert.notEqual(endIndex, -1, `missing script section end: ${end}`);
  return script.slice(startIndex, endIndex);
}

test("Mimic install choice prompts only when needed and reaches the child installer", t => {
  const bash = ["bash", "C:/Program Files/Git/bin/bash.exe"].find(candidate =>
    spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0);
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-mimic-choice-"));
  const generated = generateInstallScript("https://panel.example.com");
  const helpers = scriptSection(generated, "install_mimic_optional() {", "panel_asset_url() {")
    .replace(/(<<'FWX_MIMIC_ASSET'\n)[\s\S]*?(\nFWX_MIMIC_ASSET)/, '$1printf "%s\\n" "$FORWARDX_INSTALL_MIMIC" > "$TEST_RESULT"$2')
    .replaceAll("-r /dev/tty", '-r "$MOCK_TTY"')
    .replaceAll("exec 3<>/dev/tty", 'exec 3< "$MOCK_TTY"')
    .replaceAll(">&3", ">/dev/null");
  const terminal = path.join(directory, "tty"), resultFile = path.join(directory, "result");
  const run = (choice: string, answer: string | null) => {
    fs.rmSync(resultFile, { force: true });
    if (answer === null) fs.rmSync(terminal, { force: true });
    else fs.writeFileSync(terminal, `${answer}\n`);
    return spawnSync(bash!, ["-s"], {
      input: `set -eu
${helpers}
mimic_target_ready() { return 1; }
mimic_loaded() { return 1; }
github_url() { printf '%s' "$1"; }
curl() {
  local output=''
  while [ "$#" -gt 0 ]; do
    if [ "$1" = -o ]; then output="$2"; shift 2; else shift; fi
  done
  printf '%s\\n' 'printf "%s\\n" "$FORWARDX_INSTALL_MIMIC" > "$TEST_RESULT"' > "$output"
}
prompt_install_mimic
`, encoding: "utf8", timeout: 15000,
      env: { ...process.env, MSYS_NO_PATHCONV: "1", FORWARDX_INSTALL_MIMIC: choice,
        MOCK_TTY: terminal.replace(/\\/g, "/"), TEST_RESULT: resultFile.replace(/\\/g, "/"),
        PANEL_URL: "https://panel.example.com", AGENT_TOKEN: "test", FORWARDX_MIMIC_VERSION: "0.7.1", GITHUB_ACCELERATOR_ENABLED: "false", GITHUB_ACCELERATOR_URL: "",
        FORWARDX_CURL_CONNECT_TIMEOUT: "15", FORWARDX_CURL_LOW_SPEED_LIMIT: "1024", FORWARDX_CURL_ASSET_LOW_SPEED_TIME: "60" },
    });
  };
  try {
    for (const [choice, answer, shouldInstall] of [
      ["yes", null, true], ["no", "Y", false], ["ask", "Y", true], ["ask", "", false], ["ask", null, false],
    ] as const) {
      const result = run(choice, answer);
      assert.equal(result.status, 0, `${choice}/${answer}: ${result.stderr}`);
      assert.equal(fs.existsSync(resultFile), shouldInstall, `${choice}/${answer}`);
      if (shouldInstall) assert.equal(fs.readFileSync(resultFile, "utf8").trim(), "yes", "source-build child must inherit approval even after interactive confirmation");
      if (choice !== "ask") assert.doesNotMatch(result.stdout, /默认不安装/);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("repeated installation and upgrades preserve the registered identity", () => {
  const script = generateInstallScript("https://panel.example.com");
  const install = scriptSection(script, "do_install() {", "do_upgrade() {");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");
  assert.doesNotMatch(install, /rm -f "\$CONFIG_DIR\/installation\.json"/);
  assert.match(install, /read_config_value panelUrl/);
  assert.match(install, /read_config_value token/);
  assert.match(install, /systemctl is-active --quiet/);
  assert.doesNotMatch(upgrade, /rm -f "\$CONFIG_DIR\/installation\.json"/);
});

test("install and upgrade check forwarding without writing host-wide settings", () => {
  const script = generateInstallScript("https://panel.example.com");
  const packages = scriptSection(script, "install_conntrack_optional() {", "report_kernel_forwarding() {");
  assert.match(packages, /apt-get install -y -qq conntrack/);
  for (const manager of ["dnf", "yum", "zypper", "apk", "pacman"]) {
    assert.match(packages, new RegExp(`${manager}[^\\n]*conntrack-tools`));
  }
  assert.match(packages, /APK SOCKS downloads are unsupported; not downloading conntrack directly/);
  const deps = scriptSection(script, "install_deps() {", "install_realm() {");
  assert.doesNotMatch(deps, /conntrack|ipset/);
  const install = scriptSection(script, "do_install() {", "do_upgrade() {");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");
  for (const operation of [install, upgrade]) {
    assert.match(operation, /check_agent_platform/);
    assert.match(operation, /report_kernel_forwarding/);
  }
  const report = scriptSection(script, "report_kernel_forwarding() {", "install_deps() {");
  assert.match(report, /sysctl -n net\.ipv4\.ip_forward/);
  assert.match(report, /sysctl -n net\.netfilter\.nf_conntrack_acct/);
  assert.doesNotMatch(install + upgrade + report, /sysctl -w|\/etc\/sysctl\.conf|net\.ipv6\.conf\.all\.forwarding|modprobe nf_conntrack/);
});

test("APT installs missing required packages using IPv4 without upgrading existing packages", t => {
  const bash = ["bash", "C:/Program Files/Git/bin/bash.exe"].find(candidate =>
    spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0);
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const generated = generateInstallScript("https://panel.example.com");
  const helper = scriptSection(generated, "install_deps() {", "install_realm() {")
    .replace("[ -s /etc/ssl/certs/ca-certificates.crt ]", "true");
  const run = (missing: string, fail: string) => spawnSync(bash, ["-e", "-s"], {
    input: `command() {
      case " $MISSING " in *" $2 "*) return 1 ;; *) return 0 ;; esac
    }
    apt-get() {
      printf 'apt %s\\n' "$*"
      if [[ "$*" == *"$FAIL"* ]]; then return 1; fi
    }
    ${helper}
    install_deps
    `,
    encoding: "utf8", timeout: 10000,
    env: { ...process.env, MISSING: missing, FAIL: fail },
  });
  let result = run("", "-never-match-");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");

  result = run("jq ip socat", "socat");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^apt -o Acquire::ForceIPv4=true update -qq$/m);
  assert.match(result.stdout, /^apt -o Acquire::ForceIPv4=true install -y -qq --no-install-recommends --no-upgrade jq$/m);
  assert.doesNotMatch(result.stdout, /socat|iproute2|systemd|sources\.list/);

  result = run("jq ip", "jq");
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /iproute2/);
});

test("Agent uninstall removes pre-DNAT limit hooks with full selectors before deleting counter chains", () => {
  const script = generateInstallScript("https://panel.example.com");
  assert.match(script, /for BASE in PREROUTING OUTPUT; do/);
  assert.match(script, /grep -E -- "-j FWX_PD_\[0-9a-f\]\{20\}\$"/);
  assert.match(script, /FWX_P\[DC\]_\[0-9a-f\]\{20\}/);
  assert.match(script, /\$BIN -w 5 -t mangle \$RULE/);
  const flush = script.indexOf('for CH in $LIMIT_CHAINS; do $BIN -w 5 -t mangle -F');
  const remove = script.indexOf('for CH in $LIMIT_CHAINS; do $BIN -w 5 -t mangle -X');
  assert.ok(flush > 0 && remove > flush);
  const uninstall = scriptSection(script, "do_uninstall() {", "install_conntrack_optional() {");
  assert.doesNotMatch(uninstall, /-t nat|MASQUERADE/);
  const bootstrap = fs.readFileSync("scripts/install-agent.sh", "utf8");
  assert.doesNotMatch(bootstrap, /pgrep -f "\[r\]ealm|pgrep -f "\[s\]ocat/);

});

test("panel GitHub accelerator settings reach the Mimic installer", () => {
  const script = generateInstallScript("https://panel.example.com", {
    githubAcceleratorEnabled: true,
    githubAcceleratorUrl: "https://proxy.example.com/",
  });

  assert.match(script, /GITHUB_ACCELERATOR_DEFAULT_ENABLED="true"/);
  assert.match(script, /GITHUB_ACCELERATOR_DEFAULT_URL='https:\/\/proxy\.example\.com'/);
  assert.match(
    script,
    /GITHUB_ACCELERATOR_ENABLED="\$GITHUB_ACCELERATOR_ENABLED" GITHUB_ACCELERATOR_URL="\$GITHUB_ACCELERATOR_URL" FORWARDX_MIMIC_VERSION=/,
  );
});

test("GitHub entry script preserves panel defaults unless explicitly overridden", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-agent.sh"), "utf8");

  assert.match(script, /GITHUB_ACCELERATOR_URL="\$\{GITHUB_ACCELERATOR_URL:-\}"/);
  assert.match(script, /GITHUB_ACCELERATOR_ENABLED="\$\{GITHUB_ACCELERATOR_ENABLED:-\}"/);
  assert.doesNotMatch(script, /GITHUB_ACCELERATOR_ENABLED="\$\{GITHUB_ACCELERATOR_ENABLED:-false\}"/);
});

test("Mimic installer applies the configured accelerator to upstream downloads", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  // Accelerator URL is prepended to every GitHub asset download
  assert.match(script, /url="\$\{GITHUB_ACCELERATOR_URL\}\/\$\{raw_url\}"/);
  // Mirror list combines accelerator with default mirrors
  assert.match(script, /printf '%s\/,%s\\n' "\$GITHUB_ACCELERATOR_URL" "\$mirrors"/);
  // Downloads come directly from hack3ric/mimic releases (no wg-mimic-fabric wrapper)
  assert.match(script, /MIMIC_REPO="hack3ric\/mimic"/);
  assert.doesNotMatch(script, /wg-mimic-fabric/);
  assert.doesNotMatch(script, /WMF_REPO|WMF_REF|WMF_GITHUB_MIRRORS/);
});

test("Agent services avoid duplicate logs and disable core dumps", () => {
  const script = generateInstallScript("https://panel.example.com");

  assert.match(script, /LimitCORE=0/);
  assert.match(script, /StandardOutput=null/);
  assert.match(script, /LogRateLimitBurst=200/);
  assert.match(script, /output_log="\/dev\/null"/);
  assert.match(script, /error_log="\/var\/log\/forwardx-agent\/\$SERVICE_NAME-stderr\.log"/);
  assert.match(script, /ulimit -c 0 2>\/dev\/null \|\| true; exec \$GO_AGENT_BIN/);
  assert.doesNotMatch(script, /output_log="\/var\/log\/forwardx-agent\/\$SERVICE_NAME\.log"/);
});

test("Agent installer uses one service-start function for all supported init systems", () => {
  const script = generateInstallScript("https://panel.example.com");
  assert.doesNotMatch(script, /start_agent_service_systemd_unused/);
  assert.equal((script.match(/^start_agent_service\(\) \{/gm) || []).length, 1);
  const start = scriptSection(script, "start_agent_service() {", "remove_service_by_name() {");
  assert.match(start, /systemctl restart/);
  assert.match(start, /systemctl is-active --quiet/);
  assert.match(start, /rc-service "\$SERVICE_NAME" restart/);
  assert.match(start, /"\/etc\/init\.d\/\$SERVICE_NAME" restart/);
});

test("Agent install and upgrade do not install or modify host time synchronization", () => {
  const script = generateInstallScript("https://panel.example.com");

  assert.doesNotMatch(script, /\btime-sync\.target\b/);
  assert.doesNotMatch(script, /\bsync_system_time\b/);
  assert.doesNotMatch(script, /\b(?:chrony|chronyd|chronyc|systemd-timesyncd|timedatectl|ntpd)\b/);
  assert.doesNotMatch(script, /\bdate\s+-s\b/);
});

test("Agent upgrade atomically normalizes config before replacing and restarting the service", () => {
  const script = generateInstallScript("https://panel.example.com");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");

  const runtimeIndex = upgrade.indexOf("if ! install_runtime; then");
  const configIndex = upgrade.indexOf("if ! normalize_upgrade_agent_config || ! fwx_agent_proxy_save; then");
  const replaceIndex = upgrade.indexOf('mv -f "$AGENT_CANDIDATE" "$GO_AGENT_BIN"');
  const serviceIndex = upgrade.indexOf("! write_agent_service");
  const restartIndex = upgrade.indexOf("! start_agent_service");
  const registerIndex = upgrade.indexOf("! register_agent_once; then");

  assert.ok(runtimeIndex >= 0, "upgrade must finish runtime dependencies before config normalization");
  assert.ok(configIndex > runtimeIndex, "config normalization must follow dependency installation");
  assert.ok(replaceIndex > configIndex, "staged Agent must be installed after runtime and config validation");
  assert.ok(serviceIndex > replaceIndex, "service definition must be replaced after the binary is installed");
  assert.ok(restartIndex > serviceIndex, "service restart must follow service definition replacement");
  assert.ok(registerIndex > restartIndex, "upgrade must re-register after the new service is running");
  assert.doesNotMatch(upgrade, /\n\s*migrate_legacy_config\s*\n/);
});

test("failed GOST runtime upgrade leaves the installed Agent and FXP in place", t => {
  const bash = ["bash", "C:/Program Files/Git/bin/bash.exe"].find(candidate =>
    spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0);
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-stage-agent-"));
  try {
    const goAgent = path.join(directory, "agent");
    const fxp = path.join(directory, "fxp");
    fs.writeFileSync(goAgent, "old agent");
    fs.writeFileSync(fxp, "old FXP");
    const upgrade = scriptSection(generateInstallScript("https://panel.example.com"), "do_upgrade() {", "# ============ 入口 ============");
    const result = spawnSync(bash, ["-e", "-s"], {
      input: `id() { echo 0; }
        check_agent_platform() { :; }
        read_config_value() { echo fixture; }
        install_deps() { :; }
        report_kernel_forwarding() { :; }
        detect_arch() { echo amd64; }
        download_release_binary() { printf 'new binary' > "$2"; }
        install_runtime() { return 1; }
        save_agent_upgrade() { return 0; }
        ${upgrade}
        do_upgrade`,
      encoding: "utf8", timeout: 10000,
      env: { ...process.env, TOKEN: "", RELEASE_VERSION: "2.3.305", PANEL_URL: "https://panel.example.com",
        CONFIG_DIR: path.join(directory, "config").replace(/\\/g, "/"),
        GO_AGENT_BIN: goAgent.replace(/\\/g, "/"), FXP_BIN: fxp.replace(/\\/g, "/") },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /gost runtime 安装失败，保留现有 Agent/);
    assert.equal(fs.readFileSync(goAgent, "utf8"), "old agent");
    assert.equal(fs.readFileSync(fxp, "utf8"), "old FXP");
    assert.deepEqual(fs.readdirSync(directory).sort(), ["agent", "config", "fxp"]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("Agent binary downloads fail when the downloaded file cannot be installed", () => {
  const script = generateInstallScript("https://panel.example.com");
  const downloader = scriptSection(script, "download_panel_binary() {", "download_release_binary() {");

  assert.match(script, /elf_binary_healthy\(\)/);
  assert.match(script, /file -b "\$BIN"/);
  assert.match(script, /MAGIC="\$\(od -An -tx1 -N4/);
  assert.match(script, /MACHINE="\$\(od -An -tx1 -j18 -N2/);
  assert.match(downloader, /sha256sum -c --status/);
  assert.match(downloader, /curl -4fsS/);
  assert.match(downloader, /elf_binary_healthy "\$TMP_FILE"/);
  assert.match(downloader, /不是当前主机可执行的 ELF 二进制/);
  assert.match(downloader, /TMP_FILE=\"\" STATUS_FILE=\"\"/);
  assert.match(downloader, /mktemp "\$\{DST\}\.tmp\.XXXXXX"/);
  assert.match(downloader, /if ! chmod 0755 "\$TMP_FILE" \|\| ! mv -f "\$TMP_FILE" "\$DST"; then/);
  assert.doesNotMatch(downloader, /install -m 0755 "\$\{DST\}\.tmp" "\$DST"/);
  assert.match(downloader, /echo "\[警告\] \$LABEL 安装失败: \$DST"/);
  assert.match(downloader, /return 1/);
});

test("iperf3 is optional and cannot abort Agent installation", () => {
  const script = generateInstallScript("https://panel.example.com");
  const start = script.indexOf("install_deps() {");
  const end = script.indexOf("install_realm() {", start);
  assert.ok(start >= 0 && end > start, "missing dependency installation section");
  const deps = script.slice(start, end);

  assert.doesNotMatch(deps, /iperf3|nginx|realm|socat|iptables/);
});

test("Agent upgrade config normalization preserves unknown fields and applies migration state", () => {
  const script = generateInstallScript("https://panel.example.com", {
    migrationFallbackPanelUrl: "https://old-panel.example.com",
    panelMigrationId: "migration-1",
    panelMigrationStartedAt: 123456,
  });
  const normalizer = scriptSection(script, "normalize_upgrade_agent_config() {", "migrate_legacy_config() {");

  assert.match(normalizer, /SOURCE="\$CONFIG_DIR\/config\.json"/);
  assert.match(normalizer, /SOURCE="\$LEGACY_CONFIG_DIR\/config\.json"/);
  assert.match(normalizer, /mktemp "\$CONFIG_DIR\/config\.json\.tmp\.XXXXXX"/);
  assert.match(normalizer, /if ! jq -e /);
  assert.match(normalizer, /if ! jq -n -e /);
  assert.match(normalizer, /\.panelUrl = \$panelUrl \| \.token = \$token \| \.interval = 30/);
  assert.match(normalizer, /\.migrationFallbackPanelUrl = \$fallback/);
  assert.match(normalizer, /del\(\.migrationFallbackPanelUrl, \.panelMigrationId, \.panelMigrationStartedAt\)/);
  assert.doesNotMatch(normalizer, /\{\s*panelUrl\s*:/);
  assert.match(normalizer, /if ! chmod 600 "\$TMP"; then/);
  assert.match(normalizer, /if ! mv -f "\$TMP" "\$CONFIG_DIR\/config\.json"; then/);
});

test("agent install and upgrade cannot succeed without the panel's pinned FXP", () => {
  const script = generateInstallScript("https://panel.example.com");
  const install = scriptSection(script, "install_go_agent() {", "register_agent_once() {");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");
  const stagedDownload = upgrade.indexOf('"$FXP_CANDIDATE" "ForwardX FXP"');
  assert.match(install, /download_release_binary "forwardx-fxp-linux-\$\{GO_ARCH\}" "\$FXP_BIN" "ForwardX FXP" "0"; then\n.*安装中止.*\n    return 1/);
  assert.ok(stagedDownload >= 0 && stagedDownload < upgrade.indexOf("save_agent_upgrade"));
  assert.match(upgrade, /"\$FXP_CANDIDATE" "ForwardX FXP" "0"; then\n.*\n.*升级中止.*\n    return 1/);
  assert.match(upgrade, /mv -f "\$FXP_CANDIDATE" "\$FXP_BIN"/);
});

test("gost runtime upgrades validate a same-directory candidate before replacement", () => {
  const script = generateInstallScript("https://panel.example.com");
  const panel = scriptSection(script, "install_runtime_from_panel() {", "install_runtime() {");
  const installer = scriptSection(script, "install_runtime() {", "install_go_agent() {");
  const commit = scriptSection(script, "commit_runtime_candidate() {", "nginx_self_check() {");

  assert.match(panel, /mktemp "\$\{RUNTIME_BIN\}\.candidate\.XXXXXX"/);
  assert.match(panel, /download_panel_binary "\$URL" "\$STAGED_RUNTIME" "Forwardmax runtime"/);
  assert.match(panel, /commit_runtime_candidate "\$STAGED_RUNTIME"/);
  assert.doesNotMatch(panel, /download_panel_binary "\$URL" "\$RUNTIME_BIN"/);


  assert.match(commit, /runtime_self_check "\$CANDIDATE"/);
  assert.match(commit, /mv -f "\$CANDIDATE" "\$RUNTIME_BIN"/);
  assert.doesNotMatch(installer, /rm -f "\$RUNTIME_BIN"/);
  assert.doesNotMatch(installer, /command -v gost|install -m 0755 "\$BIN"/);
});

test("realm installer validates a staged candidate before replacing the existing binary", () => {
  const script = generateInstallScript("https://panel.example.com");
  const download = scriptSection(script, "install_realm_from_url() {", "is_github_accelerator_enabled() {");
  const commit = scriptSection(script, "commit_realm_candidate() {", "install_realm_from_url() {");
  const installer = scriptSection(script, "install_realm() {", "runtime_self_check() {");

  assert.match(download, /mktemp "\$\{REALM_PATH\}\.candidate\.XXXXXX"/);
  assert.match(download, /install -m 0755 "\$REALM_BIN" "\$STAGED_REALM"/);
  assert.match(download, /commit_realm_candidate "\$STAGED_REALM"/);
  assert.doesNotMatch(download, /install -m 0755 "\$REALM_BIN" "\$REALM_PATH"/);
  assert.doesNotMatch(download, /rm -f "\$REALM_PATH"/);
  assert.match(commit, /realm_binary_healthy "\$CANDIDATE"/);
  assert.match(commit, /mv -f "\$CANDIDATE" "\$REALM_PATH"/);
  assert.match(script, /realm health check:/);
  assert.doesNotMatch(installer, /rm -f "\$REALM_PATH"/);
});

test("realm installer pins the compatible default and preserves an explicit override", () => {
  const script = generateInstallScript("https://panel.example.com");

  assert.match(script, /FORWARDX_REALM_VERSION="\$\{FORWARDX_REALM_VERSION:-2\.9\.4\}"/);
  assert.match(script, /FORWARDX_REALM_VERSION_EXPLICIT=/);
  assert.match(script, /local VERSION="\$\{FORWARDX_REALM_VERSION:-2\.9\.4\}" LATEST_VERSION/);
  assert.match(script, /printf "%s\\n" "v\$\{VERSION#v\}"/);
  assert.match(script, /glibc2\.28 compatibility/);
  assert.match(script, /realm-\$\{REALM_ARCH\}-glibc2\.28\.tar\.gz/);
  assert.match(script, /default target applies to new installs/);
});

test("GitHub Agent entry script forwards the Realm version override", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-agent.sh"), "utf8").replace(/\r\n/g, "\n");

  assert.match(script, /FORWARDX_REALM_VERSION="\$\{FORWARDX_REALM_VERSION:-2\.9\.4\}"/);
  assert.match(script, /FORWARDX_REALM_VERSION_EXPLICIT="false"/);
  assert.match(script, /FORWARDX_REALM_VERSION="\$FORWARDX_REALM_VERSION" \\\n\s+bash "\$tmp_script"/);
  assert.match(script, /FORWARDX_REALM_VERSION_EXPLICIT="\$FORWARDX_REALM_VERSION_EXPLICIT" \\\n\s+FORWARDX_REALM_VERSION=/);
});

test("nginx installer validates a staged candidate and preserves the existing runtime on failure", () => {
  const script = generateInstallScript("https://panel.example.com");
  const nginx = scriptSection(script, "install_nginx_runtime() {", "install_runtime_from_panel() {");
  const commit = scriptSection(script, "commit_nginx_candidate() {", "install_nginx_runtime() {");

  assert.match(nginx, /mktemp "\$\{NGINX_BIN\}\.candidate\.XXXXXX"/);
  assert.match(nginx, /install -m 0755 "\$BIN" "\$STAGED_NGINX"/);
  assert.match(nginx, /commit_nginx_candidate "\$STAGED_NGINX"/);
  assert.doesNotMatch(nginx, /install -m 0755 "\$BIN" "\$NGINX_BIN"/);
  assert.doesNotMatch(nginx, /rm -f "\$NGINX_BIN"/);
  assert.match(commit, /nginx_self_check "\$CANDIDATE"/);
  assert.match(commit, /mv -f "\$CANDIDATE" "\$NGINX_BIN"/);
});

test("Agent installation leaves optional Nginx to explicit tools installation", () => {
  const script = generateInstallScript("https://panel.example.com");
  assert.doesNotMatch(script, /FORWARDX_INSTALL_NGINX/);
  for (const section of [
    scriptSection(script, "do_install() {", "do_upgrade() {"),
    scriptSection(script, "do_upgrade() {", "# ============ 入口 ============"),
  ]) {
    assert.doesNotMatch(section, /ensure_nginx_runtime \|\| echo/);
    assert.doesNotMatch(section, /remove_service_by_name "\$NGINX_SERVICE_NAME"|rm -f "\$NGINX_BIN"|rm -rf \/etc\/forwardx\/nginx/);
  }
  const route = fs.readFileSync(new URL("./agentRoutes.ts", import.meta.url), "utf8");
  assert.doesNotMatch(route, /installNginx|isNginxForwardProtocolEnabled/);
});

test("Managed systemd units receive bounded logging defaults idempotently", () => {
  const unit = [
    "[Unit]",
    "Description=ForwardX runtime",
    "",
    "[Service]",
    "Type=simple",
    "ExecStart=/usr/local/bin/forwardx-runtime -C /etc/forwardx/runtime/gost.json",
    "Restart=always",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");

  const hardened = hardenManagedServiceUnit(unit);
  assert.match(hardened, /LimitCORE=0/);
  assert.match(hardened, /LogRateLimitIntervalSec=30s/);
  assert.match(hardened, /LogRateLimitBurst=200/);
  assert.equal(hardenManagedServiceUnit(hardened), hardened);
});

test("Mimic installer provisions the NIC offload management dependency", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  assert.match(script, /ensure_ethtool\(\)/);
  assert.match(script, /apt-get install -y ethtool/);
  assert.match(script, /ensure_ethtool \|\| log/);
});

test("Mimic installer uses codename-prefixed release assets", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  assert.match(script, /detect_deb_codenames\(\)/);
  assert.match(script, /\$\{codename\}_mimic_\$\{TARGET_VERSION\}-1_\$\{arch\}\.deb/);
  assert.match(script, /\$\{codename\}_mimic-dkms_\$\{TARGET_VERSION\}-1_\$\{arch\}\.deb/);
  assert.match(script, /check_kernel_build_requirements/);
  assert.match(script, /bpftool_bin="\$\(type -P bpftool/);
  assert.match(script, /CHECKSUM_HACK=kprobe/);
  assert.doesNotMatch(script, /matching vmlinux BTF is unavailable[\s\S]*return 1/);
});

test("Mimic source fallback installs a privileged service with stale-hook cleanup", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  assert.match(script, /ExecStartPre=-\$\{modprobe_bin\} -r mimic/);
  assert.match(script, /ExecStartPre=-\$\{ip_bin\} link set dev %i xdp off/);
  assert.match(script, /ExecStartPre=-\$\{sh_bin\} -c 'idx=/);
  assert.match(script, /CapabilityBoundingSet=.*CAP_BPF/);
  assert.match(script, /forwardx-bpf\.conf/);
  assert.doesNotMatch(script, /User=mimic/);
  assert.doesNotMatch(script, /Group=mimic/);
});

test("Agent release always builds the published FXP assets from Go", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/build-agent-release.sh"), "utf8");

  assert.match(script, /build_fxp amd64 forwardx-fxp-linux-amd64/);
  assert.match(script, /build_fxp arm64 forwardx-fxp-linux-arm64/);
  assert.match(script, /CGO_ENABLED=0 GOOS=linux GOARCH="\$goarch"/);
  assert.doesNotMatch(script, /FXP_IMPLEMENTATION|forwardx-fxp-rust|cargo|cross build/);
});

test("an invalid panel asset digest preserves the installed Agent file", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardmax-digest-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const destination = path.join(directory, "agent");
  fs.writeFileSync(destination, "existing agent");
  const script = generateInstallScript("https://panel.example.com");
  const helpers = scriptSection(script, "download_panel_binary() {", "download_release_binary() {");
  const result = spawnSync("bash", ["-es"], {
    env: { ...process.env, DESTINATION: destination },
    input: `FORWARDX_CURL_CONNECT_TIMEOUT=3
FORWARDX_CURL_LOW_SPEED_LIMIT=1
FORWARDX_CURL_ASSET_LOW_SPEED_TIME=3
${helpers}
curl() {
  for arg in "$@"; do
    if [[ "$arg" == *.sha256 ]]; then
      printf '%064d\\n' 0
      return 0
    fi
  done
  printf '%s' 'tampered payload' > "${"${@: -1}"}"
  printf 200
}
download_panel_binary "https://panel.example.com/test" "$DESTINATION" Agent
`, encoding: "utf8", timeout: 5000,
  });
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT") {
    t.skip("Bash unavailable");
    return;
  }
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /SHA-256 校验失败/);
  assert.equal(fs.readFileSync(destination, "utf8"), "existing agent");
  assert.deepEqual(fs.readdirSync(directory), ["agent"]);
});

test("Agent upgrade rollback restores previous files and verifies service startup", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardmax-agent-rollback-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = generateInstallScript("https://panel.example.com");
  const helpers = scriptSection(script, "save_agent_upgrade() {", "do_upgrade() {");
  const result = spawnSync("bash", ["-es"], {
    env: { ...process.env, TEST_DIR: directory },
    input: `${helpers}
agent_upgrade_paths() { printf '%s\\n' "$TEST_DIR/agent" "$TEST_DIR/installation.json"; }
is_systemd_host() { return 1; }
start_agent_service() { test "$(cat "$TEST_DIR/agent")" = original; }
printf original > "$TEST_DIR/agent"
mkdir "$TEST_DIR/backup"
save_agent_upgrade "$TEST_DIR/backup"
printf changed > "$TEST_DIR/agent"
printf 'temporary-id' > "$TEST_DIR/installation.json"
rollback_agent_upgrade "$TEST_DIR/backup" yes
`, encoding: "utf8", timeout: 5000,
  });
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT") {
    t.skip("Bash unavailable");
    return;
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(path.join(directory, "agent"), "utf8"), "original");
  assert.equal(fs.existsSync(path.join(directory, "installation.json")), false);
});

test("generated SysV service uses its own arguments and starts, reports and stops the Agent", t => {
  if (process.platform !== "linux") { t.skip("the SysV service runs on Linux"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardmax-sysv-"));
  const service = path.join(directory, "init.d", "forwardx-agent");
  const agent = path.join(directory, "agent");
  const env = { ...process.env, TEST_DIR: directory, SERVICE_NAME: "forwardx-agent",
    GO_AGENT_BIN: agent, CONFIG_DIR: directory };
  const invoke = (...args: string[]) => spawnSync("sh", [service, ...args], { env, encoding: "utf8", timeout: 5000 });
  t.after(() => {
    if (fs.existsSync(service)) invoke("stop");
    fs.rmSync(directory, { recursive: true, force: true });
  });
  fs.mkdirSync(path.dirname(service));
  fs.writeFileSync(agent, "#!/bin/sh\nexec sleep 45\n", { mode: 0o700 });
  const script = generateInstallScript("https://panel.example.com");
  const quote = scriptSection(script, "shell_quote() {", "is_systemd_host() {");
  const writeService = scriptSection(script, "write_agent_sysv_service() {", "write_agent_service() {")
    .replaceAll("/etc/init.d", "$TEST_DIR/init.d")
    .replaceAll("/run", "$TEST_DIR/run")
    .replaceAll("/var/log/forwardx-agent", "$TEST_DIR/log");
  const generated = spawnSync("bash", ["-eus", "--", "install"], {
    env, input: quote + writeService + "\nwrite_agent_sysv_service\n",
    encoding: "utf8", timeout: 5000,
  });
  assert.equal(generated.status, 0, generated.stderr);
  assert.match(fs.readFileSync(service, "utf8"), /Required-Start:\s+\$network/);
  const start = invoke("start");
  assert.equal(start.status, 0, start.stderr + start.stdout);
  assert.equal(invoke("status").status, 0);
  assert.equal(invoke("stop").status, 0);
  assert.equal(invoke("status").status, 1);
});

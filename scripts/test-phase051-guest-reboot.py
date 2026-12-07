#!/usr/bin/env python3
"""Boot real Ubuntu guests with the already-tested Forwardmax build."""
import contextlib
import json
import os
from pathlib import Path
import secrets
import socket
import socketserver
import subprocess
import sys
import threading
import time
import urllib.request

work, base, assets, evidence = map(Path, sys.argv[1:])
work, base, assets, evidence = (p.resolve() for p in (work, base, assets, evidence))
key = work / "ssh"
host_key = work / "host"
for path in (key, host_key):
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(path)], check=True)
hosts = work / "known_hosts"
guests = {"panel": (20251, 13000, 3000), "entry": (20252, 20125, 20125), "exit": (20253, 17920, 17920)}
with hosts.open("w") as lines:
    for port, _, _ in guests.values():
        public = host_key.with_suffix(".pub").read_text().split()
        lines.write(f"[127.0.0.1]:{port} {public[0]} {public[1]}\n")

def record(stage, **data):
    line = json.dumps({"stage": stage, **data}, ensure_ascii=False)
    with evidence.open("a") as f:
        f.write(line + "\n")
    print(line, flush=True)
    if port_engine_guest and stage in {"guest-reboot", "guest-port-before-reboot", "guest-port-after-panel-reboot",
            "guest-port-after-reboot", "guest-port-reboot", "guest-port-fail", "guest-result", "guest-gost-diagnostic"}:
        print("::notice title=Ubuntu guest qualification::" + line, flush=True)

check_stage = "setup"
port_engine_guest = os.environ.get("FORWARDMAX_PORT_ENGINES_GUEST") == "1"
engine_names = ["gost", "realm", "nftables", "iptables", "socat", "nginx"]

def report_failure(error_type, error, traceback):
    record("guest-result", result="failed", check=check_stage, error=error_type.__name__)
    print(f"::error title=Phase 05.1 guest check::{check_stage} ({error_type.__name__})", flush=True)
    sys.__excepthook__(error_type, error, traceback)

sys.excepthook = report_failure

def wait(check, limit=240):
    end = time.monotonic() + limit
    last = None
    while time.monotonic() < end:
        try:
            return check()
        except (AssertionError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
            last = error
            time.sleep(1)
    raise RuntimeError(f"guest condition timed out: {last}") from last

def remote(role, command, *, stdin=None, check=True, timeout=8):
    port = guests[role][0]
    return subprocess.run(["ssh", "-4", "-n" if stdin is None else "-T", "-i", str(key),
        "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3",
        "-o", f"UserKnownHostsFile={hosts}", "-o", "StrictHostKeyChecking=yes",
        "-p", str(port), "ubuntu@127.0.0.1", command],
        input=stdin, text=True, capture_output=True, timeout=timeout, check=check).stdout.strip()

def boot_id(role):
    value = remote(role, "cat /proc/sys/kernel/random/boot_id")
    assert len(value) == 36
    return value

def ready(role):
    unit = "phase051-panel.service" if role == "panel" else "forwardx-agent.service"
    state = remote(role, f"test -f /var/lib/phase051-ready && systemctl is-enabled {unit} && systemctl is-active {unit}")
    assert state.splitlines() == ["enabled", "active"]
    return boot_id(role)

def node_identity(role):
    return remote(role, "sudo sha256sum /etc/forwardx-agent/installation.json").split()[0]

def endpoint(role):
    return remote(role, "sudo find /run/forwardx-agent -name '*.sock' -print")

def assert_runtime(role):
    names = endpoint(role)
    expected = "/fxp-entry-group-v1-99.json.sock" if role == "entry" else "/fxp-exit-99-0-17920.json.sock"
    assert expected in names, f"missing {expected}; found {names or 'no sockets'}"

def wait_runtime(role):
    try:
        wait(lambda: assert_runtime(role), 50)
    except RuntimeError:
        diagnostics = remote(role, "sudo journalctl -b -u forwardx-agent --no-pager -o cat -n 16 "
            "--grep 'local runtime restore complete|local FXP runtime restore|fxp .*listening|fxp runtime missing'", check=False)
        record("guest-fxp-diagnostic", role=role, messages=diagnostics.splitlines())
        for line in diagnostics.splitlines():
            print(f"::notice title=Phase 05.1 guest {role}::{line[:360].replace('%', '%25')}", flush=True)
        raise

def reboot(role, healthy):
    before = ready(role)
    identity = None if role == "panel" else node_identity(role)
    remote(role, "sudo systemctl reboot", check=False)
    def changed():
        after = ready(role)
        assert before != after
        return after
    after = wait(changed)
    echo(healthy)
    if identity is not None:
        assert node_identity(role) == identity
        wait_runtime(role)
    record("guest-reboot", role=role, before=before, after=after, identityPreserved=identity is not None, healthyTCP=1)

class Echo(socketserver.BaseRequestHandler):
    def handle(self):
        while chunk := self.request.recv(4096):
            self.request.sendall(chunk)

def echo(sock):
    sock.sendall(b"phase051")
    assert sock.recv(8, socket.MSG_WAITALL) == b"phase051"

def connect(port):
    sock = socket.create_connection(("127.0.0.1", port), timeout=4)
    try:
        echo(sock)
    except BaseException:
        sock.close()
        raise
    return sock

cookie = ""
def rpc(route, body=None):
    global cookie
    req = urllib.request.Request("http://127.0.0.1:13000/api/trpc/" + route,
        None if body is None else json.dumps({"json": body}).encode(),
        {"content-type": "application/json", "cookie": cookie})
    with urllib.request.urlopen(req, timeout=5) as reply:
        if reply.headers.get("set-cookie"):
            cookie = reply.headers["set-cookie"].split(";")[0]
        return json.load(reply)["result"]["data"]["json"]

def lease():
    policy = {"leaseSeconds": 120, "rules": [{"id": 41}], "upstreams": {"lab": 3},
        "exits": [{"address": "10.0.2.2:17920", "limit": 3, "weight": 100, "upstream": "lab"}],
        "resilience": {"revision": int(time.time()*1000), "probeIntervalMs": 750, "probeTimeoutMs": 500,
            "recoverySamples": 2, "cooldownSeconds": 1, "rampSeconds": 1, "flapCount": 2,
            "flapWindowSeconds": 20, "flapHoldSeconds": 10, "autonomySeconds": 0, "autonomySlots": 1}}
    remote("entry", "sudo curl -fsS --unix-socket /run/forwardx-agent/fxp-entry-group-v1-99.json.sock "
        "-H 'Content-Type: application/json' --data-binary @- http://unit/tcp-exit-policy", stdin=json.dumps(policy))

def admission_state():
    return json.loads(remote("entry", "sudo curl -fsS --unix-socket /run/forwardx-agent/fxp-entry-group-v1-99.json.sock "
        "http://unit/tcp-exit-faults"))["state"]

def spawn(args, name, stack):
    log = stack.enter_context((work / (name + ".log")).open("wb"))
    proc = subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT)
    def stop():
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
    stack.callback(stop)

def startup(role, stack):
    port, forwarded, destination = guests[role]
    disk = work / (role + ".img")
    seed = work / (role + ".iso")
    cfg = work / (role + "-cloud.yaml")
    cfg.write_text("#cloud-config\n" + json.dumps({"hostname": "phase051-" + role,
        "ssh_authorized_keys": [key.with_suffix(".pub").read_text().strip()],
        "ssh_keys": {"ed25519_private": host_key.read_text(), "ed25519_public": host_key.with_suffix(".pub").read_text()},
        "runcmd": [["mkdir", "-p", "/mnt/phase051"], ["mount", "-o", "ro", "/dev/vdb", "/mnt/phase051"],
            ["bash", "/mnt/phase051/bootstrap.sh", role]]}))
    subprocess.run(["cloud-localds", str(seed), str(cfg)], check=True)
    subprocess.run(["qemu-img", "create", "-q", "-f", "qcow2", "-F", "qcow2", "-b", str(base), str(disk)], check=True)
    if role == "panel":
        subprocess.run(["qemu-img", "resize", "-q", str(disk), "5G"], check=True)
    forwards = f"hostfwd=tcp:127.0.0.1:{port}-:22,hostfwd=tcp:127.0.0.1:{forwarded}-:{destination}"
    if port_engine_guest and role == "entry":
        forwards += "".join(f",hostfwd=tcp:127.0.0.1:{20500 + i}-:{20500 + i}" for i in range(len(engine_names)))
    spawn(["qemu-system-x86_64", "-accel", "kvm" if os.access("/dev/kvm", os.R_OK | os.W_OK) else "tcg",
        "-m", "1536" if role == "panel" else "768", "-smp", "2", "-display", "none", "-monitor", "none", "-serial", "stdio",
        "-drive", f"file={disk},if=virtio,format=qcow2",
        "-drive", f"file={assets},if=virtio,format=raw,readonly=on", "-cdrom", str(seed),
        "-nic", f"user,model=virtio-net-pci,ipv6=off,{forwards}"],
        role + "-serial", stack)

def qualify_port_engine_boot(admin):
    global check_stage
    check_stage = "install-disposable-guest-tools"
    try:
        remote("entry", "(mountpoint -q /mnt/phase051 || sudo mount -o ro /dev/vdb /mnt/phase051) "
               "&& sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::ForceIPv4=true update --error-on=any "
               "&& sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::ForceIPv4=true install -y --no-install-recommends "
               "nginx libnginx-mod-stream socat iptables nftables iproute2 procps "
               "&& sudo bash /mnt/phase051/port-engines-network.sh", timeout=360)
    except subprocess.CalledProcessError as error:
        detail = (error.stderr or error.stdout or "").splitlines()[-4:]
        message = " | ".join(detail)[:700]
        record("guest-tools-failed", message=message)
        print("::error title=Ubuntu guest provisioning::" + message.replace("%", "%25"), flush=True)
        raise
    check_stage = "authenticated-guest-enrollment"
    discovery = rpc("agentTokens.configureDiscovery", {"enabled": True})
    payload = {"registrationId": secrets.token_hex(32), "hostname": "six-engine-guest"}
    request = urllib.request.Request("http://127.0.0.1:13000/api/agent/discover", json.dumps(payload).encode(),
        {"content-type": "application/json", "authorization": "Bearer " + discovery["key"]})
    with urllib.request.urlopen(request, timeout=8) as response:
        token = json.load(response)["token"]
    rpc("agentTokens.configureDiscovery", {"enabled": False})
    remote("entry", "sudo install -m 0600 /dev/stdin /etc/forwardx-agent/config.json "
           "&& sudo systemctl restart forwardx-agent", stdin=json.dumps({"panelUrl": "http://10.0.2.2:13000", "token": token}))
    def registered():
        host = next((item for item in rpc("hosts.list") if item["name"] == "six-engine-guest" and item["isOnline"]), None)
        assert host, "authenticated guest Agent is offline"
        return host
    host = wait(registered, 50)
    rpc("hosts.update", {"id": host["id"], "entryIp": "10.0.2.15"})
    rpc("system.updateSettings", {"forwardProtocols": {"nginx": True}})
    failures = []

    def failed(tool, stage, error):
        failures.append((tool, stage))
        record("guest-port-fail", check=stage, tool=tool, error=type(error).__name__, message=str(error)[:180])

    def gost_state():
        return dict(line.split("=", 1) for line in remote("entry",
            "sudo systemctl show forwardx-runtime.service -p InvocationID -p MainPID -p NRestarts -p ActiveState",
            check=False).splitlines() if "=" in line)

    def gost_diagnostic(stage, baseline):
        logs = remote("entry",
            "sudo journalctl -b -u forwardx-agent -u forwardx-runtime --no-pager -o short-monotonic "
            "| grep -E 'gost runtime (bootstrap|non-additive|scoped)|Stopping ForwardX|Started ForwardX|incremental sync' "
            "| tail -12", check=False)
        record("guest-gost-diagnostic", check=stage, initial=baseline, current=gost_state(), journal=logs.splitlines())

    check_stage = "provision-six-engine-guest-rules"
    held_gost = None
    active = contextlib.ExitStack()
    stack.callback(active.close)
    for i, tool in enumerate(engine_names):
        group = rpc("forwardGroups.create", {"name": "Boot " + tool, "groupMode": "port", "groupType": "host",
            "protocol": "tcp", "forwardType": tool, "members": [{"memberType": "host", "hostId": host["id"]}]})
        rule = rpc("rules.create", {"name": "Boot " + tool, "forwardGroupId": group["id"], "protocol": "tcp",
            "sourcePort": 20500 + i, "targetIp": "10.231.72.2", "targetPort": 31129})
        assert rule["id"] > 0
        if i == 0:
            held_gost = active.enter_context(wait(lambda: connect(20500), 50))
            baseline = gost_state()
        elif held_gost is not None:
            try:
                echo(held_gost)
            except (OSError, AssertionError) as error:
                failed("gost", "while-provisioning-" + tool, error)
                gost_diagnostic("while-provisioning-" + tool, baseline)
                held_gost = None

    def verify_rules(stage):
        reachable = []
        for i, tool in enumerate(engine_names):
            try:
                wait(lambda: connect(20500 + i).close(), 50)
                reachable.append(tool)
                record(stage, tool=tool, port=20500 + i, authenticatedHost=host["id"])
            except RuntimeError as error:
                failed(tool, stage, error)
        return reachable

    check_stage = "six-engine-initial-forwarding"
    verify_rules("guest-port-before-reboot")
    check_stage = "six-engine-panel-guest-reboot"
    with contextlib.ExitStack() as active:
        streams = {}
        for i, tool in enumerate(engine_names):
            try:
                if tool == "gost" and held_gost is not None:
                    echo(held_gost)
                    streams[tool] = held_gost
                else:
                    streams[tool] = active.enter_context(connect(20500 + i))
            except (OSError, AssertionError) as error:
                failed(tool, "before-panel-reboot", error)
                if tool == "gost":
                    gost_diagnostic("before-panel-reboot", baseline)

        before = ready("panel")
        remote("panel", "sudo systemctl reboot", check=False)
        def panel_booted():
            after = ready("panel")
            assert before != after
            return after
        after = wait(panel_booted, 240)
        for tool, stream in streams.items():
            try:
                echo(stream)
                record("guest-port-after-panel-reboot", tool=tool, before=before, after=after)
            except (OSError, AssertionError) as error:
                failed(tool, "after-panel-reboot", error)
        gost_diagnostic("after-panel-reboot", baseline)

    check_stage = "six-engine-real-guest-reboot"
    before = boot_id("entry")
    remote("entry", "sudo systemctl reboot", check=False)
    def new_boot():
        after = ready("entry")
        assert before != after
        return after
    after = wait(new_boot, 240)
    recovered = verify_rules("guest-port-after-reboot")
    wait(lambda: rpc("setup.status"))
    rpc("auth.login", admin)
    assert wait(registered, 30)["id"] == host["id"]
    record("guest-port-reboot", before=before, after=after, identityPreserved=True, tools=recovered)
    assert not failures, f"Guest direct-port failures: {failures}"

with contextlib.ExitStack() as stack:
    roles = ("panel", "entry") if port_engine_guest else tuple(guests)
    if not port_engine_guest:
        sink = stack.enter_context(socketserver.ThreadingTCPServer(("127.0.0.1", 31129), Echo))
        sink.daemon_threads = True
        threading.Thread(target=sink.serve_forever, daemon=True).start()
        stack.callback(sink.shutdown)
        fxp = work / "forwardx-fxp"
        for role, config in {
            "healthy-exit": {"role":"exit","tunnelId":98,"key":"healthy-fixture","protocol":"tcp","listenHost":"127.0.0.1","listenPort":17728},
            "healthy-entry": {"role":"entry","tunnelId":98,"ruleId":40,"key":"healthy-fixture","protocol":"tcp","listenHost":"127.0.0.1","listenPort":20128,
                "exitHost":"127.0.0.1","exitPort":17728,"targetIp":"127.0.0.1","targetPort":31129},
        }.items():
            config_path = work / (role + ".json")
            config_path.write_text(json.dumps(config))
            spawn([str(fxp), "-config", str(config_path)], role, stack)
        healthy = stack.enter_context(wait(lambda: connect(20128), 20))
    for role in roles:
        check_stage = "start-" + role
        startup(role, stack)
    for role in roles:
        check_stage = "ready-" + role
        record("guest-start", role=role, bootId=wait(lambda: ready(role), 400))
    if not port_engine_guest:
        for role in ("entry", "exit"):
            check_stage = "initial-fxp-" + role
            wait_runtime(role)
        check_stage = "initial-forwarding"
        wait(lambda: connect(20125).close())
    check_stage = "initialize-panel"
    status = wait(lambda: rpc("setup.status"))
    if not status["databaseConfigured"]:
        rpc("setup.saveDatabase", {"type":"sqlite", "sqlite":{"path":"/var/lib/phase051/forwardx.db"}})
    admin = {"username":"phase051@example.test","password":secrets.token_hex(22)}
    rpc("setup.createAdmin", {"email": admin["username"], "password": admin["password"], "name": "Phase 05.1"})
    rpc("auth.login", admin)
    if port_engine_guest:
        qualify_port_engine_boot(admin)
    else:
        upstream = {"id":1, "name":"guest-test", "hosts":[3,4], "uploadMbps":900, "downloadMbps":900}
        rpc("smartBalancing.save", {"mode":"off", "capacity":{"upstreams":[upstream]}})
        check_stage = "reboot-panel"
        reboot("panel", healthy)
        check_stage = "panel-capacity-and-admin"
        assert wait(lambda: rpc("setup.status"))["hasAdmin"]
        rpc("auth.login", admin)
        assert rpc("smartBalancing.config")["capacity"]["upstreams"] == [upstream]
        record("guest-panel-state", administrator=True, capacityMatches=True)

        check_stage = "activate-entry-policy"
        lease()
        wait(lambda: connect(20125).close())
        check_stage = "reboot-entry"
        reboot("entry", healthy)
        check_stage = "cold-entry-fence"
        assert admission_state() == "expired"
        try:
            connect(20125).close()
        except (OSError, AssertionError):
            record("guest-entry-cold-fence", previousLeaseRejected=True)
        else:
            raise AssertionError("entry admitted an unmanaged new connection after reboot")
        check_stage = "entry-new-policy"
        lease()
        wait(lambda: connect(20125).close())
        check_stage = "reboot-exit"
        reboot("exit", healthy)
        check_stage = "exit-reconnection"
        lease()
        wait(lambda: connect(20125).close())
        echo(healthy)
    record("guest-result", result="passed", source=os.environ["PHASE051_SOURCE_SHA"])

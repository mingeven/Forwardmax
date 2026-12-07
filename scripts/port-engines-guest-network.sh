#!/usr/bin/env bash
set -euo pipefail

# Invoked only inside the disposable Ubuntu guest by the reboot harness.
install -m 0755 /mnt/phase051/realm /usr/local/bin/realm
install -m 0755 /mnt/phase051/app/dist/agent/forwardx-runtime-linux-amd64 /usr/local/bin/forwardx-runtime
printf '%s\n' 'net.ipv4.ip_forward = 1' >/etc/sysctl.d/90-forwardmax-guest-test.conf
sysctl -p /etc/sysctl.d/90-forwardmax-guest-test.conf
install -d -m 0755 /usr/local/lib/forwardmax-guest-test
cat >/usr/local/lib/forwardmax-guest-test/sink.py <<'PY'
import socketserver

class Echo(socketserver.BaseRequestHandler):
    def handle(self):
        while chunk := self.request.recv(4096):
            self.request.sendall(chunk)

with socketserver.ThreadingTCPServer(("10.231.72.2", 31129), Echo) as server:
    server.serve_forever()
PY
cat >/usr/local/lib/forwardmax-guest-test/start-sink <<'SH'
#!/usr/bin/env bash
set -euo pipefail
ip netns add fmx-guest-target
ip link add fmx-guest-entry type veth peer name fmx-guest-peer netns fmx-guest-target
ip address add 10.231.72.1/30 dev fmx-guest-entry
ip link set fmx-guest-entry up
ip -n fmx-guest-target address add 10.231.72.2/30 dev fmx-guest-peer
ip -n fmx-guest-target link set fmx-guest-peer up
exec ip netns exec fmx-guest-target python3 /usr/local/lib/forwardmax-guest-test/sink.py
SH
chmod 0755 /usr/local/lib/forwardmax-guest-test/start-sink
cat >/etc/systemd/system/forwardmax-guest-test-sink.service <<'UNIT'
[Unit]
Description=Isolated Forwardmax guest test sink
After=network-online.target
[Service]
ExecStart=/usr/local/lib/forwardmax-guest-test/start-sink
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now forwardmax-guest-test-sink.service

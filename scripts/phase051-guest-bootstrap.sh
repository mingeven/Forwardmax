#!/usr/bin/env bash
set -euo pipefail
umask 077
assets=/mnt/phase051
case "$1" in
  panel)
    install -d /opt/phase051/app /var/lib/phase051
    cp -a "$assets/app/." /opt/phase051/app/
    install -m 0755 "$assets/node" /usr/local/bin/node
    cat >/etc/systemd/system/phase051-panel.service <<'UNIT'
[Unit]
After=network.target
[Service]
WorkingDirectory=/opt/phase051/app
Environment=NODE_ENV=production PORT=3000 DATABASE_TYPE=sqlite
Environment=SQLITE_PATH=/var/lib/phase051/forwardx.db DATABASE_CONFIG_PATH=/var/lib/phase051/database.json
Environment=FORWARDX_PORT_MANAGEMENT=docker
ExecStart=/usr/local/bin/node dist/index.js
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
    service=phase051-panel.service
    ;;
  entry|exit)
    install -m 0755 "$assets/forwardx-agent" /usr/local/bin/forwardx-agent
    install -m 0755 "$assets/forwardx-fxp" /usr/local/bin/forwardx-fxp
    install -d -m 0700 /etc/forwardx-agent /var/lib/forwardx-agent/fxp
    # Reachability is intentionally absent so boot exercises local restoration.
    printf '{"panelUrl":"http://127.0.0.1:1","token":"phase051-disposable-node"}\n' >/etc/forwardx-agent/config.json
    if [[ "$1" == entry ]]; then
      printf '%s\n' '{"version":1,"spec":{"role":"entry-group","transportVersion":"v1","tunnelId":99,"entries":[{"role":"entry","transportVersion":"v1","tunnelId":99,"ruleId":41,"protocol":"tcp","listenHost":"0.0.0.0","listenPort":20125,"exitHost":"10.0.2.2","exitPort":17920,"targetIp":"10.0.2.2","targetPort":31129,"key":"phase051-guest-offline"}]}}' >/var/lib/forwardx-agent/fxp/fxp-group-v1-99.json
    else
      printf '%s\n' '{"version":1,"spec":{"role":"exit","transportVersion":"v1","tunnelId":99,"ruleId":0,"protocol":"tcp","listenHost":"0.0.0.0","listenPort":17920,"key":"phase051-guest-offline"}}' >/var/lib/forwardx-agent/fxp/fxp-v1-exit-99-0-17920.json
    fi
    cat >/etc/systemd/system/forwardx-agent.service <<'UNIT'
[Unit]
After=network-online.target
Wants=network-online.target
[Service]
Environment=FORWARDMAX_ISOLATED_EXIT_EXECUTION=1 FORWARDMAX_ISOLATED_EXIT_RESILIENCE=1
ExecStart=/usr/local/bin/forwardx-agent -config /etc/forwardx-agent/config.json
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
    service=forwardx-agent.service
    ;;
  *) exit 2 ;;
esac
systemctl daemon-reload
systemctl enable --now "$service"
touch /var/lib/phase051-ready

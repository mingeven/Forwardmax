package main

import (
	"net"
	"os"
	"strings"
	"testing"
)

func TestNativeNetworkDiagnosticsNamespace(t *testing.T) {
	if os.Getenv("FORWARDMAX_DIAGNOSTIC_NAMESPACE") != "1" {
		t.Skip("requires disposable network namespace fixture")
	}
	listener, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	report := collectNetworkDiagnostic(strings.Repeat("1", 32))
	interfaces := map[string]diagnosticInterface{}
	for _, iface := range report.Interfaces {
		interfaces[iface.Name] = iface
	}
	uplink, ok := interfaces["fmx-uplink"]
	if !ok || !uplink.Up || uplink.Carrier != "1" || len(uplink.Addresses) != 1 || uplink.Addresses[0] != "198.18.10.2/24" {
		t.Fatalf("unexpected uplink: %+v", uplink)
	}
	down, ok := interfaces["fmx-down"]
	if !ok || down.Up || down.Addresses == nil || len(down.Addresses) != 0 {
		t.Fatalf("unexpected inactive interface: %+v", down)
	}
	if !strings.Contains(strings.Join(report.Default, "\n"), "via 198.18.10.1 dev fmx-uplink") {
		t.Fatalf("unexpected default route: %v", report.Default)
	}
	if !strings.Contains(strings.Join(report.Rules, "\n"), "lookup 200") ||
		!strings.Contains(strings.Join(report.Routes, "\n"), "table 200") {
		t.Fatalf("custom IPv4 policy/table missing: %v / %v", report.Rules, report.Routes)
	}
	if !strings.Contains(strings.Join(report.Listeners, "\n"), listener.Addr().String()) {
		t.Fatalf("native IPv4 listener missing: %v", report.Listeners)
	}
	if report.PublicIPv4 != "" {
		t.Fatal("the read-only kernel snapshot should not guess a public egress")
	}
	t.Log("kernel snapshot contains live and down interfaces, address/mask, gateway, policy table and actual IPv4 listener")
}

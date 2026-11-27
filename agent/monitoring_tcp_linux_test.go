package main

import (
	"errors"
	"net"
	"strconv"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestMonitoringTCPReadsAnEstablishedIPv4Listener(t *testing.T) {
	for _, network := range []string{"tcp4", "tcp"} {
		t.Run(network, func(t *testing.T) {
			listen, err := net.Listen(network, "0.0.0.0:0")
			if err != nil {
				t.Fatal(err)
			}
			defer listen.Close()
			port := uint16(listen.Addr().(*net.TCPAddr).Port)
			client, err := net.DialTimeout("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(port))), time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			server, err := listen.Accept()
			if err != nil {
				t.Fatal(err)
			}
			defer server.Close()

			monitoringTCPPrevious = nil
			defer func() { monitoringTCPPrevious = nil }()
			bound := map[uint16][]monitoringTCPBinding{port: {{rule: 1, port: port, epoch: "rule"}}}
			if _, err := monitoringTCPDump(bound, unix.AF_INET); err != nil {
				if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.EPERM) {
					t.Skipf("kernel INET_DIAG is unavailable: %v", err)
				}
				t.Fatal(err)
			}
			first, ok := monitoringRuleTCP(bound)[1]
			if !ok || first.Sockets != 1 || first.RTTMs == nil || first.Retransmits != nil {
				t.Fatalf("initial quality must report the real socket and no retransmission baseline: %+v", first)
			}
			second, ok := monitoringRuleTCP(bound)[1]
			if !ok || second.Retransmits == nil || *second.Retransmits != 0 {
				t.Fatalf("second sample must cover the same socket with no retransmissions: %+v", second)
			}
		})
	}
}

func TestGuardMonitoringReadsOwnedTCPInfo(t *testing.T) {
	listen, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listen.Close()
	client, err := net.DialTimeout("tcp4", listen.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server, err := listen.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	var monitor guardTCPMonitor
	release := monitor.track(server)
	first := monitor.sample()
	if first == nil || first.Sockets != 1 || first.RTTMs == nil || first.Retransmits != nil {
		t.Fatalf("incorrect first sample: %+v", first)
	}
	second := monitor.sample()
	if second == nil || second.Sockets != 1 || second.Retransmits == nil || *second.Retransmits != 0 {
		t.Fatalf("incorrect retransmission delta: %+v", second)
	}
	release()
	if monitor.sample() != nil {
		t.Fatal("closed attribution must not survive")
	}
}

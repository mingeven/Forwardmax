package main

import "testing"

func TestMonitoringParsesLinuxCounters(t *testing.T) {
	rows := monitoringNetworkInterfaces("junk\n eth0: 1000 40 2 3 0 0 0 0 2000 80 4 5 0 0 0 0\nbroken: 1\n")
	if len(rows) != 1 || rows[0] != (monitoringNIC{Name: "eth0", RX: 1000, TX: 2000, Drops: 8, Errors: 6}) {
		t.Fatalf("unexpected interfaces: %#v", rows)
	}
	tcp := monitoringHostTCP("Tcp: RtoAlgorithm CurrEstab AttemptFails RetransSegs\nTcp: 1 10 22 44\n")
	if tcp == nil || *tcp != (monitoringTCP{Current: 10, Failed: 22, Retransmits: 44}) {
		t.Fatalf("unexpected TCP counters: %#v", tcp)
	}
}

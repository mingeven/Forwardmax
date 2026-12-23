package main

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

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

func monitoringEncoderFixture() map[string]any {
	rules := make([]monitoringRule, 60)
	for i := range rules {
		rules[i] = monitoringRule{ID: i + 1, RX: uint64(i) * 967653, TX: uint64(i) * 967943,
			Source: []string{"gost-native-v1", "fxp-entry-v1", "guard-native-v1"}[i%3], Epoch: "runtime-epoch-" + strconv.Itoa(i%6)}
		if i < 12 {
			connected := uint64(1)
			rtt := float64(i) / 5
			retransmits := uint64(i)
			rules[i].CurrentTCP = &connected
			rules[i].TCPPeers = []string{"198.18.94.23:17920"}
			rules[i].ClientTCP = &monitoringTCPLeg{Sockets: 1, RTTMs: &rtt, Retransmits: &retransmits}
		}
	}
	return map[string]any{"process": "boot:123:4000000", "startedAt": 4000000, "tick": 800000,
		"sampledAt": 4800000, "rules": rules, "active": true}
}

func TestMonitoringEncodingPreservesCompleteSnapshot(t *testing.T) {
	var encoder monitoringGzipEncoder
	fixture := monitoringEncoderFixture()
	for i := 0; i < 2; i++ {
		fixture["tick"] = 800000 + i
		expected, err := json.Marshal(fixture)
		if err != nil {
			t.Fatal(err)
		}
		packed := encoder.encode(fixture)
		if packed == "" || len(packed) >= len(expected) {
			t.Fatalf("encoded monitoring size=%d raw=%d", len(packed), len(expected))
		}
		compressed, err := base64.StdEncoding.DecodeString(packed)
		if err != nil {
			t.Fatal(err)
		}
		reader, err := gzip.NewReader(bytes.NewReader(compressed))
		if err != nil {
			t.Fatal(err)
		}
		plain, err := io.ReadAll(reader)
		reader.Close()
		if err != nil || !bytes.Equal(expected, plain) {
			t.Fatalf("sample changed after compression: %v", err)
		}
	}
}

func TestMonitoringEvidenceMatchesEncryptedRequestBodies(t *testing.T) {
	monitoringWrites.Lock()
	baseline := monitoringWrites.monitoringWriteTotals
	monitoringWrites.Unlock()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			t.Error(err)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	expected := baseline
	for _, telemetry := range []map[string]any{{}, {"monitoringGzip": "AQIDBA=="}, {"monitoringSample": map[string]any{"rules": []int{1, 2}}}} {
		payload := map[string]any{"mode": "presence"}
		plainEnvelope := func() []byte {
			env, err := encryptAt(payload, "test-token", 4800000)
			if err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(env)
			if err != nil {
				t.Fatal(err)
			}
			return raw
		}
		without := len(plainEnvelope())
		for name, value := range telemetry {
			payload[name] = value
		}
		body := plainEnvelope()
		req, err := http.NewRequest("POST", server.URL, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		response, err := server.Client().Do(traceMonitoringWrite(req, payload, len(body)))
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		expected.PresenceBodyBytes += uint64(len(body))
		expected.MonitorBodyBytes += uint64(len(body) - without)
		expected.MonitorWrites += uint64(len(telemetry))
	}
	monitoringWrites.Lock()
	defer monitoringWrites.Unlock()
	if monitoringWrites.monitoringWriteTotals != expected {
		t.Fatalf("actual=%+v expected=%+v", monitoringWrites.monitoringWriteTotals, expected)
	}
}

func BenchmarkMonitoringGzipLevels(b *testing.B) {
	fixture := monitoringEncoderFixture()
	for _, level := range []int{gzip.BestSpeed, 3} {
		b.Run(strconv.Itoa(level), func(b *testing.B) {
			encoder := monitoringGzipEncoder{}
			encoder.writer, _ = gzip.NewWriterLevel(&encoder.buffer, level)
			b.ReportMetric(float64(len(encoder.encode(fixture))), "base64-bytes")
			for i := 0; i < b.N; i++ {
				encoder.encode(fixture)
			}
		})
	}
}

func BenchmarkMonitoringActivityWithLiveRules(b *testing.B) {
	rules := monitoringEncoderFixture()["rules"].([]monitoringRule)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if !monitoringHasActivity(rules, rules) {
			b.Fatal("fixture lost its established sessions")
		}
	}
}

func TestKernelMonitoringRejectsIncompleteOrUnattributedCounters(t *testing.T) {
	state := localRuleState{RuleID: 47, Port: "5000", TargetIP: "192.0.2.1", TargetPort: 443, Protocol: "tcp", ForwardType: "nftables"}
	bytes := trafficCounters{In: 1234, Out: 5678}
	diagnostics := trafficDiagnosticsSnapshot{nftMarkers: map[int]bool{47: true}}
	if _, ok := kernelMonitoringRule(state, bytes, "native-nft-v1", diagnostics); ok {
		t.Fatal("a rule marker without two counters must not publish bandwidth")
	}
	diagnostics.nftBothDirections = map[int]bool{47: true}
	row, ok := kernelMonitoringRule(state, bytes, "native-nft-v1", diagnostics)
	if !ok || row.RX != 1234 || row.TX != 5678 || row.CurrentTCP != nil || row.UDPAssociations != nil {
		t.Fatalf("unexpected rule sample: %+v, available=%v", row, ok)
	}
	state.ForwardType = "gost"
	if _, ok := kernelMonitoringRule(state, bytes, "native-nft-v1", diagnostics); ok {
		t.Fatal("GOST must continue using native listener accounting")
	}
}

func TestKernelMixedProtocolByteBoundary(t *testing.T) {
	split := kernelSplit{}
	raw := `chain input {
 tcp dport 8000 counter packets 3 bytes 1234 comment "fwx-stat-8000:in"
 udp dport 8000 counter packets 5 bytes 700 comment "fwx-stat-8000:in"
 }
 chain output {
 tcp sport 8000 counter packets 4 bytes 123 comment "fwx-stat-8000:out"
 udp sport 8000 counter packets 1 bytes 234 comment "fwx-stat-8000:out"
 }`
	totals, _ := parseNftProcessCounterSnapshot(raw, split)
	value := totals["8000"]
	row := monitoringRule{RX: value.In, TX: value.Out}
	split.attach(&row, "8000", "both")
	if row.UDP == nil || row.TCP == nil || row.TCP.RX != 1234 || row.UDP.RX != 700 || row.TCP.TX != 123 || row.UDP.TX != 234 || *row.UDP.PacketsIn != 5 {
		t.Fatalf("protocol mismatch %+v", row)
	}
	row = monitoringRule{RX: value.In, TX: value.Out}
	split.add("8000", "udp", "in", 700, 5)
	split.attach(&row, "8000", "both")
	if row.UDP != nil || row.TCP != nil {
		t.Fatal("duplicate chain must not be attributed")
	}
}

func TestDatagramsWakeSamplingWithoutTCPSessions(t *testing.T) {
	before := monitoringRule{ID: 9, Source: "gost-native-v1", Epoch: "epoch", RX: 100}
	after := before
	after.RX += 1200
	if !monitoringHasActivity([]monitoringRule{before}, []monitoringRule{after}) {
		t.Fatal("UDP-only activity was missed")
	}
}

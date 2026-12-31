package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

func TestMonitoringFXPSocketRotation(t *testing.T) {
	old := fxpServers
	defer func() { fxpServers = old }()
	fxpServers = map[string]*fxpProcess{}
	dir := t.TempDir()
	var states []localRuleState
	for id := 1; id <= 65; id++ {
		path := fmt.Sprintf("%s/%03d", dir, id)
		socket := path + ".monitor.sock"
		l, e := net.Listen("unix", socket)
		if e != nil {
			t.Fatal(e)
		}
		if e = os.Chmod(socket, 0600); e != nil {
			t.Fatal(e)
		}
		port := 30000 + id
		data, _ := json.Marshal([]fxpMonitoringRow{{Rule: id, Port: port, Tunnel: id, Epoch: strings.Repeat("a", 64), In: 1}})
		srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(data) }), ReadHeaderTimeout: time.Second}
		go srv.Serve(l)
		defer srv.Close()
		fxpServers[path] = &fxpProcess{configPath: path, spec: fxpSpec{Role: "entry", TunnelID: id}}
		states = append(states, localRuleState{Port: fmt.Sprint(port), TunnelID: id, RuleID: id, ForwardType: "fxp", Protocol: "tcp"})
	}
	var next int
	seen := map[string]bool{}
	// The wall-clock budget may expire well before the 64-attempt limit on
	// busy race builders. Check forward cursor progress, not throughput.
	for i := 0; i < 15 && len(seen) < len(states); i++ {
		prev := next
		start := time.Now()
		rows := fxpNativeMonitoring(states, &next)
		attempted := (next - prev + len(states)) % len(states)
		if attempted == 0 || attempted > 64 || len(rows) > attempted {
			t.Fatalf("invalid progress %d -> %d, rows=%d", prev, next, len(rows))
		}
		for key, row := range rows {
			if row.counters.In != 1 {
				t.Fatal("missing counter became zero")
			}
			seen[key] = true
		}
		t.Logf("round=%d sockets=65 returned=%d covered=%d duration=%s", i+1, len(rows), len(seen), time.Since(start))
	}
	if len(seen) != 65 {
		t.Fatal("unread tail", len(seen))
	}
}

func TestMonitoringInventoryPages(t *testing.T) {
	for _, size := range []int{0, 511, 512, 513, 1024, 1025} {
		var c monitoringCursor
		s := make([]localRuleState, size)
		for i := range s {
			s[i].RuleID = i + 1
		}
		seen := map[int]bool{}
		for i := 0; i < max(1, (size+511)/512); i++ {
			rows, next := c.window(s)
			if len(rows) > 512 || *next != 0 {
				t.Fatal("budget or cursor collision")
			}
			*next = i + 1
			for _, row := range rows {
				seen[row.RuleID] = true
			}
		}
		_, first := c.window(s)
		if *first != 1 || len(seen) != size {
			t.Fatal(size, len(seen), *first)
		}
	}
	var c monitoringCursor
	s := make([]localRuleState, 513)
	for i := range s {
		s[i].RuleID = i + 1
	}
	s[512].RuleID = 512
	for i := 0; i < 2; i++ {
		rows, _ := c.window(s)
		for _, row := range rows {
			if row.RuleID == 512 {
				t.Fatal("split duplicate")
			}
		}
	}
}

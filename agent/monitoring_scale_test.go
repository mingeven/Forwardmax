package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestMonitoringNativeGOST120Rules(t *testing.T) {
	binary := os.Getenv("FORWARDX_TEST_GOST_BINARY")
	if binary == "" {
		t.Skip("set FORWARDX_TEST_GOST_BINARY to qualify actual GOST counters")
	}
	const ruleCount = 120
	const activeRules = 24
	const chunk = 87_500
	const rounds = 40
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "fmx-120-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	echo, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			conn, err := echo.Accept()
			if err != nil {
				return
			}
			go func() { defer conn.Close(); _, _ = io.Copy(conn, conn) }()
		}
	}()
	apiPath := filepath.Join(dir, "gost.sock")
	api, closeIdle := localGostAPI(apiPath)
	defer closeIdle()
	var services []map[string]any
	var states []localRuleState
	var addresses []string
	var leased []net.Listener
	for id := 1; id <= ruleCount; id++ {
		port, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		leased = append(leased, port)
		defer port.Close()
		addr := port.Addr().String()
		addresses = append(addresses, addr)
		_, portText, _ := net.SplitHostPort(addr)
		states = append(states, localRuleState{RuleID: id, Port: portText, Protocol: "tcp", ForwardType: "gost"})
		name := fmt.Sprintf("fwx-%d-tcp", id)
		services = append(services, map[string]any{
			"name": name, "addr": addr, "handler": map[string]any{"type": "tcp"}, "listener": map[string]any{"type": "tcp"},
			"metadata": map[string]any{"enableStats": true, "observer.resetTraffic": false},
			"forwarder": map[string]any{"nodes": []any{map[string]any{"name": name + "-target", "addr": echo.Addr().String(),
				"connector": map[string]any{"type": "tcp"}, "dialer": map[string]any{"type": "tcp"}}}},
		})
	}
	config, err := json.Marshal(map[string]any{
		"services": services, "api": map[string]any{"addr": "unix://" + apiPath}, "log": map[string]any{"level": "error"},
	})
	if err != nil {
		t.Fatal(err)
	}
	conf := filepath.Join(dir, "gost.json")
	if err := os.WriteFile(conf, config, 0600); err != nil {
		t.Fatal(err)
	}
	for _, port := range leased {
		_ = port.Close()
	}
	runtime := exec.CommandContext(ctx, binary, "-C", conf)
	if err := runtime.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cancel(); _ = runtime.Wait() }()
	sample := func() (map[string]nativeTrafficSample, error) {
		data, err := api.request(ctx, "GET", "", nil)
		if err != nil {
			return nil, err
		}
		return parseGostTrafficSnapshot(data, states, "qualification")
	}
	for {
		if counts, err := sample(); err == nil && len(counts) == ruleCount {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("120 listeners not ready")
		}
		time.Sleep(50 * time.Millisecond)
	}
	done := make(chan error, activeRules)
	started := time.Now()
	for _, addr := range addresses[:activeRules] {
		go func(addr string) {
			done <- exerciseMonitoringConnection(ctx, addr, chunk, rounds)
		}(addr)
	}
	var collectionTimes []time.Duration
	for remaining := activeRules; remaining > 0; {
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
			remaining--
		case <-time.After(time.Second):
			at := time.Now()
			if counts, err := sample(); err != nil || len(counts) != ruleCount {
				t.Fatalf("native counter batch missing rules: %v (%d)", err, len(counts))
			}
			collectionTimes = append(collectionTimes, time.Since(at))
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	counts, err := sample()
	if err != nil || len(counts) != ruleCount {
		t.Fatalf("native counter batch missing rules: %v (%d)", err, len(counts))
	}
	for index, state := range states {
		want := uint64(0)
		if index < activeRules {
			want = chunk * rounds
		}
		if sample := counts[state.Port]; sample.counters.In != want || sample.counters.Out != want {
			t.Fatalf("rule %d expected %d bytes in/out, got %+v", index+1, want, sample.counters)
		}
	}
	t.Logf("configured=%d live=%d bytesPerDirection=%d elapsed=%v batchCollection=%v connectionErrors=0 nativeMeterErrors=0",
		ruleCount, activeRules, activeRules*chunk*rounds, time.Since(started), collectionTimes)
}

func exerciseMonitoringConnection(ctx context.Context, addr string, chunk, rounds int) error {
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp4", addr)
	if err != nil {
		return err
	}
	defer conn.Close()
	payload := make([]byte, chunk)
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for round := 0; round < rounds; round++ {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
		_ = conn.SetDeadline(time.Now().Add(1400 * time.Millisecond))
		if _, err := conn.Write(payload); err != nil {
			return err
		}
		if _, err := io.ReadFull(conn, payload); err != nil {
			return err
		}
	}
	return nil
}

package main

import (
	"context"
	"encoding/binary"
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
	runtimeBinary := os.Getenv("FORWARDX_TEST_GOST_BINARY")
	if runtimeBinary == "" {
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
	runtime := exec.CommandContext(ctx, runtimeBinary, "-C", conf)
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

func TestMonitoringMixedGOST(t *testing.T) {
	runtimeBinary := os.Getenv("FORWARDX_TEST_GOST_BINARY")
	if runtimeBinary == "" {
		t.Skip("set FORWARDX_TEST_GOST_BINARY to qualify actual GOST counters")
	}
	const ruleCount = 2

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
	udpEcho, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer udpEcho.Close()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, peer, err := udpEcho.ReadFrom(buf)
			if err != nil {
				return
			}
			if n == 1 {
				n = 1200
			} else if n == 800 {
				continue
			}
			_, _ = udpEcho.WriteTo(buf[:n], peer)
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
		port, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.%d:0", id))
		if err != nil {
			t.Fatal(err)
		}
		leased = append(leased, port)
		defer port.Close()
		addr := port.Addr().String()
		addresses = append(addresses, addr)
		_, portText, _ := net.SplitHostPort(addr)
		states = append(states, localRuleState{RuleID: id, Port: portText, Protocol: "both", ForwardType: "gost"})
		udpName := fmt.Sprintf("fwx-%d-udp", id)
		services = append(services, map[string]any{
			"name": udpName, "addr": addr, "handler": map[string]any{"type": "udp"}, "listener": map[string]any{"type": "udp", "metadata": map[string]any{"keepalive": true, "ttl": "30s", "readBufferSize": "8192", "readQueueSize": "64", "backlog": "128"}},
			"metadata":  map[string]any{"enableStats": true, "observer.resetTraffic": false},
			"forwarder": map[string]any{"nodes": []any{map[string]any{"name": udpName + "-target", "addr": udpEcho.LocalAddr().String(), "connector": map[string]any{"type": "udp"}, "dialer": map[string]any{"type": "udp"}}}},
		})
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
	runtime := exec.CommandContext(ctx, runtimeBinary, "-C", conf)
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
	send := func(addr string, n, size int) {
		conn, err := net.Dial("udp4", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		start := time.Now()
		buf := make([]byte, 1200)
		for i := 0; i < n; i++ {
			conn.SetDeadline(time.Now().Add(2 * time.Second))
			if _, err := conn.Write(buf[:size]); err != nil {
				t.Fatal(err)
			}
			if size != 800 {
				if read, err := conn.Read(buf); err != nil || read != 1200 {
					t.Fatalf("reply %d %v on packet %d", read, err, i)
				}
			}
			time.Sleep(time.Until(start.Add(time.Duration(i+1) * 1500 * time.Microsecond)))
		}
	}
	check := func(index int, tcp, up, down uint64) {
		t.Helper()
		deadline := time.Now().Add(time.Second)
		for {
			rows, err := sample()
			row := rows[states[index].Port]
			if err == nil && row.tcp != nil && row.udp != nil && row.tcp.RX == tcp && row.tcp.TX == tcp && row.udp.RX == up && row.udp.TX == down && row.counters.In == tcp+up && row.counters.Out == tcp+down {
				t.Logf("rule=%d TCP=%d/%d UDP=%d/%d combined=%d/%d", index+1, tcp, tcp, up, down, row.counters.In, row.counters.Out)
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("rule %d mismatched %+v udp=%+v tcp=%+v %v", index+1, row.counters, row.udp, row.tcp, err)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	start := time.Now()
	send(addresses[0], 1400, 1200)
	t.Logf("UDP only %.3f Mbps", float64(1400*1200*8)/time.Since(start).Seconds()/1e6)
	check(0, 0, 1680000, 1680000)
	check(1, 0, 0, 0)
	send(udpEcho.LocalAddr().String(), 20, 1200)
	check(0, 0, 1680000, 1680000)
	done := make(chan error, 1)
	go func() { done <- exerciseMonitoringConnection(ctx, addresses[0], 80000, 20) }()
	send(addresses[0], 1400, 1200)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	check(0, 1600000, 3360000, 3360000)
	send(addresses[1], 50, 800)
	check(1, 0, 40000, 0)
	send(addresses[1], 50, 1)
	check(1, 0, 40050, 60000)
	check(0, 1600000, 3360000, 3360000)
	// A UDP payload inside a client-side framed TCP stream belongs only
	// to the outer listener. The second listener must not acquire UDP bytes.
	relay, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()
	client, err := net.Dial("udp4", relay.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	outer, err := net.DialTimeout("tcp4", addresses[1], time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer outer.Close()
	deadline := time.Now().Add(3 * time.Second)
	relay.SetDeadline(deadline)
	client.SetDeadline(deadline)
	outer.SetDeadline(deadline)
	frame := make([]byte, 1202)
	for i := 0; i < 32; i++ {
		if _, err := client.Write(frame[2:]); err != nil {
			t.Fatal(err)
		}
		size, peer, err := relay.ReadFrom(frame[2:])
		if err != nil || size != 1200 {
			t.Fatalf("datagram %d: %v", size, err)
		}
		binary.BigEndian.PutUint16(frame, uint16(size))
		if _, err := outer.Write(frame); err != nil {
			t.Fatal(err)
		}
		if _, err := io.ReadFull(outer, frame); err != nil {
			t.Fatal(err)
		}
		if _, err := relay.WriteTo(frame[2:], peer); err != nil {
			t.Fatal(err)
		}
		if n, err := client.Read(frame[2:]); err != nil || n != 1200 {
			t.Fatalf("reply %d: %v", n, err)
		}
	}
	check(1, 32*1202, 40050, 60000)
}

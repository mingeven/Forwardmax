package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func testResiliencePolicy(revision int64) *exitResiliencePolicy {
	return &exitResiliencePolicy{
		Revision: revision, ProbeIntervalMs: 500, ProbeTimeoutMs: 200, RecoverySamples: 2,
		CooldownSeconds: 1, RampSeconds: 1, FlapCount: 2, FlapWindow: 20, FlapHold: 6,
		AutonomySeconds: 20, AutonomySlots: 1,
	}
}

func TestIsolatedTCPExitResilienceLeaseAndFlapBoundaries(t *testing.T) {
	t.Setenv("FORWARDMAX_ISOLATED_EXIT_RESILIENCE", "1")
	const address = "127.0.0.1:19123"
	endpoint := exitEndpoint{Host: "127.0.0.1", Port: 19123, Key: "fixture"}
	entry := &entryRuntime{cfg: config{RuleID: 2, Protocol: "tcp", TargetIP: "127.0.0.1"}, tcpExits: map[string]exitEndpoint{address: endpoint}}
	entries := map[int]*entryRuntime{2: entry}
	input := tcpExitPolicyInput{LeaseSeconds: 10, Rules: []tcpExitRule{{ID: 2}},
		Exits:     []tcpExitLimit{{Address: address, Limit: 5, Weight: 1, Upstream: "line"}},
		Upstreams: map[string]int{"line": 3}, Resilience: testResiliencePolicy(10)}
	a := &tcpExitAdmission{cachePath: filepath.Join(t.TempDir(), "owned.json")}
	if err := a.replace(input, entries); err != nil {
		t.Fatal(err)
	}
	originalUntil := a.until
	if err := a.replace(input, entries); err != nil || !a.until.Equal(originalUntil) {
		t.Fatal("duplicate renewed the lease", err)
	}
	stale := input
	stale.Resilience = testResiliencePolicy(9)
	if err := a.replace(stale, entries); err == nil {
		t.Fatal("accepted old policy")
	}

	prove := func(ok bool, at time.Time) { a.applyProbe(address, a.probes[address], ok, at) }
	at := a.until.Add(-8 * time.Second)
	prove(true, at)
	if a.probes[address].up {
		t.Fatal("accepted an unconfirmed exit")
	}
	prove(true, at.Add(time.Second))
	prove(false, at.Add(2*time.Second))
	if a.probes[address].up {
		t.Fatal("failed exit was still eligible")
	}
	prove(true, at.Add(3*time.Second))
	prove(true, at.Add(4*time.Second))
	if !a.probes[address].up {
		t.Fatal("failed to recover after two probes and cooldown")
	}
	prove(false, at.Add(5*time.Second))
	prove(true, at.Add(6*time.Second))
	prove(true, at.Add(7*time.Second))
	if a.probes[address].up {
		t.Fatal("flapping exit returned before extended hold")
	}
	prove(true, at.Add(11*time.Second))
	if !a.probes[address].up {
		t.Fatal("flapping exit did not recover after hold")
	}

	_, _, release, controlled, _, err := a.acquire(entry, nil, at.Add(12*time.Second))
	if err != nil || !controlled {
		t.Fatalf("granted autonomous connection failed: %v", err)
	}
	defer release()
	if _, _, _, _, _, err := a.acquire(entry, nil, at.Add(16*time.Second)); !errors.Is(err, errNoTCPExit) {
		t.Fatalf("autonomy exceeded its one outstanding slot: %v", err)
	}
	restored := &tcpExitAdmission{cachePath: a.cachePath}
	if err := restored.restoreResilience(entries); err != nil || !restored.until.Equal(originalUntil) {
		t.Fatal("could not restore original expiry", err)
	}
	if _, _, _, controlled, _, err := restored.acquire(entry, nil, originalUntil.Add(30*time.Second)); !controlled || !errors.Is(err, errNoTCPExit) {
		t.Fatal("expired restored policy opened unlimited static routes")
	}
	if err := a.replace(tcpExitPolicyInput{}, entries); err != nil {
		t.Fatal(err)
	}
	cleared := &tcpExitAdmission{cachePath: a.cachePath}
	if err := cleared.restoreResilience(entries); err != nil {
		t.Fatal(err)
	}
	if _, _, _, controlled, _, _ := cleared.acquire(entry, nil, time.Now()); controlled {
		t.Fatal("explicit clear did not restore static selection")
	}
	if err := cleared.replace(input, entries); err == nil {
		t.Fatal("stale policy resurrected after clear")
	}
}

func TestIsolatedTCPExitResilienceUsesAuthenticatedPaths(t *testing.T) {
	t.Setenv("FORWARDMAX_ISOLATED_EXIT_EXECUTION", "1")
	t.Setenv("FORWARDMAX_ISOLATED_EXIT_RESILIENCE", "1")
	dir := t.TempDir()
	const tunnel = 74317
	target, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := target.Accept()
			if err != nil {
				return
			}
			go func() { defer conn.Close(); _, _ = io.Copy(conn, conn) }()
		}
	}()
	defer target.Close()
	start := func(cfg config, port int) func() {
		done, result := make(chan struct{}), make(chan error, 1)
		go func() { result <- runControlledFXP(done, normalizeConfig(cfg)) }()
		waitForTCP(t, port)
		stop := sync.OnceFunc(func() {
			close(done)
			if err := <-result; err != nil {
				t.Error(err)
			}
		})
		t.Cleanup(stop)
		return stop
	}
	address := func(port int) string { return fmt.Sprintf("127.0.0.1:%d", port) }
	portA, portB := freeTCPUDPPort(t), freeTCPUDPPort(t)
	for portA == portB {
		portB = freeTCPUDPPort(t)
	}
	exitCfg := func(port int) config {
		return config{Role: "exit", TunnelID: tunnel, Key: address(port), Protocol: "tcp",
			ListenPort: port, ControlSocket: filepath.Join(dir, fmt.Sprint(port)+".sock")}
	}
	stopA := start(exitCfg(portA), portA)
	stopB := start(exitCfg(portB), portB)
	port := freeTCPUDPPort(t)
	cfg := config{Role: "entry", TunnelID: tunnel, RuleID: 2, Protocol: "tcp", ListenPort: port,
		ExitHost: "127.0.0.1", ExitPort: portA, Key: address(portA),
		Exits:    []exitEndpoint{{Host: "127.0.0.1", Port: portA, Key: address(portA)}, {Host: "127.0.0.1", Port: portB, Key: address(portB)}},
		TargetIP: "127.0.0.1", TargetPort: target.Addr().(*net.TCPAddr).Port}
	cfg = normalizeConfig(cfg)
	entry, err := prepareEntryRuntime(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer entry.close()
	runtime := &additiveFXPRuntime{admission: &tcpExitAdmission{}}
	runtime.attachAdmission(entry)
	a := runtime.admission
	input := tcpExitPolicyInput{LeaseSeconds: 20, Rules: []tcpExitRule{{ID: 2}}, Resilience: testResiliencePolicy(20),
		Exits: []tcpExitLimit{{Address: address(portA), Limit: 3, Weight: 10}, {Address: address(portB), Limit: 3, Weight: 10, Priority: 1}}}
	if err := a.replace(input, map[int]*entryRuntime{2: entry}); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	defer close(done)
	go a.watchExits(done, tunnel)
	wait := func(check func() bool) {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(25 * time.Millisecond) {
			if check() {
				return
			}
		}
		t.Fatalf("expected runtime state not reached: %+v", a.reportResilience())
	}
	isReady := func(port int) bool {
		for _, row := range a.reportResilience().Endpoints {
			if row.Address == address(port) {
				return row.State == "ready"
			}
		}
		return false
	}
	wait(func() bool { return isReady(portA) && isReady(portB) })
	hello, _ := json.Marshal(helloFrame{Network: "tcp", TunnelID: tunnel, RuleID: 2, TargetIP: cfg.TargetIP, TargetPort: cfg.TargetPort})
	open := func() (net.Conn, *secureConn, exitEndpoint, func(), error) {
		return dialAdmittedSecureHello(entry, entry.selector, cfg, "local-test", hello)
	}
	old, oldSecure, selected, release, err := open()
	if err != nil || selected.Port != portA {
		t.Fatal("primary unavailable", err)
	}
	releaseOld := sync.OnceFunc(release)
	defer releaseOld()
	defer old.Close()
	echo := func(conn net.Conn, secure *secureConn) {
		t.Helper()
		conn.SetDeadline(time.Now().Add(time.Second))
		if err := secure.writeFrame([]byte("echo")); err != nil {
			t.Fatal(err)
		}
		data, err := secure.readFrame()
		if err != nil || string(data) != "echo" {
			t.Fatalf("protected stream unavailable: %v", err)
		}
	}
	echo(old, oldSecure)
	old.Close()
	releaseOld()
	stopA()
	wait(func() bool { return !isReady(portA) && isReady(portB) })
	backup, sec, selected, releaseBackup, err := open()
	if err != nil || selected.Port != portB {
		t.Fatal("backup unavailable", err)
	}
	defer releaseBackup()
	defer backup.Close()
	echo(backup, sec)
	stopRecoveredA := start(exitCfg(portA), portA)
	wait(func() bool { return isReady(portA) })
	echo(backup, sec)
	target.Close()
	if _, _, _, _, err := open(); !errors.Is(err, errNoTCPExit) {
		t.Fatalf("accepted an unready target: %v", err)
	}
	found := false
	for _, fault := range a.reportResilience().Faults {
		if fault.Type == "target-unreachable" && fault.RuleID == 2 {
			found = true
		}
	}
	if !found || !isReady(portA) || !isReady(portB) {
		t.Fatal("target failure was not scoped to its rule")
	}
	backup.Close()
	stopB()
	stopRecoveredA()
	wait(func() bool { return !isReady(portA) && !isReady(portB) })
	if _, _, _, _, err := open(); !errors.Is(err, errNoTCPExit) {
		t.Fatalf("all exits unavailable must fail closed: %v", err)
	}
}

func TestIsolatedTCPExitBootFenceRejectsPreviousBootGrant(t *testing.T) {
	t.Setenv("FORWARDMAX_ISOLATED_EXIT_RESILIENCE", "1")
	const address = "127.0.0.1:19123"
	entry := &entryRuntime{cfg: config{RuleID: 2, Protocol: "tcp", TargetIP: "127.0.0.1"},
		tcpExits: map[string]exitEndpoint{address: {Host: "127.0.0.1", Port: 19123, Key: "fixture"}}}
	entries := map[int]*entryRuntime{2: entry}
	input := tcpExitPolicyInput{LeaseSeconds: 25, Rules: []tcpExitRule{{ID: 2}},
		Exits: []tcpExitLimit{{Address: address, Limit: 3, Weight: 1}}, Resilience: testResiliencePolicy(10)}
	dir := t.TempDir()
	cache, fence := filepath.Join(dir, "lease.json"), filepath.Join(dir, "owned", "tunnel-1.managed")
	first := &tcpExitAdmission{cachePath: cache, fencePath: fence, bootID: "first"}
	if err := first.replace(input, entries); err != nil {
		t.Fatal(err)
	}
	sameBoot := &tcpExitAdmission{cachePath: cache, fencePath: fence, bootID: "first"}
	if err := sameBoot.restoreResilience(entries); err != nil || sameBoot.resilience == nil {
		t.Fatal("same-boot restore failed", err)
	}

	cold := &tcpExitAdmission{cachePath: cache, fencePath: fence, bootID: "second"}
	if err := cold.restoreResilience(entries); err != nil || cold.resilience != nil {
		t.Fatal("previous boot grant restored", err)
	}
	if _, _, _, controlled, _, err := cold.acquire(entry, nil, time.Now()); !controlled || !errors.Is(err, errNoTCPExit) {
		t.Fatal("boot fence allowed static fallback", err)
	}
	if err := cold.replace(input, entries); err == nil {
		t.Fatal("cached revision replay accepted")
	}
	legacy := input
	legacy.Resilience = nil
	if err := cold.replace(legacy, entries); err == nil {
		t.Fatal("legacy policy replaced ownership without an explicit clear")
	}
	blockedDir := filepath.Join(dir, "restricted")
	if err := os.Mkdir(blockedDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(blockedDir, 0755); err != nil {
		t.Fatal(err)
	}
	blocked := &tcpExitAdmission{cachePath: cache, fencePath: filepath.Join(blockedDir, "marker"), bootID: "first"}
	if err := blocked.replace(input, entries); err == nil {
		t.Fatal("accepted grant without private durable storage")
	}
	if _, _, _, controlled, _, err := blocked.acquire(entry, nil, time.Now()); !controlled || !errors.Is(err, errNoTCPExit) {
		t.Fatal("failed first grant fell through to static routing", err)
	}
	cache = filepath.Join(dir, "missing-at-boot.json")
	empty := &tcpExitAdmission{cachePath: cache, fencePath: fence, bootID: "second"}
	if err := empty.restoreResilience(entries); err != nil || empty.reportResilience().State != "expired" {
		t.Fatal("missing /run cache opened managed route", err)
	}
	input.Resilience = testResiliencePolicy(11)
	if err := empty.replace(input, entries); err != nil {
		t.Fatal(err)
	}
	if err := empty.replace(tcpExitPolicyInput{}, entries); err != nil {
		t.Fatal(err)
	}
	afterClear := &tcpExitAdmission{cachePath: cache, fencePath: fence, bootID: "third"}
	if err := afterClear.restoreResilience(entries); err != nil || afterClear.rules != nil {
		t.Fatal("explicit disable did not clear durable fence", err)
	}
}

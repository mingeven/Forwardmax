package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestIsolatedTCPExitPolicyRoutesNewConnectionsWithoutRestart(t *testing.T) {
	t.Setenv("FORWARDMAX_ISOLATED_EXIT_EXECUTION", "1")
	dir, err := os.MkdirTemp("", "fxp-exits-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	target, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	go func() {
		for {
			conn, err := target.Accept()
			if err != nil {
				return
			}
			go func() { defer conn.Close(); _, _ = io.Copy(conn, conn) }()
		}
	}()
	const tunnelID = 74312
	start := func(cfg config, port int) func() {
		done, result := make(chan struct{}), make(chan error, 1)
		go func() { result <- runControlledFXP(done, normalizeConfig(cfg)) }()
		waitForTCP(t, port)
		stop := sync.OnceFunc(func() {
			close(done)
			select {
			case err := <-result:
				if err != nil {
					t.Error(err)
				}
			case <-time.After(10 * time.Second):
				t.Error("runtime shutdown timeout")
			}
		})
		t.Cleanup(stop)
		return stop
	}
	address := func(port int) string { return fmt.Sprintf("127.0.0.1:%d", port) }
	portA := freeTCPUDPPort(t)
	exitA := config{Role: "exit", TunnelID: tunnelID, Key: "fixture-a", Protocol: "tcp", ListenPort: portA, ControlSocket: filepath.Join(dir, "a.sock")}
	stopA := start(exitA, portA)
	portB := freeTCPUDPPort(t)
	start(config{Role: "exit", TunnelID: tunnelID, Key: "fixture-b", Protocol: "tcp", ListenPort: portB, ControlSocket: filepath.Join(dir, "b.sock")}, portB)
	entryPort := freeTCPUDPPort(t)
	endpointA := exitEndpoint{Host: "127.0.0.1", Port: portA, Key: "fixture-a"}
	endpointB := exitEndpoint{Host: "127.0.0.1", Port: portB, Key: "fixture-b"}
	entry := config{Role: "entry", TunnelID: tunnelID, RuleID: 1, Protocol: "tcp", ListenPort: entryPort,
		ExitHost: endpointA.Host, ExitPort: endpointA.Port, Key: endpointA.Key, Exits: []exitEndpoint{endpointA, endpointB},
		TargetIP: "127.0.0.1", TargetPort: target.Addr().(*net.TCPAddr).Port}
	socket := filepath.Join(dir, "entry.sock")
	start(config{Role: "entry-group", TunnelID: tunnelID, ControlSocket: socket, Entries: []config{entry}}, entryPort)
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	defer transport.CloseIdleConnections()
	control := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	post := func(policy tcpExitPolicyInput, expected int) {
		t.Helper()
		data, _ := json.Marshal(policy)
		response, err := control.Post("http://unix/tcp-exit-policy", "application/json", bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != expected {
			message, _ := io.ReadAll(response.Body)
			t.Fatalf("policy returned %d, wanted %d: %s", response.StatusCode, expected, message)
		}
	}
	policy := tcpExitPolicyInput{LeaseSeconds: 30, Rules: []tcpExitRule{{ID: 1}}, Upstreams: map[string]int{"shared": 2},
		Exits: []tcpExitLimit{{Address: address(portA), Limit: 3, Weight: 10, Upstream: "shared"},
			{Address: address(portB), Limit: 3, Weight: 10, Priority: 1, Upstream: "shared"}}}
	post(policy, http.StatusNoContent)
	connect := func() net.Conn {
		t.Helper()
		client, err := net.DialTimeout("tcp4", address(entryPort), time.Second)
		if err != nil {
			t.Fatal(err)
		}
		return client
	}
	echo := func(conn net.Conn) error {
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		if _, err := conn.Write([]byte("echo")); err != nil {
			return err
		}
		var reply [4]byte
		if _, err := io.ReadFull(conn, reply[:]); err != nil {
			return err
		}
		if string(reply[:]) != "echo" {
			return fmt.Errorf("unexpected response %q", reply)
		}
		return nil
	}
	checkPeers := func(want ...string) {
		t.Helper()
		for _, row := range fxpMonitoringRows() {
			if row.Tunnel != tunnelID {
				continue
			}
			peers := row.Peers
			if len(peers) != len(want) {
				t.Fatalf("runtime peers %v wanted %v", peers, want)
			}
			for _, peer := range want {
				if !slices.Contains(peers, peer) {
					t.Fatalf("runtime peers %v missing %s", peers, peer)
				}
			}
			return
		}
		t.Fatal("entry monitoring disappeared")
	}
	old := connect()
	defer old.Close()
	if err := echo(old); err != nil {
		t.Fatal(err)
	}
	checkPeers(address(portA))
	policy.Exits[0].Limit = 0 // drain A for new connections only
	post(policy, http.StatusNoContent)
	peer := connect()
	defer peer.Close()
	if err := echo(peer); err != nil {
		t.Fatal(err)
	}
	checkPeers(address(portA), address(portB))
	if err := echo(old); err != nil {
		t.Fatalf("draining closed the existing stream: %v", err)
	}
	var attempts sync.WaitGroup
	for i := 0; i < 12; i++ {
		client := connect()
		attempts.Add(1)
		go func() {
			defer attempts.Done()
			defer client.Close()
			if err := echo(client); err == nil {
				t.Error("new connection exceeded the shared upstream quota")
			}
		}()
	}
	attempts.Wait()
	old.Close()
	stopA()
	policy.Exits[0].Limit = 2
	post(policy, http.StatusNoContent)
	third := connect()
	defer third.Close()
	if err := echo(third); err != nil {
		t.Fatalf("new flow did not fail over before data transfer: %v", err)
	}
	checkPeers(address(portB))
	third.Close()
	start(exitA, portA)
	// The original FXP process survives policy changes and independently
	// admits a canary after its failed endpoint cooldown.
	time.Sleep(5100 * time.Millisecond)
	recovered := connect()
	defer recovered.Close()
	if err := echo(recovered); err != nil {
		t.Fatalf("recovered exit did not take a new connection: %v", err)
	}
	checkPeers(address(portA), address(portB))
	post(tcpExitPolicyInput{}, http.StatusNoContent)
	if err := echo(peer); err != nil {
		t.Fatalf("policy rollback closed a previous stream: %v", err)
	}
}

package main

import (
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestFailoverCoalescesOnlyInFlight(t *testing.T) {
	original := dialNetworkTimeout
	defer func() { dialNetworkTimeout = original }()
	var n atomic.Int32
	entered, release := make(chan struct{}), make(chan struct{})
	dialNetworkTimeout = func(network, addr string, d time.Duration) (net.Conn, error) {
		if network != "tcp4" || d > 2*time.Second {
			t.Errorf("unexpected %s %v", network, d)
		}
		if n.Add(1) == 1 {
			close(entered)
			<-release
		}
		return nil, errors.New("fixture failure")
	}
	spec := failoverSpec{Targets: []failoverTarget{{TargetIP: "127.0.0.1", TargetPort: 1}, {TargetIP: "127.0.0.1", TargetPort: 2}}}
	p := &failoverProxy{spec: spec, done: make(chan struct{})}
	done := make(chan struct{})
	go func() { p.checkHealth(); close(done) }()
	<-entered
	var group sync.WaitGroup
	for i := 0; i < 48; i++ {
		group.Add(1)
		go func() { defer group.Done(); p.checkHealth() }()
	}
	group.Wait()
	if n.Load() != 1 {
		t.Error("duplicate health checks")
	}
	(&failoverProxy{spec: spec}).checkHealth()
	if n.Load() != 3 {
		t.Error("unrelated rule blocked")
	}
	close(release)
	<-done
	p.checkHealth()
	if n.Load() != 6 {
		t.Error("stale cached check")
	}
	close(p.done)
	p.checkHealth()
	if n.Load() != 6 {
		t.Error("probe after cancellation")
	}
}
func TestFailoverDiscardsStaleHealthFlight(t *testing.T) {
	original := dialNetworkTimeout
	defer func() { dialNetworkTimeout = original }()
	entered, release := make(chan struct{}), make(chan struct{})
	var destinations []string
	dialNetworkTimeout = func(network, addr string, d time.Duration) (net.Conn, error) {
		destinations = append(destinations, addr)
		if len(destinations) == 1 {
			close(entered)
			<-release
		}
		c1, c2 := net.Pipe()
		c2.Close()
		return c1, nil
	}
	endpoint := func(port int) failoverTarget { return failoverTarget{TargetIP: "127.0.0.1", TargetPort: port} }
	p := &failoverProxy{spec: failoverSpec{Targets: []failoverTarget{endpoint(1), endpoint(2)}}}
	done := make(chan struct{})
	go func() { p.checkHealth(); close(done) }()
	<-entered
	for i := 3; i <= 6; i++ {
		p.mu.Lock()
		p.replaceTargetsLocked(failoverSpec{Targets: []failoverTarget{endpoint(i)}})
		p.mu.Unlock()
		p.checkHealth()
	}
	close(release)
	<-done
	if len(destinations) != 2 || destinations[1] != "127.0.0.1:6" || !p.targetHealth[0] {
		t.Fatal(destinations, p.targetHealth)
	}
}

// A new business connection must be able to reach a recovered target while
// the last failure's probe is still waiting for a reply.
func TestFailoverRecoveryDuringHealthFlight(t *testing.T) {
	target, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	go func() {
		c, err := target.Accept()
		if err == nil {
			defer c.Close()
			_, _ = io.Copy(c, c)
		}
	}()
	p := &failoverProxy{targetHealth: []bool{false}, spec: failoverSpec{Strategy: "fallback", Targets: []failoverTarget{
		{TargetIP: "127.0.0.1", TargetPort: target.Addr().(*net.TCPAddr).Port},
	}}}
	original := dialNetworkTimeout
	waiting, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	dialNetworkTimeout = func(string, string, time.Duration) (net.Conn, error) {
		close(waiting)
		<-release
		return nil, errors.New("previous probe")
	}
	go func() { defer close(done); p.checkHealth() }()
	defer func() { close(release); <-done; dialNetworkTimeout = original }()
	<-waiting
	client, server := net.Pipe()
	defer client.Close()
	go p.handleConn(server)
	if err := client.SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Write([]byte{42}); err != nil {
		t.Fatal(err)
	}
	var data [1]byte
	if _, err := io.ReadFull(client, data[:]); err != nil || data[0] != 42 {
		t.Fatalf("recovery waited for the blocked health check: %v", err)
	}
}

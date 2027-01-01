package main

import (
	"errors"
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

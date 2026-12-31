package main

import (
	"net"
	"runtime"
	"sync"
	"testing"
	"time"
)

func TestFailoverConcurrentUpdate(t *testing.T) {
	ln, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	pair := []failoverTarget{{TargetIP: "127.0.0.1", TargetPort: port}, {TargetIP: "127.0.0.1", TargetPort: port}}
	p := &failoverProxy{spec: failoverSpec{Targets: pair}}
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for n := 0; n < 200; n++ {
			// Same locked spec replacement used by startFailoverProxyLocked. No persistence.
			p.mu.Lock()
			p.replaceTargetsLocked(failoverSpec{Targets: pair[:1+n%2]})
			p.mu.Unlock()
			runtime.Gosched()
			time.Sleep(time.Microsecond)
		}
	}()
	for n := 0; n < 5; n++ {
		c, b := net.Pipe()
		p.handleConn(c)
		b.Close()
	}
	wg.Wait()
}

func TestFailoverStaleFailureAfterReplacement(t *testing.T) {
	a, b := failoverTarget{TargetIP: "127.0.0.1", TargetPort: 1}, failoverTarget{TargetIP: "127.0.0.1", TargetPort: 2}
	for _, targets := range [][]failoverTarget{{b, a}, {b}, {a, b}} {
		p := &failoverProxy{spec: failoverSpec{Targets: []failoverTarget{a, b}}}
		attempts := failoverAttempts{tried: map[int]bool{}}
		_, i, n := p.pickTarget(nil, &attempts)
		if i != 0 || n != 2 {
			t.Fatal(i, n)
		}
		attempts.tried[i] = true
		p.mu.Lock()
		p.replaceTargetsLocked(failoverSpec{Targets: targets})
		p.mu.Unlock()
		p.markTargetFailure(attempts.generation, i, "delayed")
		target, j, size := p.pickTarget(nil, &attempts)
		if !p.targetHealth[0] || j != 0 || target != targets[0] || size != len(targets) {
			t.Fatalf("stale attempt affected new targets %v %v", target, p.targetHealth)
		}
	}
}

package main

import (
	"net"
	"os"
	"sync"
	"testing"
	"time"
)

type guardDeadlineConn struct {
	net.Conn
	deadlines []time.Time
}

func (c *guardDeadlineConn) SetReadDeadline(t time.Time) error {
	c.deadlines = append(c.deadlines, t)
	return nil
}
func (c *guardDeadlineConn) Read([]byte) (int, error) {
	if len(c.deadlines) == 1 {
		return 0, os.ErrDeadlineExceeded
	}
	return 0, net.ErrClosed
}

func TestGuardUDPTimeoutRechecksActivityAndOwner(t *testing.T) {
	for _, mode := range []string{"upload", "idle", "replaced", "cancelled"} {
		t.Run(mode, func(t *testing.T) {
			s := newProtocolGuardServer(guardRule{RuleID: 1})
			defer s.close()
			a, b := net.Pipe()
			defer b.Close()
			target := &guardDeadlineConn{Conn: a}
			current := &protocolGuardUDPSession{target: target, last: time.Now().Add(-time.Second)}
			if mode == "idle" {
				current.last = current.last.Add(-protocolGuardUDPIdleTimeout)
			}
			if mode == "replaced" {
				current.target = b
			}
			if mode == "cancelled" {
				s.close()
			}
			sessions := map[string]*protocolGuardUDPSession{"k": current}
			s.monitoringUDP.Store(1)
			s.copyUDPToClient("k", nil, target, sessions, &sync.Mutex{})
			if mode == "upload" {
				if len(target.deadlines) != 2 || !target.deadlines[1].Equal(current.last.Add(protocolGuardUDPIdleTimeout)) {
					t.Fatal(target.deadlines)
				}
			} else if len(target.deadlines) != 1 {
				t.Fatal(target.deadlines)
			}
			if mode == "replaced" {
				if sessions["k"] != current || s.monitoringUDP.Load() != 1 {
					t.Fatal("replacement lost")
				}
			} else if len(sessions) != 0 || s.monitoringUDP.Load() != 0 {
				t.Fatal("stale mapping")
			}
		})
	}
}

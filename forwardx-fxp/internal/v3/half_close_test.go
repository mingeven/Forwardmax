package v3

import (
	"bytes"
	"errors"
	"io"
	"net"
	"testing"
	"time"
)

// Hold the local Write return after the peer has read the complete logical FIN.
// The peer can already respond and close while the writer is still scheduled out.
type delayedFINConn struct {
	net.Conn
	release chan struct{}
}

func (c *delayedFINConn) Write(b []byte) (int, error) {
	n, err := c.Conn.Write(b)
	if err == nil && bytes.Equal(b, []byte{streamBytes, 0, 0, 0, 0}) {
		select {
		case <-c.release:
		case <-time.After(3 * time.Second):
			return n, io.ErrNoProgress
		}
	}
	return n, err
}

func TestSessionPeerCloseDuringCompletedFINWrite(t *testing.T) {
	raw, peer := net.Pipe()
	c := &delayedFINConn{raw, make(chan struct{})}
	client, server := NewSession(c, SessionOptions{Client: true}), NewSession(peer, SessionOptions{})
	defer func() { client.Close(); server.Close(); client.Wait(); server.Wait() }()
	a, err := client.Open()
	if err != nil {
		t.Fatal(err)
	}
	b, err := server.Accept()
	if err != nil {
		t.Fatal(err)
	}
	a.SetDeadline(time.Now().Add(4 * time.Second))
	b.SetDeadline(time.Now().Add(4 * time.Second))
	result := make(chan error, 1)
	go func() { _, err := a.Write(make([]byte, 4)); result <- err }()
	var fin [4]byte
	if _, err = io.ReadFull(b, fin[:]); err != nil || fin != [4]byte{} {
		t.Fatalf("peer FIN %v %v", fin, err)
	}
	if _, err = b.Write([]byte("reply")); err != nil {
		t.Fatal(err)
	}
	b.Close()
	waitSessionState(t, func() bool { client.mu.Lock(); defer client.mu.Unlock(); return a.remoteEOF })
	close(c.release)
	if err = <-result; err != nil {
		t.Errorf("peer received full FIN but Write returned %v", err)
	}
	got := make([]byte, 5)
	if _, err = io.ReadFull(a, got); err != nil || string(got) != "reply" {
		t.Errorf("reply=%q err=%v", got, err)
	}
	if _, err = a.Write([]byte("later")); !errors.Is(err, io.ErrClosedPipe) {
		t.Errorf("new write after FIN: %v", err)
	}
}

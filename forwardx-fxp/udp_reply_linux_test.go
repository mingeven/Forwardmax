package main

import (
	"golang.org/x/sys/unix"
	"net"
	"testing"
	"time"
)

func TestUDPDestinationBoundReply(t *testing.T) {
	for _, bind := range []string{"0.0.0.0", "127.0.0.1"} {
		t.Run(bind, func(t *testing.T) {
			l, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(bind)})
			if err != nil {
				t.Fatal(err)
			}
			defer l.Close()
			r, err := newUDPReceiver(l)
			if err != nil {
				t.Fatal(err)
			}
			c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			c.SetDeadline(time.Now().Add(2 * time.Second))
			l.SetDeadline(time.Now().Add(2 * time.Second))
			var old string
			ids := []byte{1}
			if bind == "0.0.0.0" {
				ids = append(ids, 2)
			}
			for _, id := range ids {
				dst := &net.UDPAddr{IP: net.IPv4(127, 0, 0, id), Port: l.LocalAddr().(*net.UDPAddr).Port}
				if _, err = c.WriteToUDP([]byte{id}, dst); err != nil {
					t.Fatal(err)
				}
				b := make([]byte, 64)
				n, remote, local, err := r.read(b)
				if err != nil || n != 1 || b[0] != id {
					t.Fatalf("read %d: %v", n, err)
				}
				key := clientSessionKey(remote, local)
				if key == old {
					t.Fatal("distinct destinations share a session")
				}
				old = key
				if _, err = replyFrom(local).write(l, b[:n], remote); err != nil {
					t.Fatal(err)
				}
				n, peer, err := c.ReadFromUDP(b)
				if err != nil || n != 1 || b[0] != id || !udpAddrEqual(peer, dst) {
					t.Fatalf("got %v, want %v: %v", peer, dst, err)
				}
			}
		})
	}
}
func TestUDPUnusablePacketInfo(t *testing.T) {
	for _, control := range [][]byte{nil, {1}, unix.PktInfo4(&unix.Inet4Pktinfo{}), unix.PktInfo4(&unix.Inet4Pktinfo{Addr: [4]byte{224, 0, 0, 1}})} {
		if _, ok := packetDestination(control); ok {
			t.Fatal("invalid reply source")
		}
	}
}

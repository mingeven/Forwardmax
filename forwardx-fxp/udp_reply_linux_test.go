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

func TestUDPSessionPeerSurvivesNextRead(t *testing.T) {
	l, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	r, err := newUDPReceiver(l)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	l.SetDeadline(deadline)
	dst := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 2), Port: l.LocalAddr().(*net.UDPAddr).Port}
	var clients [2]*net.UDPConn
	var peers [2]*net.UDPAddr
	var replies [2]udpReply
	var buf [10]byte
	for i := range clients {
		c, err := net.DialUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, byte(i+3))}, dst)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		c.SetDeadline(deadline)
		clients[i] = c
		if _, err := c.Write([]byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
		n, addr, local, err := r.read(buf[:])
		if err != nil || n != 1 || buf[0] != byte(i) {
			t.Fatalf("read %d: %v", i, err)
		}
		peers[i], replies[i] = sessionUDPAddr(addr), replyFrom(local)
	}
	for i, c := range clients {
		if !udpAddrEqual(peers[i], c.LocalAddr().(*net.UDPAddr)) {
			t.Fatalf("session %d address changed", i)
		}
		if _, err := replies[i].write(l, []byte{byte(i)}, peers[i]); err != nil {
			t.Fatal(err)
		}
		if n, err := c.Read(buf[:]); err != nil || n != 1 || buf[0] != byte(i) {
			t.Fatalf("reply %d: %v", i, err)
		}
	}
}

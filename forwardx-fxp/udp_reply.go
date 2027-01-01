package main

import (
	"encoding/binary"
	"net"
)

// One per listening socket. The control buffer belongs to its sole read loop.
type udpReceiver struct {
	conn *net.UDPConn
	oob  []byte
	// Borrowed only until the next read. A new session takes a private copy.
	peer net.UDPAddr
	ip   [4]byte
}

func sessionUDPAddr(addr *net.UDPAddr) *net.UDPAddr {
	return net.UDPAddrFromAddrPort(addr.AddrPort())
}

// Store immutable ancillary data once per session, never a slice of the read buffer.
type udpReply struct {
	source [4]byte
	oob    []byte
}

func (r udpReply) write(c *net.UDPConn, payload []byte, peer *net.UDPAddr) (int, error) {
	if len(r.oob) == 0 {
		return c.WriteToUDP(payload, peer)
	}
	n, _, err := c.WriteMsgUDPAddrPort(payload, r.oob, peer.AddrPort())
	return n, err
}

// These are private map keys, never protocol headers. UDP4 sockets supply
// a four-byte address or its equivalent IPv4-mapped representation.
func putUDP4Peer(dst []byte, peer *net.UDPAddr) {
	copy(dst[:4], peer.IP.To4())
	binary.BigEndian.PutUint16(dst[4:6], uint16(peer.Port))
}

func clientSessionKey(peer *net.UDPAddr, local [4]byte) string {
	// A client may use the same source tuple to reach several local aliases.
	var key [10]byte
	putUDP4Peer(key[:], peer)
	copy(key[6:], local[:])
	return string(key[:])
}

package main

import "net"

// One per listening socket. The control buffer belongs to its sole read loop.
type udpReceiver struct {
	conn *net.UDPConn
	oob  []byte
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
	n, _, err := c.WriteMsgUDP(payload, r.oob, peer)
	return n, err
}

func clientSessionKey(peer *net.UDPAddr, local [4]byte) string {
	// A client may use the same source tuple to reach several local aliases.
	return peer.String() + string(local[:])
}

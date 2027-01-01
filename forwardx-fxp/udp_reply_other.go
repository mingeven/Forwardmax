//go:build !linux

package main

import "net"

// Preserve the existing non-Linux path. IP_PKTINFO layout is OS-specific.
func newUDPReceiver(c *net.UDPConn) (udpReceiver, error) { return udpReceiver{conn: c}, nil }
func (r udpReceiver) read(buf []byte) (int, *net.UDPAddr, [4]byte, error) {
	n, peer, err := r.conn.ReadFromUDP(buf)
	return n, peer, [4]byte{}, err
}
func replyFrom(local [4]byte) udpReply { return udpReply{source: local} }

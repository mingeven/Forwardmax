package main

import (
	"net"

	"golang.org/x/sys/unix"
)

func newUDPReceiver(c *net.UDPConn) (udpReceiver, error) {
	r := udpReceiver{conn: c}
	if !c.LocalAddr().(*net.UDPAddr).IP.IsUnspecified() {
		return r, nil
	}
	raw, err := c.SyscallConn()
	if err != nil {
		return r, err
	}
	var setErr error
	if err = raw.Control(func(fd uintptr) {
		setErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_PKTINFO, 1)
	}); err != nil {
		return r, err
	}
	if setErr != nil {
		return r, setErr
	}
	r.oob = make([]byte, unix.CmsgSpace(unix.SizeofInet4Pktinfo))
	return r, nil
}

func (r *udpReceiver) read(buf []byte) (int, *net.UDPAddr, [4]byte, error) {
	if r.oob == nil {
		n, addr, err := r.conn.ReadFromUDP(buf)
		return n, addr, [4]byte{}, err
	}
	for {
		n, m, flags, addr, err := r.conn.ReadMsgUDPAddrPort(buf, r.oob)
		if err != nil {
			return 0, nil, [4]byte{}, err
		}
		if flags&unix.MSG_CTRUNC == 0 {
			if dst, ok := packetDestination(r.oob[:m]); ok {
				// Only udp4 sockets enable IP_PKTINFO. Keep the address local
				// to this serial read loop, never in a session or a worker.
				r.ip = addr.Addr().As4()
				r.peer.IP = r.ip[:]
				r.peer.Port = int(addr.Port())
				return n, &r.peer, dst, nil
			}
		}
		// A missing/unusable destination must not silently change the reply source.
		fxpUDPDropLog.Printf("udp missing local IPv4 destination; datagram dropped")
	}
}

func packetDestination(control []byte) ([4]byte, bool) {
	for len(control) > 0 {
		h, b, rest, err := unix.ParseOneSocketControlMessage(control)
		if err != nil {
			break
		}
		if h.Level == unix.IPPROTO_IP && h.Type == unix.IP_PKTINFO && len(b) == unix.SizeofInet4Pktinfo {
			// Linux in_pktinfo.ipi_addr is the IPv4 header destination after DNAT.
			dst := [4]byte(b[8:12])
			ip := net.IP(dst[:])
			return dst, ip.IsGlobalUnicast() || ip.IsLoopback() || ip.IsLinkLocalUnicast()
		}
		control = rest
	}
	return [4]byte{}, false
}

func replyFrom(local [4]byte) udpReply {
	r := udpReply{source: local}
	if local != ([4]byte{}) {
		// Do not pin ifindex. Linux would prefer the interface primary
		// address over the alias, and routing may be asymmetric.
		r.oob = unix.PktInfo4(&unix.Inet4Pktinfo{Spec_dst: local})
	}
	return r
}

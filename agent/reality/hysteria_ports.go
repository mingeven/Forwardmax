package reality

import (
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"
)

const MaxHysteriaHopPorts = 8
const maxHopPeers = 256
const hopDatagramSize = 4096

// A rule owns actual UDP sockets. Hysteria receives QUIC unchanged over
// loopback, so its normal migration and fixed TCP relay still apply.
type hysteriaHop struct {
	listeners []*net.UDPConn
	observed  [MaxHysteriaHopPorts]atomic.Uint64
	backend   *net.UDPAddr
	mu        sync.Mutex
	closed    bool
	peers     map[hopPeer]*net.UDPConn
	workers   sync.WaitGroup
}

type hopPeer struct {
	listener int
	peer     netip.AddrPort
}

func listenHysteriaPorts(ip string, start, count int) ([]*net.UDPConn, error) {
	listeners := make([]*net.UDPConn, 0, count)
	for i := 0; i < count; i++ {
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.ParseIP(ip).To4(), Port: start + i})
		if err != nil {
			for _, opened := range listeners {
				_ = opened.Close()
			}
			return nil, err
		}
		listeners = append(listeners, conn)
	}
	return listeners, nil
}

func startHysteriaHop(listeners []*net.UDPConn, backendPort int) *hysteriaHop {
	h := &hysteriaHop{listeners: listeners, backend: &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: backendPort},
		peers: make(map[hopPeer]*net.UDPConn)}
	for index, socket := range listeners {
		h.workers.Add(1)
		go h.read(index, socket)
	}
	return h
}

func (h *hysteriaHop) read(index int, public *net.UDPConn) {
	defer h.workers.Done()
	buffer := make([]byte, hopDatagramSize+1)
	for {
		size, source, err := public.ReadFromUDPAddrPort(buffer)
		if err != nil {
			return
		}
		if size == 0 || size > hopDatagramSize {
			continue
		}
		peer := hopPeer{index, source}
		backend := h.peer(peer, public)
		if backend != nil {
			if _, err := backend.Write(buffer[:size]); err == nil {
				h.observed[index].Add(1)
			}
		}
	}
}

func (h *hysteriaHop) peer(peer hopPeer, public *net.UDPConn) *net.UDPConn {
	h.mu.Lock()
	defer h.mu.Unlock()
	if connection := h.peers[peer]; connection != nil {
		return connection
	}
	if h.closed || len(h.peers) >= maxHopPeers {
		return nil
	}
	connection, err := net.DialUDP("udp4", nil, h.backend)
	if err != nil {
		return nil
	}
	h.peers[peer] = connection
	h.workers.Add(1)
	go func() {
		defer h.workers.Done()
		defer func() {
			h.mu.Lock()
			delete(h.peers, peer)
			h.mu.Unlock()
			_ = connection.Close()
		}()
		buffer := make([]byte, hopDatagramSize+1)
		for {
			_ = connection.SetReadDeadline(time.Now().Add(90 * time.Second))
			size, err := connection.Read(buffer)
			if err != nil {
				return
			}
			if size <= hopDatagramSize {
				_, _ = public.WriteToUDPAddrPort(buffer[:size], peer.peer)
			}
		}
	}()
	return connection
}

func (h *hysteriaHop) close() {
	h.mu.Lock()
	h.closed = true
	for _, public := range h.listeners {
		_ = public.Close()
	}
	for _, peer := range h.peers {
		_ = peer.Close()
	}
	h.mu.Unlock()
	h.workers.Wait()
}

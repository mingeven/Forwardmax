package main

import (
	"net"
	"sort"
	"sync"

	"golang.org/x/sys/unix"
)

type guardTCPMonitor struct {
	sync.Mutex
	clients       map[*net.TCPConn]guardTCPBaseline
	nextHops      map[string]int
	untrackedHops int
}

// The dialed socket supplies the next hop. Configuration and resolution alone
// cannot tell which address an established connection used.
func (monitor *guardTCPMonitor) trackNextHop(conn net.Conn) func() {
	addr, ok := conn.RemoteAddr().(*net.TCPAddr)
	if !ok || addr.IP.To4() == nil {
		return func() {}
	}
	key := addr.String()
	monitor.Lock()
	if monitor.nextHops[key] == 0 && len(monitor.nextHops) >= 16 {
		monitor.untrackedHops++
		monitor.Unlock()
		return func() {
			monitor.Lock()
			monitor.untrackedHops--
			monitor.Unlock()
		}
	}
	if monitor.nextHops == nil {
		monitor.nextHops = make(map[string]int)
	}
	monitor.nextHops[key]++
	monitor.Unlock()
	return func() {
		monitor.Lock()
		monitor.nextHops[key]--
		if monitor.nextHops[key] == 0 {
			delete(monitor.nextHops, key)
		}
		monitor.Unlock()
	}
}

func (monitor *guardTCPMonitor) observedNextHops() []string {
	monitor.Lock()
	defer monitor.Unlock()
	if monitor.untrackedHops > 0 || len(monitor.nextHops) == 0 {
		return nil
	}
	peers := make([]string, 0, len(monitor.nextHops))
	for peer := range monitor.nextHops {
		peers = append(peers, peer)
	}
	sort.Strings(peers)
	return peers
}

type guardTCPBaseline struct {
	retransmits uint32
	sampled     bool
}

func (monitor *guardTCPMonitor) track(conn net.Conn) func() {
	client, ok := conn.(*net.TCPConn)
	if !ok {
		return func() {}
	}
	remote, ok := client.RemoteAddr().(*net.TCPAddr)
	if !ok || remote.IP.To4() == nil {
		return func() {}
	}
	monitor.Lock()
	if len(monitor.clients) >= 512 {
		monitor.Unlock()
		return func() {}
	}
	if monitor.clients == nil {
		monitor.clients = make(map[*net.TCPConn]guardTCPBaseline)
	}
	monitor.clients[client] = guardTCPBaseline{}
	monitor.Unlock()
	return func() {
		monitor.Lock()
		delete(monitor.clients, client)
		monitor.Unlock()
	}
}

func (monitor *guardTCPMonitor) sample() *monitoringTCPLeg {
	monitor.Lock()
	defer monitor.Unlock()
	var leg monitoringTCPLeg
	var knownRTT, totalRTT, retransmits, comparable uint64
	for conn, previous := range monitor.clients {
		raw, err := conn.SyscallConn()
		if err != nil {
			continue
		}
		var info *unix.TCPInfo
		if err := raw.Control(func(fd uintptr) {
			info, _ = unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO)
		}); err != nil || info == nil || info.State != 1 { // TCP_ESTABLISHED
			continue
		}
		leg.Sockets++
		leg.SendQueueBytes += uint64(info.Notsent_bytes)
		if previous.sampled && info.Total_retrans >= previous.retransmits {
			retransmits += uint64(info.Total_retrans - previous.retransmits)
			comparable++
		}
		monitor.clients[conn] = guardTCPBaseline{retransmits: info.Total_retrans, sampled: true}
		if info.Rtt > 0 {
			totalRTT += uint64(info.Rtt)
			knownRTT++
		}
	}
	if leg.Sockets == 0 {
		return nil
	}
	if knownRTT > 0 {
		value := float64(totalRTT) / float64(knownRTT) / 1000
		leg.RTTMs = &value
	}
	if comparable > 0 {
		leg.Retransmits = &retransmits
	}
	return &leg
}

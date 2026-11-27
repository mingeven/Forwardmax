package main

import (
	"encoding/binary"
	"errors"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

type monitoringTCPLeg struct {
	Sockets        uint64   `json:"sockets"`
	SendQueueBytes uint64   `json:"sendQueueBytes"`
	RTTMs          *float64 `json:"rttMs,omitempty"`
	Retransmits    *uint64  `json:"retransmits,omitempty"`
}

type monitoringTCPBinding struct {
	rule  int
	port  uint16
	epoch string
}

type monitoringTCPFlow struct {
	cookie  uint64
	rttUS   uint32
	queue   uint32
	retrans uint32
}

type monitoringTCPKey struct {
	rule   int
	epoch  string
	cookie uint64
}

// Only the sampler goroutine owns this baseline. A failed or partial dump
// discards it; data after a gap cannot be interpreted as an interval delta.
var monitoringTCPPrevious map[monitoringTCPKey]uint32

func monitoringIPMapped(ip []byte) bool {
	for _, part := range ip[:10] {
		if part != 0 {
			return false
		}
	}
	return ip[10] == 0xff && ip[11] == 0xff
}

type monitoringTCPDumpResult struct {
	flows     map[uint16][]monitoringTCPFlow
	listeners map[uint16]int
	invalid   map[uint16]bool
}

func monitoringTCPDump(bindings map[uint16][]monitoringTCPBinding, family byte) (*monitoringTCPDumpResult, error) {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, unix.NETLINK_SOCK_DIAG)
	if err != nil {
		return nil, err
	}
	defer unix.Close(fd)
	request := make([]byte, 72)
	order := binary.NativeEndian
	order.PutUint32(request[0:4], uint32(len(request)))
	order.PutUint16(request[4:6], unix.SOCK_DIAG_BY_FAMILY)
	order.PutUint16(request[6:8], unix.NLM_F_REQUEST|unix.NLM_F_DUMP)
	order.PutUint32(request[8:12], 1)
	request[16], request[17], request[18] = family, unix.IPPROTO_TCP, 1<<1 // INET_DIAG_INFO
	order.PutUint32(request[20:24], 1<<1|1<<10)                            // TCP_ESTABLISHED, TCP_LISTEN
	if err := unix.Sendto(fd, request, 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}); err != nil {
		return nil, errors.New("incomplete TCP diagnosis")
	}

	deadline := time.Now().Add(180 * time.Millisecond)
	buffer := make([]byte, 64<<10)
	flows := make(map[uint16][]monitoringTCPFlow)
	listeners := make(map[uint16]int)
	invalid := make(map[uint16]bool)
	seen := 0
	for time.Now().Before(deadline) {
		poll := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		if ready, err := unix.Poll(poll, max(1, int(time.Until(deadline).Milliseconds()))); err != nil || ready == 0 {
			return nil, errors.New("incomplete TCP diagnosis")
		}
		n, _, flags, sender, err := unix.Recvmsg(fd, buffer, nil, 0)
		from, kernel := sender.(*unix.SockaddrNetlink)
		if err != nil || flags&unix.MSG_TRUNC != 0 || !kernel || from.Pid != 0 {
			return nil, errors.New("incomplete TCP diagnosis")
		}
		messages, err := syscall.ParseNetlinkMessage(buffer[:n])
		if err != nil {
			return nil, errors.New("incomplete TCP diagnosis")
		}
		for _, message := range messages {
			if message.Header.Seq != 1 || message.Header.Flags&unix.NLM_F_DUMP_INTR != 0 {
				return nil, errors.New("incomplete TCP diagnosis")
			}
			switch message.Header.Type {
			case unix.NLMSG_ERROR:
				if len(message.Data) >= 4 {
					code := int32(order.Uint32(message.Data[:4]))
					if code < 0 {
						return nil, syscall.Errno(-code)
					}
				}
				return nil, errors.New("invalid netlink error")
			case unix.NLMSG_DONE:
				if len(message.Data) >= 4 && order.Uint32(message.Data[:4]) != 0 {
					return nil, errors.New("incomplete TCP diagnosis")
				}
				return &monitoringTCPDumpResult{flows, listeners, invalid}, nil
			case unix.SOCK_DIAG_BY_FAMILY:
				seen++
				if seen > 65_536 || len(message.Data) < 72 {
					return nil, errors.New("incomplete TCP diagnosis")
				}
				port := binary.BigEndian.Uint16(message.Data[4:6])
				if len(bindings[port]) != 1 {
					continue
				}
				if message.Data[1] == 10 {
					listeners[port]++
					continue
				}
				if message.Data[1] != 1 {
					continue
				}
				if family == unix.AF_INET6 && (!monitoringIPMapped(message.Data[8:24]) || !monitoringIPMapped(message.Data[24:40])) {
					continue
				}
				flow, ok := parseMonitoringTCPFlow(message.Data)
				invalid[port] = invalid[port] || !ok || len(flows[port]) >= 4096
				if !invalid[port] {
					flows[port] = append(flows[port], flow)
				}
			}
		}
	}
	return nil, errors.New("incomplete TCP diagnosis")
}

func parseMonitoringTCPFlow(data []byte) (monitoringTCPFlow, bool) {
	order := binary.NativeEndian
	local := monitoringTCPFlow{cookie: order.Uint64(data[44:52])}
	for attrs := data[72:]; len(attrs) >= 4; {
		length := int(order.Uint16(attrs[:2]))
		if length < 4 || length > len(attrs) {
			break
		}
		kind := order.Uint16(attrs[2:4]) & 0x3fff
		if kind == 2 { // INET_DIAG_INFO, struct tcp_info
			info := attrs[4:length]
			rtt := int(unsafe.Offsetof(unix.TCPInfo{}.Rtt))
			retrans := int(unsafe.Offsetof(unix.TCPInfo{}.Total_retrans))
			queue := int(unsafe.Offsetof(unix.TCPInfo{}.Notsent_bytes))
			if len(info) < queue+4 || local.cookie == ^uint64(0) {
				break
			}
			local.rttUS, local.retrans, local.queue = order.Uint32(info[rtt:]), order.Uint32(info[retrans:]), order.Uint32(info[queue:])
			return local, true
		}
		aligned := (length + 3) &^ 3
		if aligned > len(attrs) {
			break
		}
		attrs = attrs[aligned:]
	}
	return monitoringTCPFlow{}, false
}

func monitoringRuleTCP(bindings map[uint16][]monitoringTCPBinding) map[int]monitoringTCPLeg {
	if len(bindings) == 0 {
		monitoringTCPPrevious = nil
		return nil
	}
	ipv4, err := monitoringTCPDump(bindings, unix.AF_INET)
	if err != nil {
		monitoringTCPPrevious = nil
		return nil
	}
	latest := make(map[monitoringTCPKey]uint32)
	result := make(map[int]monitoringTCPLeg)
	// Linux can expose an IPv4 connection as an IPv4-mapped AF_INET6 socket
	// on a dual-stack listener. Only mapped peer and local addresses qualify.
	mapped, _ := monitoringTCPDump(bindings, unix.AF_INET6)
	for port := range bindings {
		flows := ipv4.flows[port]
		listeners := ipv4.listeners[port]
		invalid := ipv4.invalid[port]
		if mapped != nil {
			flows = append(flows, mapped.flows[port]...)
			listeners += mapped.listeners[port]
			invalid = invalid || mapped.invalid[port]
		}
		if listeners != 1 || invalid || len(flows) == 0 {
			continue
		}
		binding := bindings[port][0]
		if len(latest)+len(flows) > 8192 {
			monitoringTCPPrevious = nil
			return nil
		}
		var rtt, queue, retransmits, knownRTT, comparable uint64
		for _, flow := range flows {
			key := monitoringTCPKey{binding.rule, binding.epoch, flow.cookie}
			if previous, exists := monitoringTCPPrevious[key]; exists && flow.retrans >= previous {
				retransmits += uint64(flow.retrans - previous)
				comparable++
			}
			latest[key] = flow.retrans
			queue += uint64(flow.queue)
			if flow.rttUS != 0 {
				rtt += uint64(flow.rttUS)
				knownRTT++
			}
		}
		view := monitoringTCPLeg{Sockets: uint64(len(flows)), SendQueueBytes: queue}
		if knownRTT != 0 {
			value := float64(rtt) / float64(knownRTT) / 1000
			view.RTTMs = &value
		}
		if comparable > 0 {
			view.Retransmits = &retransmits
		}
		result[binding.rule] = view
	}
	monitoringTCPPrevious = latest
	return result
}

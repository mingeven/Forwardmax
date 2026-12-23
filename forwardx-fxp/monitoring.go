package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type fxpEntryMonitor struct {
	rule, port, tunnel                   int
	epoch                                string
	in, out, tcp                         atomic.Uint64
	udp, failures                        atomic.Uint64
	udpIn, udpOut, packetsIn, packetsOut atomic.Uint64
	hasUDP                               bool
	peersMu                              sync.Mutex
	peers                                map[string]int
}

var fxpEntryMonitors = struct {
	sync.RWMutex
	entries map[*fxpEntryMonitor]struct{}
}{entries: map[*fxpEntryMonitor]struct{}{}}

var fxpMonitorSequence atomic.Uint64

func newFXPEntryMonitor(cfg config) *fxpEntryMonitor {
	epoch := sha256.Sum256([]byte(fmt.Sprintf("%d:%d:%d", os.Getpid(), time.Now().UnixNano(), fxpMonitorSequence.Add(1))))
	return &fxpEntryMonitor{rule: cfg.RuleID, port: cfg.ListenPort, tunnel: cfg.TunnelID,
		epoch: hex.EncodeToString(epoch[:]), hasUDP: protocolHas(cfg, "udp"), peers: make(map[string]int)}
}

func (monitor *fxpEntryMonitor) addPeer(conn net.Conn) func() {
	if monitor == nil {
		return func() {}
	}
	address, ok := conn.RemoteAddr().(*net.TCPAddr)
	if !ok || address.IP.To4() == nil {
		return func() {}
	}
	key := address.String()
	monitor.peersMu.Lock()
	if monitor.peers[key] == 0 && len(monitor.peers) >= 16 {
		monitor.peersMu.Unlock()
		return func() {}
	}
	monitor.peers[key]++
	monitor.peersMu.Unlock()
	return func() {
		monitor.peersMu.Lock()
		monitor.peers[key]--
		if monitor.peers[key] == 0 {
			delete(monitor.peers, key)
		}
		monitor.peersMu.Unlock()
	}
}

type fxpDatagrams struct {
	RX         uint64 `json:"rx"`
	TX         uint64 `json:"tx"`
	PacketsIn  uint64 `json:"packetsIn"`
	PacketsOut uint64 `json:"packetsOut"`
}

type fxpMonitorRow struct {
	Datagrams *fxpDatagrams `json:"udp,omitempty"`
	Rule      int           `json:"ruleId"`
	Port      int           `json:"port"`
	Tunnel    int           `json:"tunnelId"`
	Epoch     string        `json:"epoch"`
	In        uint64        `json:"rx"`
	Out       uint64        `json:"tx"`
	TCP       uint64        `json:"currentTCP"`
	UDP       *uint64       `json:"udpAssociations,omitempty"`
	Failures  uint64        `json:"failures"`
	Peers     []string      `json:"tcpPeers,omitempty"`
}

func fxpMonitoringRows() []fxpMonitorRow {
	rows := make([]fxpMonitorRow, 0)
	fxpEntryMonitors.RLock()
	defer fxpEntryMonitors.RUnlock()
	for monitor := range fxpEntryMonitors.entries {
		if monitor.rule <= 0 {
			continue
		}
		row := fxpMonitorRow{Rule: monitor.rule, Port: monitor.port, Tunnel: monitor.tunnel, Epoch: monitor.epoch,
			In: monitor.in.Load(), Out: monitor.out.Load(), TCP: monitor.tcp.Load(), Failures: monitor.failures.Load()}
		if monitor.hasUDP {
			value := monitor.udp.Load()
			row.UDP = &value
			row.Datagrams = &fxpDatagrams{monitor.udpIn.Load(), monitor.udpOut.Load(), monitor.packetsIn.Load(), monitor.packetsOut.Load()}
			row.In += row.Datagrams.RX
			row.Out += row.Datagrams.TX
		}
		monitor.peersMu.Lock()
		for peer := range monitor.peers {
			row.Peers = append(row.Peers, peer)
		}
		monitor.peersMu.Unlock()
		sort.Strings(row.Peers)
		rows = append(rows, row)
	}
	return rows
}

func startFXPMonitoring(configPath string) func() {
	socketPath := configPath + ".monitor.sock"
	if info, err := os.Lstat(socketPath); err == nil && info.Mode()&os.ModeSocket != 0 {
		conn, dialErr := net.DialTimeout("unix", socketPath, 150*time.Millisecond)
		if dialErr == nil {
			_ = conn.Close()
		} else if errors.Is(dialErr, syscall.ECONNREFUSED) {
			_ = os.Remove(socketPath)
		}
	}
	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		log.Printf("entry monitoring unavailable: %v", err)
		return func() {}
	}
	if err := os.Chmod(socketPath, 0600); err != nil {
		_ = listener.Close()
		log.Printf("entry monitoring socket permissions: %v", err)
		return func() {}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /counters", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(fxpMonitoringRows())
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: time.Second, WriteTimeout: time.Second, MaxHeaderBytes: 4096}
	go func() { _ = server.Serve(listener) }()
	return func() { _ = server.Close() }
}

package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"
)

type fxpMonitoringRow struct {
	Datagrams *protocolCounter `json:"udp,omitempty"`
	Rule      int              `json:"ruleId"`
	Port      int              `json:"port"`
	Tunnel    int              `json:"tunnelId"`
	Epoch     string           `json:"epoch"`
	In        uint64           `json:"rx"`
	Out       uint64           `json:"tx"`
	TCP       *uint64          `json:"currentTCP"`
	UDP       *uint64          `json:"udpAssociations"`
	Failures  *uint64          `json:"failures"`
	Peers     []string         `json:"tcpPeers"`
}

func readFXPMonitoring(ctx context.Context, socket string) []fxpMonitoringRow {
	info, err := os.Lstat(socket)
	if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0600 {
		return nil
	}
	api, closeIdle := localGostAPI(socket)
	defer closeIdle()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://localhost/counters", nil)
	if err != nil {
		return nil
	}
	resp, err := api.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	const limit = 512 << 10
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	var rows []fxpMonitoringRow
	if err != nil || len(raw) > limit || json.Unmarshal(raw, &rows) != nil || len(rows) > 512 {
		return nil
	}
	return rows
}

func fxpNativeMonitoring(states []localRuleState, next *int) map[string]nativeTrafficSample {
	expected := make(map[int]localRuleState)
	tunnels := make(map[int]bool)
	for _, state := range uniqueTrafficOwners(states) {
		if strings.EqualFold(state.ForwardType, "forwardx") || strings.EqualFold(state.ForwardType, "fxp") {
			expected[parseStatePort(state.Port)] = state
			tunnels[state.TunnelID] = true
		}
	}
	if len(expected) == 0 {
		return nil
	}
	paths := map[string]struct{}{}
	fxpMu.Lock()
	for _, process := range fxpServers {
		if process != nil && process.configPath != "" && tunnels[process.spec.TunnelID] &&
			(strings.EqualFold(process.spec.Role, "entry") || isFXPEntryGroup(process.spec)) {
			paths[process.configPath+".monitor.sock"] = struct{}{}
		}
	}
	fxpMu.Unlock()
	sockets := make([]string, 0, len(paths))
	for path := range paths {
		sockets = append(sockets, path)
	}
	sort.Strings(sockets)
	result := make(map[string]nativeTrafficSample, len(expected))
	duplicate := make(map[string]bool)
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	deadline, _ := ctx.Deadline()
	for i := 0; i < min(64, len(sockets)); i++ {
		// Keep the per-socket timeout intact. Don't skip a socket just
		// because the prior attempts used up this round's wall time.
		if ctx.Err() != nil || time.Until(deadline) < 85*time.Millisecond {
			break
		}
		index := *next % len(sockets)
		path := sockets[index]
		*next = (index + 1) % len(sockets)
		socketCtx, stop := context.WithTimeout(ctx, 85*time.Millisecond)
		rows := readFXPMonitoring(socketCtx, path)
		stop()
		for _, row := range rows {
			state, ok := expected[row.Port]
			_, epochErr := hex.DecodeString(row.Epoch)
			if !ok || row.Port <= 0 || row.Rule != state.RuleID || row.Tunnel != state.TunnelID ||
				len(row.Epoch) != 64 || epochErr != nil {
				continue
			}
			if _, exists := result[state.Port]; exists {
				duplicate[state.Port] = true
			}
			peers := make([]string, 0, min(len(row.Peers), 16))
			for _, addr := range row.Peers[:min(len(row.Peers), 16)] {
				host, port, err := net.SplitHostPort(addr)
				if err == nil && net.ParseIP(host).To4() != nil && parseStatePort(port) > 0 {
					peers = append(peers, addr)
				}
			}
			var tcp, udp *protocolCounter
			switch normalizeRuntimeProtocol(state.Protocol) {
			case "udp":
				if row.UDP == nil {
					continue
				}
				udp = &protocolCounter{RX: row.In, TX: row.Out}
				if row.Datagrams != nil && row.Datagrams.RX == row.In && row.Datagrams.TX == row.Out {
					udp = row.Datagrams
				}
				row.TCP = nil
			case "both":
				if row.UDP == nil {
					continue
				}
				if d := row.Datagrams; d != nil && d.RX <= row.In && d.TX <= row.Out {
					udp = d
					tcp = &protocolCounter{RX: row.In - d.RX, TX: row.Out - d.TX}
				}
			case "tcp":
				if row.UDP != nil {
					continue
				}
				tcp = &protocolCounter{RX: row.In, TX: row.Out}
			}
			result[state.Port] = nativeTrafficSample{
				ruleID: row.Rule, tcp: tcp, udp: udp,
				counters: trafficCounters{In: row.In, Out: row.Out}, epoch: row.Epoch,
				source: "fxp-entry-v1", currentTCP: row.TCP, udpAssociations: row.UDP,
				failures: row.Failures, tcpPeers: peers,
			}
		}
	}
	for port := range duplicate {
		delete(result, port)
	}
	return result
}

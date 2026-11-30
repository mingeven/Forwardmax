package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"sync/atomic"
	"time"
)

var tcpExitResilience = productionExitExecution || (isolatedExitExecution && os.Getenv("FORWARDMAX_ISOLATED_EXIT_RESILIENCE") == "1")

type localExitReport struct {
	TunnelID  int             `json:"tunnelId"`
	State     string          `json:"state"`
	Since     int64           `json:"since,omitempty"`
	Faults    json.RawMessage `json:"faults"`
	Endpoints json.RawMessage `json:"endpoints"`
}

var latestExitReports atomic.Pointer[[]localExitReport]
var nextExitReportAt atomic.Int64

// An entry can keep forwarding during a transport outage. Keep the bounded
// presence lane available for a fresh lease once connectivity returns.
// Control-plane HTTP responses retain normal retry and throttling behavior.
func resilientPresenceRetryDelay(enabled bool, err error, fallback time.Duration) time.Duration {
	if !enabled {
		return fallback
	}
	var statusErr agentHTTPStatusError
	if errors.As(err, &statusErr) {
		return fallback
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) || errors.Is(err, context.DeadlineExceeded) {
		return min(agentPresenceInterval, fallback)
	}
	return fallback
}

type resilientTunnelSocket struct {
	id   int
	path string
}

func exitFenceDirectory() string { return filepath.Join(persistentRuntimeDir, "exit-resilience") }

func ownedResilientTunnels() []resilientTunnelSocket {
	fxpMu.Lock()
	var paths []resilientTunnelSocket
	for _, process := range fxpServers {
		spec := process.spec
		if normalizeFXPTransportVersion(spec.TransportVersion) == "v1" && spec.TunnelID > 0 && isFXPEntryGroup(spec) && process.configPath == fxpConfigPath(spec) {
			paths = append(paths, resilientTunnelSocket{spec.TunnelID, process.configPath + ".sock"})
		}
	}
	fxpMu.Unlock()
	owned := paths[:0]
	for _, socket := range paths {
		fence := filepath.Join(exitFenceDirectory(), "tunnel-"+strconv.Itoa(socket.id)+".managed")
		// Include unreadable ownership so an authenticated clear can repair it.
		_, err := os.Lstat(fence)
		if !errors.Is(err, os.ErrNotExist) {
			owned = append(owned, socket)
		} else if info, err := os.Lstat(socket.path + ".exit-policy.json"); err == nil && info.Mode().IsRegular() && info.Mode().Perm() == 0600 {
			owned = append(owned, socket)
		}
	}
	sort.Slice(owned, func(i, j int) bool { return owned[i].id < owned[j].id })
	return owned
}

func runTCPExitResilienceReports() {
	for {
		tunnels := ownedResilientTunnels()
		reports := make([]localExitReport, 0, min(8, len(tunnels)))
		for _, tunnel := range tunnels[:min(8, len(tunnels))] {
			if report := readLocalExitReport(tunnel.id, tunnel.path); report != nil {
				reports = append(reports, *report)
			}
		}
		latestExitReports.Store(&reports)
		time.Sleep(5 * time.Second)
	}
}

func readLocalExitReport(tunnel int, path string) *localExitReport {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 600 * time.Millisecond}
	response, err := client.Get("http://unix/tcp-exit-faults")
	if err != nil {
		return nil
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil
	}
	var report localExitReport
	if err := json.NewDecoder(io.LimitReader(response.Body, 12<<10)).Decode(&report); err != nil {
		return nil
	}
	report.TunnelID = tunnel
	return &report
}

func addExitResilienceToPresence(payload map[string]any, now time.Time) {
	payload["exitResilienceCapability"] = true
	rows := latestExitReports.Load()
	if rows == nil || len(*rows) == 0 {
		return
	}
	deadline := nextExitReportAt.Load()
	if now.UnixMilli() >= deadline && nextExitReportAt.CompareAndSwap(deadline, now.Add(5*time.Second).UnixMilli()) {
		payload["exitResilienceReports"] = *rows
	}
}

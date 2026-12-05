package main

import (
	"bufio"
	"context"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

type diagnosticInterface struct {
	Name      string   `json:"name"`
	Up        bool     `json:"up"`
	Carrier   string   `json:"carrier"`
	Addresses []string `json:"addresses"`
	RPFilter  string   `json:"rpFilter"`
}

type networkDiagnosticReport struct {
	ID         string                `json:"id"`
	Interfaces []diagnosticInterface `json:"interfaces"`
	Default    []string              `json:"defaultRoute"`
	Rules      []string              `json:"rules"`
	Routes     []string              `json:"routes"`
	Listeners  []string              `json:"listeners"`
	RPFilter   string                `json:"rpFilter"`
	PublicIPv4 string                `json:"publicIPv4"`
	Truncated  bool                  `json:"truncated"`
}

var forwardmaxDiagnosticID = regexp.MustCompile("^[a-f0-9]{32}$")

var diagnosticState struct {
	sync.Mutex
	id     string
	report *networkDiagnosticReport
}

func requestNetworkDiagnostic(id string) {
	if id == "" {
		diagnosticState.Lock()
		if diagnosticState.report != nil {
			diagnosticState.report = nil
			diagnosticState.id = ""
		}
		diagnosticState.Unlock()
		return
	}
	if !forwardmaxDiagnosticID.MatchString(id) {
		return
	}
	diagnosticState.Lock()
	if id == diagnosticState.id || diagnosticState.id != "" && diagnosticState.report == nil {
		diagnosticState.Unlock()
		return
	}
	diagnosticState.id, diagnosticState.report = id, nil
	diagnosticState.Unlock()
	go func() {
		report := collectNetworkDiagnostic(id)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		report.PublicIPv4 = streamUnlockPublicIP(ctx, "ipv4")
		cancel()
		diagnosticState.Lock()
		diagnosticState.report = &report
		diagnosticState.Unlock()
	}()
}

func networkDiagnosticSnapshot() *networkDiagnosticReport {
	diagnosticState.Lock()
	defer diagnosticState.Unlock()
	return diagnosticState.report
}

func collectNetworkDiagnostic(id string) networkDiagnosticReport {
	result := networkDiagnosticReport{ID: id, RPFilter: diagnosticFlag("/proc/sys/net/ipv4/conf/all/rp_filter")}
	if interfaces, err := net.Interfaces(); err == nil {
		result.Interfaces = []diagnosticInterface{}
		for _, iface := range interfaces {
			if len(result.Interfaces) == 32 {
				result.Truncated = true
				break
			}
			entry := diagnosticInterface{
				Name: iface.Name, Up: iface.Flags&net.FlagUp != 0,
				Carrier:  diagnosticFlag(filepath.Join("/sys/class/net", iface.Name, "carrier")),
				RPFilter: diagnosticFlag(filepath.Join("/proc/sys/net/ipv4/conf", iface.Name, "rp_filter")),
			}
			if addresses, err := iface.Addrs(); err == nil {
				entry.Addresses = []string{}
				for _, addr := range addresses {
					prefix, err := netip.ParsePrefix(addr.String())
					if err == nil && prefix.Addr().Is4() {
						if len(entry.Addresses) == 16 {
							result.Truncated = true
							break
						}
						entry.Addresses = append(entry.Addresses, prefix.String())
					}
				}
			}
			result.Interfaces = append(result.Interfaces, entry)
		}
	}
	result.Default = result.command(4, "ip", "-4", "route", "get", "1.1.1.1")
	if result.Default == nil {
		result.Default = result.command(4, "ip", "-4", "route", "show", "table", "all", "default")
	}
	result.Rules = result.command(48, "ip", "-4", "rule", "show")
	result.Routes = result.command(96, "ip", "-4", "route", "show", "table", "all")
	result.Listeners = result.command(96, "ss", "-H", "-n", "-4", "-l", "-t", "-u")
	return result
}

func diagnosticFlag(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	value := strings.TrimSpace(string(data))
	switch value {
	case "0", "1", "2":
		return value
	}
	return ""
}

func (r *networkDiagnosticReport) command(limit int, binary string, args ...string) []string {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, args...)
	pipe, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil
	}
	lines := []string{}
	scanner := bufio.NewScanner(pipe)
	for scanner.Scan() {
		if len(lines) == limit {
			r.Truncated = true
			cancel()
			_ = cmd.Wait()
			return lines
		}
		line := strings.Join(strings.Fields(scanner.Text()), " ")
		if len(line) > 240 {
			line = line[:240]
			r.Truncated = true
		}
		if line != "" {
			lines = append(lines, line)
		}
	}
	if scanner.Err() != nil {
		cancel()
		_ = cmd.Wait()
		return nil
	}
	if cmd.Wait() != nil {
		return nil
	}
	return lines
}

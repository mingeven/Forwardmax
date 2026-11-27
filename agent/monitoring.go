package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

var monitoringRequested atomic.Bool

type monitoringNIC struct {
	Name   string `json:"name"`
	RX     uint64 `json:"rx"`
	TX     uint64 `json:"tx"`
	Drops  uint64 `json:"drops"`
	Errors uint64 `json:"errors"`
}

type monitoringRule struct {
	ID          int     `json:"id"`
	RX          uint64  `json:"rx"`
	TX          uint64  `json:"tx"`
	Source      string  `json:"source"`
	Epoch       string  `json:"epoch"`
	CurrentTCP  *uint64 `json:"currentTCP,omitempty"`
	CurrentUDP  *uint64 `json:"currentUDP,omitempty"`
	ErrorsTotal *uint64 `json:"errorsTotal,omitempty"`
}

type monitoringTCP struct {
	Current     uint64 `json:"current"`
	Retransmits uint64 `json:"retransmits"`
	Failed      uint64 `json:"failed"`
}

func monitoringNetworkInterfaces(data string) []monitoringNIC {
	result := make([]monitoringNIC, 0, 8)
	for _, line := range strings.Split(data, "\n") {
		split := strings.LastIndexByte(line, ':')
		if split < 0 {
			continue
		}
		name := strings.TrimSpace(line[:split])
		fields := strings.Fields(line[split+1:])
		if !validNetworkInterfaceName(name) || len(fields) < 16 {
			continue
		}
		values := [6]uint64{}
		valid := true
		for pos, index := range [...]int{0, 8, 2, 10, 3, 11} {
			value, err := strconv.ParseUint(fields[index], 10, 64)
			if err != nil || value > (1<<53-1)/2 {
				valid = false
				break
			}
			values[pos] = value
		}
		if !valid {
			continue
		}
		result = append(result, monitoringNIC{Name: name, RX: values[0], TX: values[1], Errors: values[2] + values[3], Drops: values[4] + values[5]})
		if len(result) == 32 {
			break
		}
	}
	return result
}

func monitoringHostTCP(data string) *monitoringTCP {
	var keys []string
	for _, line := range strings.Split(data, "\n") {
		if !strings.HasPrefix(line, "Tcp:") {
			continue
		}
		fields := strings.Fields(strings.TrimPrefix(line, "Tcp:"))
		if keys == nil {
			keys = fields
			continue
		}
		if len(fields) != len(keys) {
			return nil
		}
		values := make(map[string]uint64, 3)
		for i, key := range keys {
			switch key {
			case "CurrEstab", "RetransSegs", "AttemptFails":
				if value, err := strconv.ParseUint(fields[i], 10, 64); err == nil {
					values[key] = value
				}
			}
		}
		if len(values) == 3 {
			return &monitoringTCP{Current: values["CurrEstab"], Retransmits: values["RetransSegs"], Failed: values["AttemptFails"]}
		}
		return nil
	}
	return nil
}

func collectMonitoringSample() map[string]any {
	states := collectableRuleTrafficStates(readLocalRuleStates())
	if len(states) > 512 {
		states = states[:512]
	}
	// Read only existing listener counters. In particular this path does not
	// run kernel reconciliation or change the persisted billing baselines.
	native := gostNativeTrafficSnapshotWithTimeout(states, 700*time.Millisecond)
	guard := guardNativeTrafficSnapshot(states)
	rules := make([]monitoringRule, 0, len(native)+len(guard))
	seen := make(map[int]bool)
	for _, state := range states {
		counter, ok := native[state.Port]
		if !ok {
			counter, ok = guard[state.Port]
		}
		if !ok || state.RuleID <= 0 || seen[state.RuleID] ||
			counter.counters.In > 1<<53-1 || counter.counters.Out > 1<<53-1 {
			continue
		}
		seen[state.RuleID] = true
		rules = append(rules, monitoringRule{
			ID: state.RuleID, RX: counter.counters.In, TX: counter.counters.Out,
			Source: counter.source, Epoch: counter.epoch,
			CurrentTCP: counter.currentTCP, CurrentUDP: counter.currentUDP, ErrorsTotal: counter.errorsTotal,
		})
	}
	netdev, _ := os.ReadFile("/proc/net/dev")
	routes, _ := os.ReadFile("/proc/net/route")
	snmp, _ := os.ReadFile("/proc/net/snmp")
	now := time.Now()
	sample := map[string]any{
		"process":   fmt.Sprintf("%s:%d:%d", agentBootID, os.Getpid(), agentProcessStartedAt.UnixMilli()),
		"startedAt": agentProcessStartedAt.UnixMilli(), "tick": now.Sub(agentProcessStartedAt).Milliseconds(),
		"sampledAt": now.UnixMilli(), "interfaces": monitoringNetworkInterfaces(string(netdev)), "rules": rules,
	}
	if name := defaultIPv4NetworkInterface(routes); name != "" {
		sample["defaultInterface"] = name
	}
	if tcp := monitoringHostTCP(string(snmp)); tcp != nil {
		sample["tcp"] = tcp
	}
	return sample
}

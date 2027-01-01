package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

var monitoringRequested atomic.Bool
var monitoringContinuous atomic.Bool
var monitoringGzipSupported atomic.Bool
var monitoringLatest atomic.Pointer[localMonitoringSample]
var monitoringReportedTick atomic.Int64
var monitoringSampleReady = make(chan struct{}, 1)

type localMonitoringSample struct {
	payload map[string]any
	at      time.Time
	tick    int64
	active  bool
	gzip    string
}

// The sampler never waits for HTTP, the panel, or the browser. A slow or
// disconnected panel sees the newest snapshot on reconnect, not a replay.
func monitoringLoop() {
	var previous []monitoringRule
	var lastKernel *kernelMonitoringSnapshot
	var lastActive time.Time
	var inventoryAt time.Time
	var states []localRuleState
	var cursor monitoringCursor
	var nextSocket *int
	var encoder monitoringGzipEncoder
	for {
		started := time.Now()
		if started.Sub(inventoryAt) >= 2*time.Second {
			states, nextSocket = cursor.window(monitoringRuleStates())
			inventoryAt = started
		}
		payload := collectMonitoringSample(states, nextSocket)
		rules := payload["rules"].([]monitoringRule)
		now := time.Now()
		if len(rules) > 0 && len(previous) == 0 || monitoringHasActivity(previous, rules) {
			lastActive = now
		}
		previous = rules
		active := now.Sub(lastActive) < 30*time.Second
		kernel, _ := payload["kernelRules"].(*kernelMonitoringSnapshot)
		kernelUpdate := kernel != nil && kernel != lastKernel
		lastKernel = kernel
		payload["active"] = active
		sample := &localMonitoringSample{payload: payload, at: now, tick: payload["tick"].(int64), active: active || kernelUpdate}
		sampleCount := len(rules)
		if kernel != nil {
			sampleCount += len(kernel.Rules)
		}
		if monitoringGzipSupported.Load() && sampleCount >= 8 {
			sample.gzip = encoder.encode(payload)
		}
		monitoringLatest.Store(sample)
		delay := 8 * time.Second
		if len(rules) > 0 {
			delay = 4 * time.Second
		}
		if kernel != nil && len(kernel.Rules) > 0 {
			delay = min(delay, 3*time.Second)
		}
		if active {
			delay = time.Second
		}
		if sample.active && monitoringContinuous.Load() && agentPresenceSupported.Load() {
			select {
			case monitoringSampleReady <- struct{}{}:
			default:
			}
		}
		// Include collection time in the target cadence.
		time.Sleep(max(250*time.Millisecond, time.Until(started.Add(delay))))
	}
}

type monitoringGzipEncoder struct {
	buffer bytes.Buffer
	writer *gzip.Writer
}

func (encoder *monitoringGzipEncoder) encode(value map[string]any) string {
	raw, err := json.Marshal(value)
	if err != nil || len(raw) > 256<<10 {
		return ""
	}
	encoder.buffer.Reset()
	if encoder.writer == nil {
		encoder.writer, _ = gzip.NewWriterLevel(&encoder.buffer, 3)
	} else {
		encoder.writer.Reset(&encoder.buffer)
	}
	_, err = encoder.writer.Write(raw)
	closeErr := encoder.writer.Close()
	length := base64.StdEncoding.EncodedLen(encoder.buffer.Len())
	if err != nil || closeErr != nil || length > 128<<10 || length >= len(raw)*3/4 {
		return ""
	}
	return base64.StdEncoding.EncodeToString(encoder.buffer.Bytes())
}

func monitoringHasActivity(previous, current []monitoringRule) bool {
	for _, row := range current {
		if row.CurrentTCP != nil && *row.CurrentTCP > 0 {
			return true
		}
		if row.UDPAssociations != nil && *row.UDPAssociations > 0 {
			return true
		}
	}
	byID := make(map[int]monitoringRule, len(previous))
	for _, row := range previous {
		byID[row.ID] = row
	}
	for _, row := range current {
		if prior, ok := byID[row.ID]; ok && row.Source == prior.Source && row.Epoch == prior.Epoch &&
			(row.RX > prior.RX || row.TX > prior.TX) {
			return true
		}
	}
	return false
}

func monitoringProcessID() string {
	return fmt.Sprintf("%s:%d:%d", agentBootID, os.Getpid(), agentProcessStartedAt.UnixMilli())
}

type monitoringNIC struct {
	Identity string `json:"identity,omitempty"`
	Name     string `json:"name"`
	RX       uint64 `json:"rx"`
	TX       uint64 `json:"tx"`
	Drops    uint64 `json:"drops"`
	Errors   uint64 `json:"errors"`
}

type protocolCounter struct {
	RX         uint64  `json:"rx"`
	TX         uint64  `json:"tx"`
	PacketsIn  *uint64 `json:"packetsIn,omitempty"`
	PacketsOut *uint64 `json:"packetsOut,omitempty"`
	Errors     *uint64 `json:"errors,omitempty"`
}

type monitoringRule struct {
	TCP             *protocolCounter  `json:"tcp,omitempty"`
	UDP             *protocolCounter  `json:"udp,omitempty"`
	ID              int               `json:"id"`
	RX              uint64            `json:"rx"`
	TX              uint64            `json:"tx"`
	Source          string            `json:"source"`
	Epoch           string            `json:"epoch"`
	CurrentTCP      *uint64           `json:"currentTCP,omitempty"`
	ErrorsTotal     *uint64           `json:"errorsTotal,omitempty"`
	UDPAssociations *uint64           `json:"udpAssociations,omitempty"`
	Failures        *uint64           `json:"failures,omitempty"`
	TCPPeers        []string          `json:"tcpPeers,omitempty"`
	ClientTCP       *monitoringTCPLeg `json:"clientTCP,omitempty"`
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

func monitoringRuleStates() []localRuleState {
	var states []localRuleState
	for _, state := range uniqueTrafficOwners(readLocalRuleStates()) {
		switch strings.ToLower(state.ForwardType) {
		case "gost", "guard", "forwardx", "fxp":
			if state.RuleID > 0 && parseStatePort(state.Port) > 0 {
				states = append(states, state)
			}
		}
	}
	return states
}

const nativeWindow = 512 // panel wire limit

// Owned by monitoringLoop. One offset per page, bounded by the IPv4 port
// space. A slow page must not restart another page's socket sweep.
type monitoringCursor struct {
	page int
	next [65536 / nativeWindow]int
}

func (c *monitoringCursor) window(states []localRuleState) ([]localRuleState, *int) {
	if c.page*nativeWindow >= len(states) {
		c.page = 0
	}
	start := c.page * nativeWindow
	end := min(start+nativeWindow, len(states))
	next := &c.next[c.page%len(c.next)]
	c.page++
	// readLocalRuleStates sorts by rule ID. Never turn an ambiguous rule
	// spanning a page boundary into a seemingly unique listener.
	for start > 0 && start < end && states[start-1].RuleID == states[start].RuleID {
		start++
	}
	for end < len(states) && end > start && states[end-1].RuleID == states[end].RuleID {
		end--
	}
	if len(states) > nativeWindow {
		return append([]localRuleState(nil), states[start:end]...), next
	}
	return states, next
}

// The existing billing collector publishes this read-only view before applying
// any multiplier. The live sampler never runs additional firewall commands.
type kernelMonitoringSnapshot struct {
	Tick  int64            `json:"tick"`
	Rules []monitoringRule `json:"rules"`
}

var kernelMonitoringLatest atomic.Pointer[kernelMonitoringSnapshot]

func kernelMonitoringRule(state localRuleState, counters trafficCounters, source string, diagnostics trafficDiagnosticsSnapshot) (monitoringRule, bool) {
	if state.RuleID <= 0 || state.TunnelID != 0 || counters.In > 1<<53-1 || counters.Out > 1<<53-1 {
		return monitoringRule{}, false
	}
	// Do not label a fallback GOST count or a tunnel worker as the equivalent
	// of its canonical listener payload statistics.
	switch state.ForwardType {
	case "nftables":
		if !diagnostics.nftBothDirections[state.RuleID] {
			return monitoringRule{}, false
		}
	case "iptables":
		if !diagnostics.iptablesMarkers[state.Port+":in"] || !diagnostics.iptablesMarkers[state.Port+":out"] ||
			diagnostics.ip6tablesMarkers[state.Port] {
			return monitoringRule{}, false
		}
	case "realm", "socat", "nginx":
		// The complete process layout attributes traffic by client listener.
		// Use the existing v4/v6 de-duplication in the billing collector.
		if source == trafficConnectionSourceProcessNFT {
			if !hasCompleteNftProcessLayout(state, diagnostics.nftProcessMarkers) {
				return monitoringRule{}, false
			}
		} else if !hasCompleteIptablesProcessLayout(state, diagnostics.iptablesMarkers) {
			return monitoringRule{}, false
		}
	default:
		return monitoringRule{}, false
	}
	identity := fmt.Sprintf("%d/%s/%s/%s/%d/%s/%s", state.RuleID, state.Port, state.ForwardType,
		state.TargetIP, state.TargetPort, state.Protocol, source)
	var tcp, udp *protocolCounter
	switch strings.ToLower(state.Protocol) {
	case "tcp":
		tcp = &protocolCounter{RX: counters.In, TX: counters.Out}
	case "udp":
		udp = &protocolCounter{RX: counters.In, TX: counters.Out}
	}
	return monitoringRule{
		TCP: tcp, UDP: udp,
		ID: state.RuleID, RX: counters.In, TX: counters.Out, Source: source,
		Epoch: fmt.Sprintf("%x", sha256.Sum256([]byte(identity))),
	}, true
}

func collectMonitoringSample(states []localRuleState, nextSocket *int) map[string]any {
	// Read only existing listener counters. In particular this path does not
	// run kernel reconciliation or change the persisted billing baselines.
	native := gostNativeTrafficSnapshotWithTimeout(states, 700*time.Millisecond)
	guard := guardNativeTrafficSnapshot(states)
	fxp := fxpNativeMonitoring(states, nextSocket)
	rules := make([]monitoringRule, 0, len(native)+len(guard)+len(fxp))
	occurrences := make(map[int]int)
	bindings := make(map[uint16][]monitoringTCPBinding)
	for _, state := range states {
		occurrences[state.RuleID]++
	}
	for _, state := range states {
		source := native
		switch strings.ToLower(state.ForwardType) {
		case "guard":
			source = guard
		case "fxp", "forwardx":
			source = fxp
		}
		counter, ok := source[state.Port]
		if counter.source == trafficSourceGuardNative {
			// Keep billing counters independent. Sum the same two atomic snapshots sent on the wire.
			counter.counters.In, counter.counters.Out = 0, 0
			for _, part := range []*protocolCounter{counter.tcp, counter.udp} {
				if part != nil {
					counter.counters.In += part.RX
					counter.counters.Out += part.TX
				}
			}
		}
		if !ok || counter.ruleID != state.RuleID || occurrences[state.RuleID] != 1 ||
			counter.counters.In > 1<<53-1 || counter.counters.Out > 1<<53-1 {
			continue
		}
		if counter.currentTCP != nil && *counter.currentTCP > 0 && counter.source != trafficSourceGuardNative {
			port := uint16(parseStatePort(state.Port))
			bindings[port] = append(bindings[port], monitoringTCPBinding{state.RuleID, port, counter.epoch})
		}
		rules = append(rules, monitoringRule{
			TCP: counter.tcp, UDP: counter.udp, ID: state.RuleID, RX: counter.counters.In, TX: counter.counters.Out,
			Source: counter.source, Epoch: counter.epoch,
			CurrentTCP: counter.currentTCP, ErrorsTotal: counter.errorsTotal,
			UDPAssociations: counter.udpAssociations, Failures: counter.failures, TCPPeers: counter.tcpPeers,
		})
		if counter.source == trafficSourceGuardNative && counter.currentTCP != nil && *counter.currentTCP > 0 {
			port := parseStatePort(state.Port)
			protocolGuardMu.Lock()
			server := protocolGuards[guardID(guardRule{RuleID: state.RuleID, ListenPort: port})]
			protocolGuardMu.Unlock()
			if server != nil && server.trafficEpoch == counter.epoch {
				rules[len(rules)-1].TCPPeers = server.monitoringClients.observedNextHops()
				view := server.monitoringClients.sample()
				if view != nil && view.Sockets == *counter.currentTCP {
					rules[len(rules)-1].ClientTCP = view
				}
			}
		}
	}
	quality := monitoringRuleTCP(bindings)
	for index, rule := range rules {
		if leg, ok := quality[rule.ID]; ok && rule.CurrentTCP != nil && leg.Sockets == *rule.CurrentTCP {
			rules[index].ClientTCP = &leg
		}
	}
	var nicSnapshot hostInterfaceSnapshot
	if latest := hostInterfaceLatest.Load(); hostInterfaceSampling.Load() && latest != nil {
		nicSnapshot = latest.Samples[len(latest.Samples)-1]
	} else {
		netdev, _ := os.ReadFile("/proc/net/dev")
		routes, _ := os.ReadFile("/proc/net/route")
		nicSnapshot.Interfaces = monitoringNetworkInterfaces(string(netdev))
		nicSnapshot.DefaultInterface = defaultIPv4NetworkInterface(routes)
	}
	snmp, _ := os.ReadFile("/proc/net/snmp")
	now := time.Now()
	sample := map[string]any{
		"process":   monitoringProcessID(),
		"startedAt": agentProcessStartedAt.UnixMilli(), "tick": now.Sub(agentProcessStartedAt).Milliseconds(),
		"sampledAt": now.UnixMilli(), "interfaces": nicSnapshot.Interfaces, "rules": rules,
	}
	if cached := kernelMonitoringLatest.Load(); cached != nil {
		sample["kernelRules"] = cached
	}
	if name := nicSnapshot.DefaultInterface; name != "" {
		sample["defaultInterface"] = name
	}
	if tcp := monitoringHostTCP(string(snmp)); tcp != nil {
		sample["tcp"] = tcp
	}
	return sample
}

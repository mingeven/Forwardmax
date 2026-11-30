package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"time"
)

var productionExitFile = os.Getenv("FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE")
var productionExitExecution = filepath.IsAbs(productionExitFile) && os.Getenv("FORWARDMAX_ISOLATED_EXIT_EXECUTION") != "1" &&
	os.Getenv("FORWARDMAX_ISOLATED_EXIT_RESILIENCE") != "1"
var isolatedExitExecution = productionExitFile == "" && os.Getenv("FORWARDMAX_ISOLATED_EXIT_EXECUTION") == "1"
var tcpExitExecutionEnabled = isolatedExitExecution || productionExitExecution

type agentTCPExitPolicy struct {
	TunnelID int             `json:"tunnelId"`
	Policy   json.RawMessage `json:"policy"`
}

type receivedTCPExitPolicies struct {
	policies []agentTCPExitPolicy
	at       time.Time
}

var tcpExitUpdates = make(chan receivedTCPExitPolicies, 1)

func queueTCPExitPolicies(policies []agentTCPExitPolicy) {
	if len(policies) > 8 {
		return
	}
	update := receivedTCPExitPolicies{policies: policies, at: time.Now()}
	select {
	case tcpExitUpdates <- update:
		return
	default:
	}
	select {
	case <-tcpExitUpdates:
	default:
	}
	select {
	case tcpExitUpdates <- update:
	default:
	}
}

func localTCPExitRuntime(tunnelID int) *fxpProcess {
	if tunnelID <= 0 {
		return nil
	}
	id := fxpEntryGroupServerID("v1", tunnelID)
	fxpMu.Lock()
	defer fxpMu.Unlock()
	process := fxpServers[id]
	if process != nil && isFXPEntryGroup(process.spec) && process.configPath == fxpConfigPath(process.spec) {
		return process
	}
	return nil
}

type appliedExitUpdate struct {
	process *fxpProcess
	policy  json.RawMessage
	at      time.Time
}

func (previous appliedExitUpdate) matches(process *fxpProcess, policy json.RawMessage) bool {
	return process != nil && process == previous.process && bytes.Equal(previous.policy, policy)
}

func runTCPExitPolicyUpdates() {
	last := make(map[int]appliedExitUpdate)
	var cleared map[int]*fxpProcess
	if tcpExitResilience {
		cleared = make(map[int]*fxpProcess)
	}
	var nextOwnershipScan time.Time
	apply := func(id int, process *fxpProcess, data []byte) bool {
		if process == nil {
			return false
		}
		ctx, cancel := context.WithTimeout(context.Background(), 750*time.Millisecond)
		defer cancel()
		if err := requestFXPControl(ctx, process.configPath+".sock", "/tcp-exit-policy", data); err != nil {
			if shouldLogAgentReport("tcp-exit-policy-local", time.Minute) {
				logf("TCP exit policy not applied tunnel=%d: %v", id, err)
			}
			return false
		}
		return true
	}
	for update := range tcpExitUpdates {
		if agentSuperseded.Load() || time.Since(update.at) > 8*time.Second {
			continue
		}
		desired := make(map[int]bool, len(update.policies))
		for _, policy := range update.policies {
			if policy.TunnelID <= 0 || len(policy.Policy) == 0 || len(policy.Policy) > 128<<10 || desired[policy.TunnelID] {
				continue
			}
			desired[policy.TunnelID] = true
			process := localTCPExitRuntime(policy.TunnelID)
			previous := last[policy.TunnelID]
			if tcpExitResilience && previous.matches(process, policy.Policy) {
				continue // The FXP lease never renews from a repeated revision.
			}
			// A timed-out request can still have reached the Unix server.
			delete(cleared, policy.TunnelID)
			if apply(policy.TunnelID, process, policy.Policy) {
				last[policy.TunnelID] = appliedExitUpdate{process, policy.Policy, time.Now()}
			}
		}
		for id, previous := range last {
			if desired[id] {
				continue
			}
			process := localTCPExitRuntime(id)
			if apply(id, process, []byte("{}")) {
				if cleared != nil {
					cleared[id] = process
				}
				delete(last, id)
			} else if time.Since(previous.at) > 2*time.Minute {
				delete(last, id)
			}
		}
		// An adopted FXP process can retain a policy across an Agent restart.
		// An authenticated complete snapshot must clear omitted ownership too.
		if tcpExitResilience && !time.Now().Before(nextOwnershipScan) {
			nextOwnershipScan = time.Now().Add(5 * time.Second)
			for id, process := range cleared {
				if localTCPExitRuntime(id) != process {
					delete(cleared, id)
				}
			}
			for _, socket := range ownedResilientTunnels() {
				id := socket.id
				if _, pending := last[id]; !pending && !desired[id] {
					process := localTCPExitRuntime(id)
					if cleared[id] != process && apply(id, process, []byte("{}")) {
						cleared[id] = process
					}
				}
			}
		}
	}
}

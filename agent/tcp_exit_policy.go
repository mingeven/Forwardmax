package main

import (
	"context"
	"encoding/json"
	"os"
	"time"
)

var isolatedExitExecution = os.Getenv("FORWARDMAX_ISOLATED_EXIT_EXECUTION") == "1"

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

func localTCPExitSocket(tunnelID int) string {
	if tunnelID <= 0 {
		return ""
	}
	id := fxpEntryGroupServerID("v1", tunnelID)
	fxpMu.Lock()
	defer fxpMu.Unlock()
	process := fxpServers[id]
	if process != nil && isFXPEntryGroup(process.spec) && process.configPath == fxpConfigPath(process.spec) {
		return process.configPath + ".sock"
	}
	return ""
}

func runTCPExitPolicyUpdates() {
	last := make(map[int]time.Time)
	apply := func(id int, data []byte) bool {
		path := localTCPExitSocket(id)
		if path == "" {
			return false
		}
		ctx, cancel := context.WithTimeout(context.Background(), 750*time.Millisecond)
		defer cancel()
		if err := requestFXPControl(ctx, path, "/tcp-exit-policy", data); err != nil {
			if shouldLogAgentReport("tcp-exit-policy-local", time.Minute) {
				logf("isolated TCP exit policy not applied tunnel=%d: %v", id, err)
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
			if apply(policy.TunnelID, policy.Policy) {
				last[policy.TunnelID] = time.Now()
			}
		}
		for id, at := range last {
			if !desired[id] && (apply(id, []byte("{}")) || time.Since(at) > 2*time.Minute) {
				delete(last, id)
			}
		}
		// An adopted FXP process can retain a policy across an Agent restart.
		// An explicit authenticated empty snapshot must clear that ownership too.
		if isolatedExitResilience && len(update.policies) == 0 {
			for _, id := range ownedResilientTunnels() {
				if _, pending := last[id]; !pending {
					apply(id, []byte("{}"))
				}
			}
		}
	}
}

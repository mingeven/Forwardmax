package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os"
	"strconv"
	"time"
)

func exitResilienceEnabled() bool {
	return os.Getenv("FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE") == "" &&
		os.Getenv("FORWARDMAX_ISOLATED_EXIT_RESILIENCE") == "1"
}

const (
	exitProbeNetwork = "exit-health-v1"
	exitReady        = "target-connected"
	exitTargetFailed = "target-connect-failed"
)

type exitResiliencePolicy struct {
	Revision        int64 `json:"revision"`
	ProbeIntervalMs int   `json:"probeIntervalMs"`
	ProbeTimeoutMs  int   `json:"probeTimeoutMs"`
	RecoverySamples int   `json:"recoverySamples"`
	CooldownSeconds int   `json:"cooldownSeconds"`
	RampSeconds     int   `json:"rampSeconds"`
	FlapCount       int   `json:"flapCount"`
	FlapWindow      int   `json:"flapWindowSeconds"`
	FlapHold        int   `json:"flapHoldSeconds"`
	AutonomySeconds int   `json:"autonomySeconds"`
	AutonomySlots   int   `json:"autonomySlots"`
}

func (p exitResiliencePolicy) valid() bool {
	return p.Revision > 0 && p.ProbeIntervalMs >= 500 && p.ProbeIntervalMs <= 30000 &&
		p.ProbeTimeoutMs >= 100 && p.ProbeTimeoutMs < p.ProbeIntervalMs && p.ProbeTimeoutMs <= 3000 &&
		p.RecoverySamples >= 2 && p.RecoverySamples <= 10 && p.CooldownSeconds >= 1 && p.CooldownSeconds <= 120 &&
		p.RampSeconds >= 1 && p.RampSeconds <= 120 && p.FlapCount >= 2 && p.FlapCount <= 10 &&
		p.FlapWindow >= p.CooldownSeconds && p.FlapWindow <= 300 && p.FlapHold >= p.CooldownSeconds && p.FlapHold <= 600 &&
		p.AutonomySeconds >= 0 && p.AutonomySeconds <= 300 && p.AutonomySlots >= 1 && p.AutonomySlots <= 4
}

type exitProbeState struct {
	generation uint64
	up         bool
	samples    int
	flaps      int
	window     time.Time
	holdUntil  time.Time
	recovered  time.Time
	faultAt    time.Time
}

type tcpExitFault struct {
	At      int64  `json:"at"`
	Type    string `json:"type"`
	Address string `json:"address,omitempty"`
	RuleID  int    `json:"ruleId,omitempty"`
	Since   int64  `json:"since,omitempty"`
}

func (a *tcpExitAdmission) exitFault(now time.Time, kind, address string, ruleID int, since time.Time) {
	event := tcpExitFault{At: now.UnixMilli(), Type: kind, Address: address, RuleID: ruleID}
	if !since.IsZero() {
		event.Since = since.UnixMilli()
	}
	for i := len(a.faults) - 1; i >= 0; i-- {
		row := a.faults[i]
		if row.At+5000 < event.At {
			break
		}
		if row.Type == kind && row.Address == address && row.RuleID == ruleID {
			return
		}
	}
	if len(a.faults) == 48 {
		copy(a.faults, a.faults[1:])
		a.faults = a.faults[:47]
	}
	a.faults = append(a.faults, event)
}

func (a *tcpExitAdmission) applyProbe(address string, state exitProbeState, ok bool, now time.Time) {
	p := a.resilience
	if ok {
		state.samples = min(p.RecoverySamples, state.samples+1)
		if !state.up && state.samples >= p.RecoverySamples && !now.Before(state.holdUntil) {
			state.up = true
			state.recovered = now
			if !state.faultAt.IsZero() {
				a.exitFault(now, "exit-recovered", address, 0, state.faultAt)
			}
			state.faultAt = time.Time{}
		}
	} else {
		state.samples = 0
		state.holdUntil = maxTime(state.holdUntil, now.Add(time.Duration(p.CooldownSeconds)*time.Second))
		if state.up || state.faultAt.IsZero() {
			if state.window.IsZero() || now.Sub(state.window) >= time.Duration(p.FlapWindow)*time.Second {
				state.window, state.flaps = now, 0
			}
			state.flaps++
			state.faultAt = now
			a.exitFault(now, "exit-unreachable", address, 0, time.Time{})
			if state.flaps >= p.FlapCount {
				state.holdUntil = now.Add(time.Duration(p.FlapHold) * time.Second)
				a.exitFault(now, "exit-flapping", address, 0, state.faultAt)
			}
		}
		state.up = false
	}
	a.probes[address] = state
}

func maxTime(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

type exitProbeJob struct {
	address    string
	endpoint   exitEndpoint
	generation uint64
}

func (a *tcpExitAdmission) watchExits(done <-chan struct{}, tunnelID int) {
	timer := time.NewTicker(250 * time.Millisecond)
	defer timer.Stop()
	var next time.Time
	authorizationID := ""
	if a.productionGrant != nil {
		authorizationID = a.productionGrant.AuthorizationID
	}
	for {
		select {
		case <-done:
			return
		case now := <-timer.C:
			a.mu.Lock()
			p := a.resilience
			var jobs []exitProbeJob
			if p != nil && !now.Before(a.until) && !a.autonomous {
				a.autonomous = true
				a.exitFault(now, "control-lease-expired", "", 0, a.until)
			}
			if p != nil && now.Before(a.until.Add(time.Duration(p.AutonomySeconds)*time.Second)) && !now.Before(next) {
				next = now.Add(time.Duration(p.ProbeIntervalMs) * time.Millisecond)
				for address, endpoint := range a.probeEndpoints {
					jobs = append(jobs, exitProbeJob{address, endpoint, a.probes[address].generation})
				}
			}
			a.mu.Unlock()
			for _, job := range jobs {
				select {
				case <-done:
					return
				default:
				}
				ok := probeFXPExit(tunnelID, job.endpoint, time.Duration(p.ProbeTimeoutMs)*time.Millisecond, authorizationID)
				a.mu.Lock()
				state, found := a.probes[job.address]
				// Ignore probes started before a setup failure or endpoint change.
				if current, same := a.probeEndpoints[job.address]; found && same && current == job.endpoint &&
					state.generation == job.generation && a.resilience != nil {
					a.applyProbe(job.address, state, ok, time.Now())
				}
				a.mu.Unlock()
			}
		}
	}
}

func exitProbeReply(authorizationID string) string {
	if authorizationID == "" {
		return exitProbeNetwork
	}
	return exitProbeNetwork + ":" + authorizationID
}

func probeFXPExit(tunnelID int, endpoint exitEndpoint, timeout time.Duration, authorizationID string) bool {
	conn, sec, cancel, err := dialResilientExit(config{TunnelID: tunnelID}, endpoint, timeout)
	if err != nil {
		return false
	}
	defer conn.Close()
	defer cancel()
	hello, _ := json.Marshal(helloFrame{Network: exitProbeNetwork, TunnelID: tunnelID, ExitAuthorizationID: authorizationID})
	if err := sec.writeFrame(hello); err != nil {
		return false
	}
	reply, err := sec.readFrame()
	return err == nil && bytes.Equal(reply, []byte(exitProbeReply(authorizationID)))
}

func dialResilientExit(cfg config, endpoint exitEndpoint, timeout time.Duration) (net.Conn, *secureConn, func(), error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp4", net.JoinHostPort(endpoint.Host, strconv.Itoa(endpoint.Port)))
	if err != nil {
		cancel()
		return nil, nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	finish := func() { stop(); cancel() }
	cfg.Key = endpoint.Key
	sec, err := newClientSecureConnWithWire(conn, cfg, fxpWireCurrent)
	if err != nil {
		finish()
		_ = conn.Close()
		return nil, nil, nil, err
	}
	enableTCPKeepAlive(conn)
	return conn, sec, finish, nil
}

var errExitTarget = errors.New("exit confirmed target connection failure")
var errExitReply = errors.New("exit did not confirm target readiness")

func validResilientTarget(hello helloFrame) bool {
	addr, err := netip.ParseAddr(hello.TargetIP)
	return hello.Network == "tcp" && err == nil && isolatedExitIPv4(addr) && hello.TargetPort > 0 && hello.TargetPort <= 65535
}

func (a *tcpExitAdmission) updateResilience(input tcpExitPolicyInput, endpoints map[string]exitEndpoint, now time.Time) {
	if a.autonomous {
		a.exitFault(now, "control-lease-renewed", "", 0, a.until)
	}
	probes := make(map[string]exitProbeState, len(endpoints))
	for address, endpoint := range endpoints {
		state := a.probes[address]
		if a.probeEndpoints[address] != endpoint {
			a.probeGeneration++
			state = exitProbeState{generation: a.probeGeneration}
		}
		probes[address] = state
	}
	a.probes, a.probeEndpoints = probes, endpoints
	a.resilience, a.lastRevision, a.autonomous = input.Resilience, input.Resilience.Revision, false
}

func (a *tcpExitAdmission) setupResilientExit(cfg config, endpoint exitEndpoint, address string, p *exitResiliencePolicy, raw []byte, fallback bool) (net.Conn, *secureConn, error) {
	var hello helloFrame
	if err := json.Unmarshal(raw, &hello); err != nil {
		return nil, nil, err
	}
	hello.RequireExitReady = true
	if a.productionGrant != nil {
		hello.ExitAuthorizationID = a.productionGrant.AuthorizationID
	}
	payload, _ := json.Marshal(hello)
	timeout := max(3*time.Second, time.Duration(2*p.ProbeTimeoutMs)*time.Millisecond)
	conn, sec, cancel, err := dialResilientExit(cfg, endpoint, timeout)
	if err != nil {
		a.mu.Lock()
		if a.resilience != nil && a.probeEndpoints[address] == endpoint {
			state := a.probes[address]
			a.probeGeneration++
			state.generation = a.probeGeneration
			a.applyProbe(address, state, false, time.Now())
		}
		a.mu.Unlock()
		return nil, nil, err
	}
	defer cancel()
	replyErr := sec.writeFrame(payload)
	if replyErr == nil {
		var reply []byte
		reply, replyErr = sec.readFrame()
		if replyErr == nil {
			switch string(reply) {
			case exitReady:
				if fallback {
					a.mu.Lock()
					a.exitFault(time.Now(), "new-connection-recovered", address, cfg.RuleID, time.Time{})
					a.mu.Unlock()
				}
				return conn, sec, nil
			case exitTargetFailed:
				replyErr = errExitTarget
			default:
				replyErr = errExitReply
			}
		}
	}
	_ = conn.Close()
	reason := "exit-setup-unverified"
	if errors.Is(replyErr, errExitTarget) {
		reason = "target-unreachable"
	}
	a.mu.Lock()
	a.exitFault(time.Now(), reason, address, cfg.RuleID, time.Time{})
	a.mu.Unlock()
	return nil, nil, replyErr
}

type exitResilienceReport struct {
	State     string                `json:"state"`
	Since     int64                 `json:"since,omitempty"`
	Faults    []tcpExitFault        `json:"faults"`
	Endpoints []exitResilienceState `json:"endpoints"`
}

type exitResilienceState struct {
	Address string `json:"address"`
	State   string `json:"state"`
	Active  int    `json:"active"`
}

func (a *tcpExitAdmission) reportResilience() exitResilienceReport {
	a.mu.Lock()
	defer a.mu.Unlock()
	report := exitResilienceReport{State: "off", Faults: append([]tcpExitFault{}, a.faults...), Endpoints: []exitResilienceState{}}
	if a.resilience == nil && a.rules != nil {
		report.State = "expired"
	}
	if a.resilience != nil {
		now := time.Now()
		report.State = "live"
		if !now.Before(a.until) {
			report.State = "autonomous"
			report.Since = a.until.UnixMilli()
			if !now.Before(a.until.Add(time.Duration(a.resilience.AutonomySeconds) * time.Second)) {
				report.State = "expired"
			}
		}
		for _, exit := range a.exits {
			state := "probing"
			if !a.probes[exit.Address].faultAt.IsZero() {
				state = "quarantined"
			} else if exit.Limit == 0 {
				state = "withheld"
			} else if a.probes[exit.Address].up {
				state = "ready"
			}
			report.Endpoints = append(report.Endpoints, exitResilienceState{exit.Address, state, a.active[exit.Address]})
		}
	}
	return report
}

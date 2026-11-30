package main

import (
	"errors"
	"net"
	"net/netip"
	"sync"
	"time"
)

// The control socket supplies admission limits for new TCP sessions only.
// A lease expiring or a node being drained never closes an admitted session.
type tcpExitPolicyInput struct {
	LeaseSeconds    int                   `json:"leaseSeconds"`
	AuthorizationID string                `json:"authorizationId,omitempty"`
	Rules           []tcpExitRule         `json:"rules"`
	Exits           []tcpExitLimit        `json:"exits"`
	Upstreams       map[string]int        `json:"upstreams"`
	Resilience      *exitResiliencePolicy `json:"resilience,omitempty"`
}

type tcpExitRule struct {
	ID       int    `json:"id"`
	LockExit string `json:"lockExit,omitempty"`
}

type tcpExitLimit struct {
	Address  string `json:"address"`
	Limit    int    `json:"limit"`
	Weight   int    `json:"weight"`
	Priority int    `json:"priority"`
	Upstream string `json:"upstream,omitempty"`
}

type tcpExitHealth struct {
	retryAt   time.Time
	recovered time.Time
}

type tcpExitAdmission struct {
	productionGrant *productionExitGrant
	productionScope *productionExitScope
	mu              sync.Mutex
	until           time.Time
	rules           map[int]tcpExitRule
	exits           []tcpExitLimit
	upstream        map[string]int
	active          map[string]int
	activeUpstream  map[string]string
	health          map[string]tcpExitHealth
	resilience      *exitResiliencePolicy
	lastRevision    int64
	probes          map[string]exitProbeState
	probeEndpoints  map[string]exitEndpoint
	faults          []tcpExitFault
	autonomous      bool
	cachePath       string
	fencePath       string
	bootID          string
	fenced          bool
	probeGeneration uint64
}

var errNoTCPExit = errors.New("no eligible TCP exit with available capacity")
var labBenchmarkIPv4 = netip.MustParsePrefix("198.18.0.0/15")

func isolatedExitIPv4(addr netip.Addr) bool {
	return addr.Is4() && (addr.IsPrivate() || addr.IsLoopback() || labBenchmarkIPv4.Contains(addr))
}

func (a *tcpExitAdmission) replace(input tcpExitPolicyInput, entries map[int]*entryRuntime) error {
	return a.replaceAt(input, entries, time.Time{})
}

func (a *tcpExitAdmission) replaceAt(input tcpExitPolicyInput, entries map[int]*entryRuntime, restoredUntil time.Time) error {
	if len(input.Rules) == 0 && len(input.Exits) == 0 && input.LeaseSeconds == 0 && len(input.Upstreams) == 0 && input.Resilience == nil && input.AuthorizationID == "" {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.cachePath != "" && a.rules != nil {
			if err := a.writeResilienceCache(exitResilienceCache{Revision: a.lastRevision}); err != nil {
				return err
			}
		}
		if a.fenced {
			if err := a.clearBootFence(); err != nil {
				return err
			}
		}
		a.rules, a.exits, a.upstream = nil, nil, nil
		a.resilience, a.probes, a.probeEndpoints = nil, nil, nil
		a.autonomous = false
		return nil
	}
	production := a.productionScope != nil
	if production {
		if productionExitStopped() || a.productionGrant.AuthorizationID != input.AuthorizationID || input.Resilience == nil {
			return errors.New("TCP exit policy is outside the production authorization")
		}
	} else if input.AuthorizationID != "" {
		return errors.New("unauthorized production exit policy")
	}
	if input.Resilience != nil && ((!production && !exitResilienceEnabled()) || !input.Resilience.valid()) {
		return errors.New("invalid TCP exit resilience policy")
	}
	if input.LeaseSeconds < 1 || input.LeaseSeconds > 120 || len(input.Rules) == 0 || len(input.Rules) > 512 ||
		len(input.Exits) == 0 || len(input.Exits) > 32 || len(input.Upstreams) > 32 {
		return errors.New("invalid TCP exit policy size or lease")
	}
	for name, limit := range input.Upstreams {
		if name == "" || len(name) > 64 || limit < 0 || limit > 100000 {
			return errors.New("invalid shared upstream limit")
		}
	}
	addresses := make(map[string]bool, len(input.Exits))
	for _, exit := range input.Exits {
		addr, err := netip.ParseAddrPort(exit.Address)
		allowed := production && a.productionScope.permitsExit(exit.Address) || !production && isolatedExitIPv4(addr.Addr())
		if err != nil || !allowed || addr.Port() == 0 ||
			addr.String() != exit.Address || addresses[exit.Address] || exit.Limit < 0 || exit.Limit > 100000 ||
			exit.Weight < 1 || exit.Weight > 100 || exit.Priority < 0 || exit.Priority > 100 {
			return errors.New("invalid isolated IPv4 exit limit")
		}
		if _, ok := input.Upstreams[exit.Upstream]; exit.Upstream != "" && !ok {
			return errors.New("exit refers to an unknown upstream")
		}
		addresses[exit.Address] = true
	}
	rules := make(map[int]tcpExitRule, len(input.Rules))
	configured := make(map[string]bool, len(addresses))
	probeEndpoints := make(map[string]exitEndpoint, len(addresses))
	for _, rule := range input.Rules {
		entry := entries[rule.ID]
		if entry == nil || rules[rule.ID].ID != 0 || !protocolHas(entry.cfg, "tcp") ||
			(entry.cfg.TransportVersion != "" && entry.cfg.TransportVersion != "v1") {
			return errors.New("TCP exit policy requires an existing FXP v1 entry")
		}
		target, err := netip.ParseAddr(entry.cfg.TargetIP)
		if err != nil || (production && !a.productionScope.permitsTarget(rule.ID, entry.cfg.TargetIP, entry.cfg.TargetPort)) ||
			(!production && !isolatedExitIPv4(target)) {
			return errors.New("TCP exit policy target is outside the IPv4 scope")
		}
		if rule.LockExit != "" && (!addresses[rule.LockExit] || entry.tcpExits[rule.LockExit].Host == "") {
			return errors.New("locked exit is outside the configured rule")
		}
		matched := false
		for address, endpoint := range entry.tcpExits {
			if addresses[address] {
				configured[address], matched = true, true
				if input.Resilience != nil {
					if existing, ok := probeEndpoints[address]; ok && existing != endpoint {
						return errors.New("rules disagree on the authenticated exit endpoint")
					}
					probeEndpoints[address] = endpoint
				}
			}
		}
		if !matched {
			return errors.New("rule has no configured exit in this policy")
		}
		rules[rule.ID] = rule
	}
	if len(configured) != len(addresses) {
		return errors.New("policy contains an unconfigured exit")
	}
	for id, entry := range entries {
		if protocolHas(entry.cfg, "tcp") && rules[id].ID == 0 {
			return errors.New("policy must include every TCP rule in the runtime")
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if input.Resilience == nil && (a.resilience != nil || a.fenced) {
		return errors.New("clear the resilience policy before applying a legacy policy")
	}
	if input.Resilience != nil {
		if input.Resilience.Revision < a.lastRevision || (input.Resilience.Revision == a.lastRevision && a.resilience == nil) {
			return errors.New("stale resilience policy")
		}
		if input.Resilience.Revision == a.lastRevision {
			return nil
		}
	}
	if a.active == nil {
		a.active = make(map[string]int)
		a.activeUpstream = make(map[string]string)
		a.health = make(map[string]tcpExitHealth)
	}
	for _, exit := range input.Exits {
		if previous, ok := a.activeUpstream[exit.Address]; ok && previous != exit.Upstream {
			return errors.New("shared upstream changes require draining the active exit first")
		}
	}
	now := time.Now()
	until := now.Add(time.Duration(input.LeaseSeconds) * time.Second)
	if input.Resilience != nil {
		// A first valid grant takes ownership of this runtime. If durable
		// storage is unavailable, new sessions must wait for a successful
		// write instead of falling through to unchecked static routing.
		if a.fencePath != "" && a.rules == nil {
			a.rules = make(map[int]tcpExitRule)
		}
		if err := a.persistBootFence(); err != nil {
			return err
		}
		if !restoredUntil.IsZero() {
			until = restoredUntil
		} else if a.cachePath != "" {
			if err := a.writeResilienceCache(exitResilienceCache{Policy: &input, Revision: input.Resilience.Revision, Until: until, BootID: a.bootID}); err != nil {
				return err
			}
		}
		a.updateResilience(input, probeEndpoints, now)
	}
	for _, exit := range input.Exits {
		for _, prior := range a.exits {
			if exit.Address == prior.Address && prior.Limit == 0 && exit.Limit > 0 {
				state := a.health[exit.Address]
				state.recovered = now
				a.health[exit.Address] = state
				if proven := a.probes[exit.Address]; proven.up {
					proven.recovered = now
					a.probes[exit.Address] = proven
				}
			}
		}
	}
	for address := range a.health {
		if !addresses[address] && a.active[address] == 0 {
			delete(a.health, address)
		}
	}
	a.until, a.rules, a.exits, a.upstream = until, rules, input.Exits, input.Upstreams
	return nil
}

func (a *tcpExitAdmission) acquire(entry *entryRuntime, excluded map[string]bool, now time.Time) (exitEndpoint, string, func(), bool, *exitResiliencePolicy, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	rule, enabled := a.rules[entry.cfg.RuleID]
	if !enabled {
		if a.rules == nil {
			return exitEndpoint{}, "", nil, false, nil, nil
		}
		return exitEndpoint{}, "", nil, true, nil, errNoTCPExit
	}
	if a.productionScope != nil && !a.productionScope.permitsTarget(entry.cfg.RuleID, entry.cfg.TargetIP, entry.cfg.TargetPort) {
		return exitEndpoint{}, "", nil, true, nil, errNoTCPExit
	}
	autonomous := !now.Before(a.until)
	if autonomous && (a.resilience == nil || !now.Before(a.until.Add(time.Duration(a.resilience.AutonomySeconds)*time.Second))) {
		return exitEndpoint{}, "", nil, true, nil, errNoTCPExit
	}
	if autonomous && !a.autonomous {
		a.autonomous = true
		a.exitFault(now, "control-lease-expired", "", 0, a.until)
	}
	var best tcpExitLimit
	var bestScore int
	for _, exit := range a.exits {
		health := a.health[exit.Address]
		if entry.tcpExits[exit.Address].Host == "" || excluded[exit.Address] ||
			(rule.LockExit != "" && rule.LockExit != exit.Address) {
			continue
		}
		limit := exit.Limit
		if p := a.resilience; p != nil {
			state := a.probes[exit.Address]
			if !state.up {
				continue
			}
			limit = min(limit, 1+int(now.Sub(state.recovered)/(time.Duration(p.RampSeconds)*time.Second)))
			if autonomous {
				limit = min(limit, p.AutonomySlots)
			}
		} else if now.Before(health.retryAt) {
			continue
		} else if !health.retryAt.IsZero() {
			limit = min(limit, 1)
		} else if !health.recovered.IsZero() {
			limit = min(limit, 1+int(now.Sub(health.recovered)/(5*time.Second)))
		}
		remaining := limit - a.active[exit.Address]
		if exit.Upstream != "" {
			shared := a.upstream[exit.Upstream]
			if autonomous {
				shared = min(shared, a.resilience.AutonomySlots)
			}
			remaining = min(remaining, shared-a.active["upstream:"+exit.Upstream])
		}
		score := remaining * exit.Weight
		if score > 0 && (best.Address == "" || exit.Priority < best.Priority || (exit.Priority == best.Priority && score > bestScore)) {
			best, bestScore = exit, score
		}
	}
	if best.Address == "" {
		if a.resilience != nil && len(excluded) > 0 {
			a.exitFault(now, "no-healthy-exit", "", entry.cfg.RuleID, time.Time{})
		}
		return exitEndpoint{}, "", nil, true, nil, errNoTCPExit
	}
	upstream := ""
	if best.Upstream != "" {
		upstream = "upstream:" + best.Upstream
		a.active[upstream]++
	}
	a.active[best.Address]++
	a.activeUpstream[best.Address] = best.Upstream
	return entry.tcpExits[best.Address], best.Address, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.release(best.Address)
		if a.active[best.Address] == 0 {
			delete(a.activeUpstream, best.Address)
		}
		if upstream != "" {
			a.release(upstream)
		}
	}, true, a.resilience, nil
}

func (a *tcpExitAdmission) release(key string) {
	if a.active[key] <= 1 {
		delete(a.active, key)
	} else {
		a.active[key]--
	}
}

func (a *tcpExitAdmission) recordSetup(address string, success bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !success {
		a.health[address] = tcpExitHealth{retryAt: time.Now().Add(5 * time.Second)}
	} else if !a.health[address].retryAt.IsZero() {
		a.health[address] = tcpExitHealth{recovered: time.Now()}
	}
}

func dialAdmittedSecureHello(entry *entryRuntime, selector *exitEndpointSelector, cfg config, selectionKey string, hello []byte) (net.Conn, *secureConn, exitEndpoint, func(), error) {
	if entry == nil || entry.admission == nil {
		conn, sec, endpoint, err := dialSelectedSecureHello(selector, cfg, selectionKey, hello)
		return conn, sec, endpoint, nil, err
	}
	excluded := make(map[string]bool)
	for {
		endpoint, address, release, enabled, resilience, err := entry.admission.acquire(entry, excluded, time.Now())
		if err != nil {
			return nil, nil, exitEndpoint{}, nil, err
		}
		if !enabled {
			if len(excluded) > 0 || !entry.admission.productionScope.permitsStatic(entry) {
				return nil, nil, exitEndpoint{}, nil, errNoTCPExit
			}
			conn, sec, endpoint, err := dialSelectedSecureHello(selector, cfg, selectionKey, hello)
			return conn, sec, endpoint, nil, err
		}
		excluded[address] = true
		if resilience != nil {
			conn, sec, err := entry.admission.setupResilientExit(cfg, endpoint, address, resilience, hello, len(excluded) > 1)
			if err == nil {
				return conn, sec, endpoint, release, nil
			}
			release()
			continue
		}
		dialCfg := cfg
		dialCfg.Key = endpoint.Key
		conn, sec, err := dialSecureTCP(endpoint.Host, endpoint.Port, dialCfg, nil, "")
		if err == nil {
			err = writeSecureHello(sec, hello)
			if err == nil {
				entry.admission.recordSetup(address, true)
				return conn, sec, endpoint, release, nil
			}
			_ = conn.Close()
		}
		entry.admission.recordSetup(address, false)
		release()
	}
}

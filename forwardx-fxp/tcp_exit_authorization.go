package main

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"syscall"
)

type productionExitGrant struct {
	AuthorizationID string                `json:"authorizationId"`
	Tunnels         []productionExitScope `json:"tunnels"`
}

type productionExitScope struct {
	TunnelID      int `json:"tunnelId"`
	EntryHostID   int `json:"entryHostId"`
	DeviceGroupID int `json:"deviceGroupId"`
	Exits         []struct {
		HostID   int    `json:"hostId"`
		Endpoint string `json:"endpoint"`
	} `json:"exits"`
	Rules []struct {
		ID     int    `json:"id"`
		Target string `json:"target"`
	} `json:"rules"`
}

var productionIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
var nonPublicExitNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
}

func publicExitEndpoint(value string) bool {
	endpoint, err := netip.ParseAddrPort(value)
	if err != nil || endpoint.String() != value || endpoint.Port() == 0 {
		return false
	}
	ip := endpoint.Addr()
	if !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, network := range nonPublicExitNetworks {
		if network.Contains(ip) {
			return false
		}
	}
	return true
}

func (g *productionExitGrant) scope(tunnelID int) *productionExitScope {
	if g != nil {
		for i := range g.Tunnels {
			if g.Tunnels[i].TunnelID == tunnelID {
				return &g.Tunnels[i]
			}
		}
	}
	return nil
}

func (s *productionExitScope) permitsExit(endpoint string) bool {
	for _, exit := range s.Exits {
		if exit.Endpoint == endpoint {
			return true
		}
	}
	return false
}

func (s *productionExitScope) permitsTarget(ruleID int, ip string, port int) bool {
	target := net.JoinHostPort(ip, strconv.Itoa(port))
	for _, rule := range s.Rules {
		if rule.ID == ruleID && rule.Target == target {
			return true
		}
	}
	return false
}

func (s *productionExitScope) permitsStatic(entry *entryRuntime) bool {
	if s == nil {
		return true
	}
	if !s.permitsTarget(entry.cfg.RuleID, entry.cfg.TargetIP, entry.cfg.TargetPort) {
		return false
	}
	for endpoint := range entry.tcpExits {
		if !s.permitsExit(endpoint) {
			return false
		}
	}
	return true
}

func productionExitStopped() bool {
	_, err := os.Lstat(os.Getenv("FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE") + ".stop")
	return !errors.Is(err, os.ErrNotExist)
}

func readProductionExitGrant(file *os.File) (*productionExitGrant, error) {
	decoder := json.NewDecoder(io.LimitReader(file, (128<<10)+1))
	decoder.DisallowUnknownFields()
	var grant productionExitGrant
	invalid := errors.New("invalid production exit authorization")
	if decoder.Decode(&grant) != nil || decoder.Decode(new(any)) != io.EOF ||
		!productionIDPattern.MatchString(grant.AuthorizationID) || len(grant.Tunnels) < 1 || len(grant.Tunnels) > 8 {
		return nil, invalid
	}
	tunnels, rules := make(map[int]bool), make(map[int]bool)
	for _, scope := range grant.Tunnels {
		if scope.TunnelID <= 0 || scope.EntryHostID <= 0 || scope.DeviceGroupID <= 0 || tunnels[scope.TunnelID] ||
			len(scope.Exits) < 2 || len(scope.Exits) > 32 || len(scope.Rules) < 1 || len(scope.Rules) > 120 {
			return nil, invalid
		}
		tunnels[scope.TunnelID] = true
		hosts := map[int]bool{scope.EntryHostID: true}
		endpoints := make(map[string]bool)
		for _, exit := range scope.Exits {
			if exit.HostID <= 0 || hosts[exit.HostID] || endpoints[exit.Endpoint] || !publicExitEndpoint(exit.Endpoint) {
				return nil, invalid
			}
			hosts[exit.HostID], endpoints[exit.Endpoint] = true, true
		}
		for _, rule := range scope.Rules {
			if rule.ID <= 0 || rules[rule.ID] || !publicExitEndpoint(rule.Target) {
				return nil, invalid
			}
			rules[rule.ID] = true
		}
	}
	return &grant, nil
}

var productionExitGrantForProcess = sync.OnceValue(func() *productionExitGrant {
	path := os.Getenv("FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE")
	if !filepath.IsAbs(path) || os.Getenv("FORWARDMAX_ISOLATED_EXIT_EXECUTION") == "1" ||
		os.Getenv("FORWARDMAX_ISOLATED_EXIT_RESILIENCE") == "1" {
		return nil
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 128<<10 ||
		info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return nil
	}
	grant, _ := readProductionExitGrant(file)
	return grant
})

func fxpExitProductionGrant() *productionExitGrant {
	if os.Getenv("FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE") == "" {
		return nil
	}
	return productionExitGrantForProcess()
}

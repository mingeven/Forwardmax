package reality

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/poouo/Forwardx/agent/httpsproxy"
)

// Runs the same TLS check as the deployed Agent, from an isolated CI runner.
func TestIngressPublicRealityPresets(t *testing.T) {
	path := os.Getenv("FORWARDMAX_TEST_REALITY_PRESETS")
	if path == "" {
		t.Skip("set FORWARDMAX_TEST_REALITY_PRESETS on an authorized test runner")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	if err := json.Unmarshal(data, &names); err != nil ||
		strings.Join(names, ",") != "www.nvidia.com,www.amd.com,www.apple.com,www.intel.com" {
		t.Fatalf("unexpected default presets: %v %q", err, names)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	resolver := &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(address)
		ip, parseErr := netip.ParseAddr(host)
		if err != nil || parseErr != nil || !ip.Is4() {
			return nil, errors.New("IPv4 resolver unavailable")
		}
		return (&net.Dialer{}).DialContext(ctx, network+"4", address)
	}}
	type result struct{ name, ip, reason string }
	probes := make(chan result, len(names))
	for _, name := range names {
		go func() {
			ips, err := resolver.LookupNetIP(ctx, "ip4", name+".")
			if err != nil {
				probes <- result{name: name, reason: "IPv4 DNS query failed: " + err.Error()}
				return
			}
			count := 0
			for _, address := range ips {
				if !httpsproxy.IsPublicIPv4(address) {
					continue
				}
				count++
				if verifyRealityCover(ctx, address.String(), name) {
					probes <- result{name: name, ip: address.String()}
					return
				}
				if count == 4 {
					break
				}
			}
			reason := "no public IPv4 A record"
			if count > 0 {
				reason = "Agent TLS 1.3 or certificate verification failed"
			}
			probes <- result{name: name, reason: reason}
		}()
	}
	passed := 0
	for range names {
		probe := <-probes
		if probe.ip == "" {
			t.Logf("%s: %s", probe.name, probe.reason)
		} else {
			passed++
			t.Logf("%s: Agent TLS 1.3 and certificate verified over IPv4 %s", probe.name, probe.ip)
		}
	}
	if passed == 0 {
		t.Fatal("none of the four public REALITY presets passed from this runner")
	}
}

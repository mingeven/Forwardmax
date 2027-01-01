package main

import (
	"encoding/json"
	"slices"
	"testing"
)

func TestTrafficIdentityRejectsConflictingPorts(t *testing.T) {
	a := localRuleState{RuleID: 42, Port: "22022", Protocol: "both", ForwardType: "gost"}
	other := a
	other.RuleID = 43
	other.Port = "22023"
	for _, engine := range []string{"gost", "guard", "forwardx", "iptables", "nftables"} {
		b := a
		b.RuleID = 44
		b.ForwardType = engine
		for _, port := range []string{"22022", "022022", " 22022 "} {
			b.Port = port
			for _, input := range [][]localRuleState{{a, b, other}, {b, other, a}, {a, other, a, b}} {
				if got := collectableRuleTrafficStates(input); !slices.Equal(got, []localRuleState{other}) {
					t.Errorf("collision counted %v", got)
				}
			}
		}
	}
	if got := collectableRuleTrafficStates([]localRuleState{a, a, other}); !slices.Equal(got, []localRuleState{a, other}) {
		t.Fatal(got)
	}
	if got := collectableRuleTrafficStates([]localRuleState{a}); len(got) != 1 {
		t.Fatal(got)
	}
}
func TestGostTrafficConflictingLocalOwners(t *testing.T) {
	a := localRuleState{RuleID: 42, Port: "22022", ForwardType: "gost", Protocol: "tcp"}
	b := a
	b.RuleID = 7
	sv := gostTrafficFixture("tcp", 5, 0)
	sv["name"] = "fwx-7-tcp"
	raw, _ := json.Marshal(map[string]any{"services": []any{gostTrafficFixture("tcp", 100, 200), sv}})
	for _, input := range [][]localRuleState{{a, b}, {b, a}} {
		got, e := parseGostTrafficSnapshot(raw, input, "test")
		if e != nil || len(got) != 0 {
			t.Fatalf("ambiguous sample: %v %v", got, e)
		}
	}
	for _, item := range []localRuleState{a, b} {
		got, e := parseGostTrafficSnapshot(raw, []localRuleState{item}, "test")
		if e != nil || len(got) != 1 || got[item.Port].ruleID != item.RuleID {
			t.Fatal(got, e)
		}
	}
}

// The on-disk inventory has one port_N.rule file. A legacy controller can
// remember two owners even though only the last file is still visible.
func TestTrafficIdentityLostPortMarker(t *testing.T) {
	defer rememberDesiredRunningRules(nil)
	a := runningRule{RuleID: 42, SourcePort: 22022, ForwardType: "gost", Protocol: "tcp"}
	b := a
	b.RuleID = 43
	marker := []localRuleState{{RuleID: 42, Port: "22022", Protocol: "tcp", ForwardType: "gost"}}
	for _, protocol := range []string{"tcp", "udp"} {
		b.Protocol = protocol
		rememberDesiredRunningRules([]runningRule{a, b})
		if got := collectableRuleTrafficStates(marker); len(got) > 0 {
			t.Errorf("surviving marker hid another %s owner: %+v", protocol, got)
		}
	}
	rememberDesiredRunningRules([]runningRule{a, a})
	if got := collectableRuleTrafficStates(marker); len(got) != 1 {
		t.Fatal("same rule alias")
	}
	rememberDesiredRunningRules(nil)
	if got := collectableRuleTrafficStates(marker); len(got) != 1 {
		t.Fatal("offline legacy state")
	}
}

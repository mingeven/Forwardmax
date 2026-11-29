package main

import (
	"context"
	"net"
	"net/http"
	"syscall"
	"testing"
	"time"
)

func TestResilientPresenceShortensOnlyTransportCooldown(t *testing.T) {
	noRoute := &net.OpError{Op: "dial", Net: "tcp4", Err: syscall.ENETUNREACH}
	for _, row := range []struct {
		name    string
		enabled bool
		err     error
		delay   time.Duration
		want    time.Duration
	}{
		{"legacy", false, noRoute, time.Minute, time.Minute},
		{"no-route", true, noRoute, time.Minute, agentPresenceInterval},
		{"timeout", true, context.DeadlineExceeded, time.Minute, agentPresenceInterval},
		{"preserve-short-backoff", true, noRoute, time.Second, time.Second},
		{"respect-throttle", true, agentHTTPStatusError{StatusCode: http.StatusTooManyRequests}, time.Minute, time.Minute},
		{"respect-auth-failure", true, agentHTTPStatusError{StatusCode: http.StatusUnauthorized}, time.Minute, time.Minute},
	} {
		t.Run(row.name, func(t *testing.T) {
			if got := resilientPresenceRetryDelay(row.enabled, row.err, row.delay); got != row.want {
				t.Fatalf("presence retry delay=%s want=%s", got, row.want)
			}
		})
	}
}

// Acknowledged duplicates cannot refresh an FXP lease. A replacement process
// still receives the exact snapshot previously accepted by another process.
func TestResilientPresenceDuplicatePolicyIsPerProcess(t *testing.T) {
	runtime := &fxpProcess{configPath: "initial"}
	policy := []byte(`{"resilience":{"revision":1}}`)
	snapshot := appliedExitUpdate{process: runtime, policy: policy}
	if !snapshot.matches(runtime, append([]byte(nil), policy...)) ||
		snapshot.matches(&fxpProcess{configPath: runtime.configPath}, policy) ||
		snapshot.matches(runtime, []byte(`{"resilience":{"revision":2}}`)) {
		t.Fatal("incorrect duplicate detection for a lease or process change")
	}
}

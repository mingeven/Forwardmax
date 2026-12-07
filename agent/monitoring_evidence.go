package main

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"sync"
	"time"
)

var monitoringEvidencePath = os.Getenv("FORWARDMAX_MONITORING_EVIDENCE_FILE")

type monitoringWriteTotals struct {
	PresenceBodyBytes uint64 `json:"presenceBodyBytes"`
	MonitorBodyBytes  uint64 `json:"monitorBodyBytes"`
	MonitorWrites     uint64 `json:"monitorWrites"`
}

var monitoringWrites struct {
	sync.Mutex
	monitoringWriteTotals
}

func traceMonitoringWrite(req *http.Request, payload any, bodyBytes int) *http.Request {
	fields, _ := payload.(map[string]any)
	monitorBytes := 0
	for _, name := range [...]string{"monitoringGzip", "monitoringSample", "hostInterfaceSamples"} {
		if value, ok := fields[name]; ok {
			if raw, err := json.Marshal(value); err == nil {
				// Quotes, colon and one comma surround the exact JSON value.
				// The encrypted envelope hex-encodes each plaintext byte.
				monitorBytes += hex.EncodedLen(len(name) + len(raw) + 4)
			}
		}
	}
	trace := &httptrace.ClientTrace{WroteRequest: func(info httptrace.WroteRequestInfo) {
		if info.Err != nil {
			return
		}
		monitoringWrites.Lock()
		defer monitoringWrites.Unlock()
		monitoringWrites.PresenceBodyBytes += uint64(bodyBytes)
		monitoringWrites.MonitorBodyBytes += uint64(monitorBytes)
		if monitorBytes > 0 {
			monitoringWrites.MonitorWrites++
		}
	}}
	return req.WithContext(httptrace.WithClientTrace(req.Context(), trace))
}

func publishMonitoringEvidence(path string) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		monitoringWrites.Lock()
		totals := monitoringWrites.monitoringWriteTotals
		monitoringWrites.Unlock()
		raw, _ := json.Marshal(struct {
			PID      int   `json:"pid"`
			Started  int64 `json:"startedAt"`
			SampleAt int64 `json:"sampledAt"`
			monitoringWriteTotals
		}{os.Getpid(), agentProcessStartedAt.UnixMilli(), time.Now().UnixMilli(), totals})
		if err := writeMonitoringEvidence(path, raw); err != nil {
			logf("could not write monitoring evidence: %v", err)
			return
		}
		<-ticker.C
	}
}

func writeMonitoringEvidence(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".forwardmax-monitoring-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), path)
}

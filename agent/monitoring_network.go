package main

import (
	"os"
	"strings"
	"sync/atomic"
	"time"
)

const hostNetworkReportInterval = 2 * time.Second

var hostInterfaceSampling atomic.Bool
var hostInterfaceLatest atomic.Pointer[hostInterfaceBatch]
var hostInterfaceReportedTick atomic.Int64
var hostInterfaceReady = make(chan struct{}, 1)

type hostInterfaceSnapshot struct {
	Tick             int64           `json:"tick"`
	DefaultInterface string          `json:"defaultInterface,omitempty"`
	Interfaces       []monitoringNIC `json:"interfaces"`
}

type hostInterfaceBatch struct {
	Process   string                  `json:"process"`
	StartedAt int64                   `json:"startedAt"`
	SentTick  int64                   `json:"sentTick"`
	Samples   []hostInterfaceSnapshot `json:"samples"`
}

func sampleHostInterfaces() hostInterfaceSnapshot {
	netdev, _ := os.ReadFile("/proc/net/dev")
	routes, _ := os.ReadFile("/proc/net/route")
	snapshot := hostInterfaceSnapshot{
		Tick: time.Since(agentProcessStartedAt).Milliseconds(), DefaultInterface: defaultIPv4NetworkInterface(routes),
		Interfaces: monitoringNetworkInterfaces(string(netdev)),
	}
	for index := range snapshot.Interfaces {
		nic := &snapshot.Interfaces[index]
		identity, _ := os.ReadFile("/sys/class/net/" + nic.Name + "/ifindex")
		nic.Identity = strings.TrimSpace(string(identity))
	}
	return snapshot
}

func monitorHostInterfaces() {
	var previous []hostInterfaceSnapshot
	var lastSignal time.Time
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for now := range ticker.C {
		if !hostInterfaceSampling.Load() {
			previous = nil
			hostInterfaceLatest.Store(nil)
			continue
		}
		sample := sampleHostInterfaces()
		batch := make([]hostInterfaceSnapshot, 0, 3)
		batch = append(batch, previous...)
		batch = append(batch, sample)
		hostInterfaceLatest.Store(&hostInterfaceBatch{
			Process: monitoringProcessID(), StartedAt: agentProcessStartedAt.UnixMilli(), Samples: batch,
		})
		previous = batch[max(0, len(batch)-2):]
		if now.Sub(lastSignal) >= hostNetworkReportInterval {
			lastSignal = now
			select {
			case hostInterfaceReady <- struct{}{}:
			default:
			}
		}
	}
}

func pendingHostInterfaces(now time.Time) *hostInterfaceBatch {
	if !hostInterfaceSampling.Load() {
		return nil
	}
	batch := hostInterfaceLatest.Load()
	if batch == nil {
		return nil
	}
	latestTick := batch.Samples[len(batch.Samples)-1].Tick
	sentTick := now.Sub(agentProcessStartedAt).Milliseconds()
	reported := hostInterfaceReportedTick.Load()
	if latestTick <= reported || (reported > 0 && latestTick-reported < 1500) || sentTick-latestTick > 2500 {
		return nil
	}
	result := *batch
	result.SentTick = sentTick
	return &result
}

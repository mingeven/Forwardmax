package main

import (
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestMonitoringNetworkIperfCapture(t *testing.T) {
	iperf, destination := os.Getenv("FORWARDMAX_IPERF3"), os.Getenv("FORWARDMAX_BANDWIDTH_CAPTURE")
	if iperf == "" || destination == "" {
		t.Skip("set FORWARDMAX_IPERF3 and FORWARDMAX_BANDWIDTH_CAPTURE for actual isolated IPv4 traffic")
	}
	iface := os.Getenv("FORWARDMAX_BANDWIDTH_INTERFACE")
	if iface == "" {
		iface = "lo"
	}
	serverIP, remotePort := "127.0.0.1", ""
	if remote := os.Getenv("FORWARDMAX_BANDWIDTH_PEER"); remote != "" {
		var err error
		serverIP, remotePort, err = net.SplitHostPort(remote)
		if err != nil {
			t.Fatal(err)
		}
	}
	bind := net.ParseIP(serverIP)
	if bind == nil || bind.To4() == nil || (!bind.IsLoopback() && !bind.IsPrivate()) {
		t.Fatal("fixture requires a local loopback or isolated private IPv4")
	}
	go monitorHostInterfaces()
	hostInterfaceSampling.Store(true)
	defer hostInterfaceSampling.Store(false)

	type observation struct {
		Sample hostInterfaceSnapshot
		RX     uint64
		TX     uint64
	}
	type capture struct {
		Name  string
		Start int64
		End   int64
		Iperf json.RawMessage
	}
	var runs []capture
	var observations []observation
	var batches []*hostInterfaceBatch
	counter := func(name string) uint64 {
		data, err := os.ReadFile("/sys/class/net/" + iface + "/statistics/" + name + "_bytes")
		if err != nil {
			t.Fatal(err)
		}
		value, err := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	take := func() {
		batch := pendingHostInterfaces(time.Now())
		if batch == nil {
			return
		}
		batches = append(batches, batch)
		hostInterfaceReportedTick.Store(batch.Samples[len(batch.Samples)-1].Tick)
		sample := sampleHostInterfaces()
		observations = append(observations, observation{sample, counter("rx"), counter("tx")})
	}
	tick := func() int64 { return time.Since(agentProcessStartedAt).Milliseconds() }
	captureTraffic := func(label string, duration int, args ...string) {
		port := remotePort
		if port == "" {
			socket, err := net.Listen("tcp4", net.JoinHostPort(serverIP, "0"))
			if err != nil {
				t.Fatal(err)
			}
			port = strconv.Itoa(socket.Addr().(*net.TCPAddr).Port)
			socket.Close()
			server := exec.Command(iperf, "-s", "-4", "-B", serverIP, "-p", port, "-1", "--idle-timeout", "10")
			if err := server.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = server.Process.Kill(); _ = server.Wait() }()
			time.Sleep(150 * time.Millisecond)
		}
		client := exec.Command(iperf, append([]string{"-c", serverIP, "-4", "-p", port, "-t", strconv.Itoa(duration), "--json"}, args...)...)
		start := tick()
		completed := make(chan struct{})
		var output []byte
		var err error
		go func() { defer close(completed); output, err = client.Output() }()
		timeout := time.NewTimer(time.Duration(duration+12) * time.Second)
		defer timeout.Stop()
		for running := true; running; {
			select {
			case <-hostInterfaceReady:
				take()
			case <-completed:
				running = false
			case <-timeout.C:
				if client.Process != nil {
					_ = client.Process.Kill()
				}
				t.Fatal("iperf client timed out")
			}
		}
		if err != nil || !json.Valid(output) {
			t.Fatalf("%s: %v: %s", label, err, output)
		}
		var result struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal(output, &result); err != nil || result.Error != "" {
			t.Fatalf("%s: invalid iperf3 result: %v %s", label, err, result.Error)
		}
		end := tick()
		if end-start < int64(duration)*1000-500 {
			t.Fatalf("%s: iperf3 returned after only %d ms", label, end-start)
		}
		runs = append(runs, capture{label, start, end, output})
	}
	start := tick()
	for tick()-start < 4500 {
		select {
		case <-hostInterfaceReady:
			take()
		case <-time.After(5 * time.Second):
			t.Fatal("no idle sample")
		}
	}
	runs = append(runs, capture{Name: "idle", Start: start, End: tick()})
	// Reporting may slip to three seconds when a one-second ticker lands just
	// short of the two-second boundary. Preserve two interior reference points.
	const steadySeconds = 8
	for _, rate := range []string{"5M", "10M", "20M", "40M", "50M"} {
		captureTraffic(rate, steadySeconds, "-u", "-b", rate, "-l", "1200")
	}
	captureTraffic("bidir", steadySeconds, "--bidir", "-b", "20M")
	waitForSamples := func(duration time.Duration) {
		timer := time.NewTimer(duration)
		defer timer.Stop()
		for {
			select {
			case <-hostInterfaceReady:
				take()
			case <-timer.C:
				return
			}
		}
	}
	waitForSamples(3 * time.Second)
	captureTraffic("burst", 2, "-u", "-b", "50M", "-l", "1200")
	waitForSamples(3 * time.Second)
	captureTraffic("24-tcp-streams", steadySeconds, "-P", "24", "-b", "7M")
	file, err := os.Create(destination)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := json.NewEncoder(file).Encode(map[string]any{
		"interface": iface, "batches": batches, "observations": observations, "runs": runs,
	}); err != nil {
		t.Fatal(err)
	}
}

func BenchmarkMonitoringNetworkSampling(b *testing.B) {
	b.Run("legacy-two-counter-reads", func(b *testing.B) {
		for b.Loop() {
			_, _ = netBytes(0), netBytes(1)
		}
	})
	b.Run("per-interface-capture", func(b *testing.B) {
		for b.Loop() {
			_ = sampleHostInterfaces()
		}
	})
}

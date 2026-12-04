package reality

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNativeLandingProtocols(t *testing.T) {
	binary := os.Getenv("FORWARDMAX_TEST_XRAY")
	if binary == "" {
		t.Skip("set FORWARDMAX_TEST_XRAY to verified Xray")
	}
	if !verifiedBinary(binary, componentDigest()) {
		t.Fatal("expected exact pinned native Xray binary")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 55*time.Second)
	defer cancel()
	cover := startCover(t, ctx)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		_, _ = fmt.Fprint(w, "landing-confirmed "+host)
	}))
	defer target.Close()
	for _, mode := range []string{"shadowsocks", "vmess"} {
		t.Run(mode, func(t *testing.T) {
			runLandingFixture(t, ctx, binary, cover, target.URL, mode)
		})
	}
}

func runLandingFixture(t *testing.T, ctx context.Context, binary, cover, targetURL, mode string) {
	t.Helper()
	ruleCtx, stop := context.WithCancel(ctx)
	dir := t.TempDir()
	var children []chan struct{}
	t.Cleanup(func() {
		stop()
		for _, child := range children {
			<-child
		}
	})
	start := func(name string, profile object) {
		t.Helper()
		file := filepath.Join(dir, name+".json")
		if err := saveJSON(file, profile); err != nil {
			t.Fatal(err)
		}
		if err := exec.CommandContext(ruleCtx, binary, "run", "-test", "-c", file).Run(); err != nil {
			t.Fatalf("%s configuration: %v", name, err)
		}
		cmd := xrayCommand(ruleCtx, binary, file)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		children = append(children, done)
		go func() { _ = cmd.Wait(); close(done) }()
	}
	s := fixtureSpec(t)
	s.ServerName = "cover.fixture.example"
	realPort := freePort(t)
	link, err := newRelay(ruleCtx, s, filepath.Join(dir, "traffic.json"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stop(); <-link.closed })
	link.target = fmt.Sprintf("127.0.0.1:%d", realPort)
	start("ingress", serverProfile(s, "127.0.0.1", cover, link.listener.Addr().(*net.TCPAddr).Port, link.secret))
	receiving := object{"listen": "127.0.0.1", "port": realPort, "protocol": mode}
	chain := object{"protocol": mode, "streamSettings": object{"sockopt": object{"dialerProxy": "protection"}}}
	switch mode {
	case "shadowsocks":
		receiving["settings"] = object{"method": "chacha20-ietf-poly1305", "password": "fixture-only", "network": "tcp"}
		chain["settings"] = object{"servers": []object{{
			"address": s.TargetIP, "port": s.TargetPort, "method": "chacha20-ietf-poly1305", "password": "fixture-only",
		}}}
	case "vmess":
		id := "784acf5b-68e9-4ade-95d7-049775a81870"
		receiving["settings"] = object{"clients": []object{{"id": id}}}
		chain["settings"] = object{"vnext": []object{{
			"address": s.TargetIP, "port": s.TargetPort, "users": []object{{"id": id, "security": "auto"}},
		}}}
	}
	start("landing", object{"log": object{"loglevel": "none"}, "inbounds": []object{receiving},
		"outbounds": []object{{"protocol": "freedom", "settings": object{"finalRules": []object{{
			"action": "allow", "network": "tcp", "ip": []string{"127.0.0.1/32"},
		}}}}},
	})
	if err := probe(ruleCtx, binary, dir, "127.0.0.1", s, link); err != nil {
		t.Fatalf("managed readiness: %v", err)
	}
	port, secret := freePort(t), newSecret()
	client := clientProfile(s, "127.0.0.1", port, secret)
	tunnel := client["outbounds"].([]object)[0]
	tunnel["tag"] = "protection"
	client["outbounds"] = []object{chain, tunnel}
	start("client", client)

	var response []byte
	for attempt := 0; attempt < 10; attempt++ {
		cmd := exec.CommandContext(ruleCtx, "curl", "-q", "-4fsS", "--noproxy", "", "--max-time", "14",
			"--socks5-hostname", fmt.Sprintf("127.0.0.1:%d", port), "--proxy-user", "forwardmax:"+secret, targetURL)
		response, err = cmd.Output()
		if err == nil {
			break
		}
		if exited, ok := err.(*exec.ExitError); !ok || exited.ExitCode() != 7 {
			t.Fatalf("nested proxy request: %v", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	if strings.TrimSpace(string(response)) != "landing-confirmed 127.0.0.1" {
		t.Fatal("unexpected landing peer")
	}
	traffic := link.snapshot(time.Now(), false)
	if traffic.In == 0 || traffic.Out == 0 {
		t.Fatal("no traffic through the monitored TCP boundary")
	}
	t.Logf("%s authenticated and received HTTP over IPv4; rule bytes up=%d down=%d", mode, traffic.In, traffic.Out)
}

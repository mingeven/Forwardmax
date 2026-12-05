package reality

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/proxy"
)

func TestPrivateHysteriaCertificateRenewal(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	first, err := privateHysteriaTLS(dir, "hy.fixture.invalid", "11.77.55.80", now)
	if err != nil {
		t.Fatal(err)
	}
	reopened, err := privateHysteriaTLS(dir, "hy.fixture.invalid", "11.77.55.80", now)
	if err != nil || *reopened.trust != *first.trust {
		t.Fatalf("restart changed trust: %v", err)
	}
	renewed, err := privateHysteriaTLS(dir, "hy.fixture.invalid", "11.77.55.80", now.AddDate(0, 2, 20))
	if err != nil || renewed.trust.CA != first.trust.CA || renewed.trust.Fingerprint == first.trust.Fingerprint || renewed.trust.ExpiresAt <= first.trust.ExpiresAt {
		t.Fatalf("renewal must keep CA and replace leaf: %v", err)
	}
	if err := os.Remove(filepath.Join(dir, "authority.pem")); err != nil {
		t.Fatal(err)
	}
	if _, err := privateHysteriaTLS(dir, "hy.fixture.invalid", "11.77.55.80", now); err == nil {
		t.Fatal("lost CA key must not regenerate an identity")
	}
}

func TestIngressTLSChecksIdentity(t *testing.T) {
	name := "cover.fixture.invalid"
	cert, err := privateHysteriaTLS(t.TempDir(), name, "11.77.55.80", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	pair, err := tls.LoadX509KeyPair(cert.bundle, cert.bundle)
	if err != nil {
		t.Fatal(err)
	}
	serve := func(version uint16) net.Listener {
		listener, err := tls.Listen("tcp4", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{pair}, MaxVersion: version})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = listener.Close() })
		go func() {
			for {
				conn, err := listener.Accept()
				if err != nil {
					return
				}
				_ = conn.SetDeadline(time.Now().Add(time.Second))
				_ = conn.(*tls.Conn).Handshake()
				_ = conn.Close()
			}
		}()
		return listener
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(cert.trust.CA)) {
		t.Fatal("invalid fixture CA")
	}
	endpoint := serve(tls.VersionTLS13).Addr().String()
	if !verifyIngressTLS(context.Background(), endpoint, name, roots) ||
		verifyIngressTLS(context.Background(), endpoint, "other.fixture.invalid", roots) ||
		verifyIngressTLS(context.Background(), serve(tls.VersionTLS12).Addr().String(), name, roots) {
		t.Fatal("expected entry probe to verify TLS 1.3 and the actual SNI identity")
	}
}

func TestNativeHysteriaHopping(t *testing.T) {
	bin := os.Getenv("FORWARDMAX_TEST_HYSTERIA")
	if bin == "" {
		t.Skip("set FORWARDMAX_TEST_HYSTERIA")
	}
	if !verifiedBinary(bin, hysteriaDigest()) {
		t.Fatal("expected pinned Hysteria runtime")
	}
	ctx, end := context.WithTimeout(context.Background(), 50*time.Second)
	defer end()
	dir := t.TempDir()
	start := func(parent context.Context, mode, label string, profile object) func() {
		t.Helper()
		file := filepath.Join(dir, label+".json")
		if err := saveJSON(file, profile); err != nil {
			t.Fatal(err)
		}
		child, cancel := context.WithCancel(parent)
		output, err := os.Create(filepath.Join(dir, label+".log"))
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.CommandContext(child, bin, mode, "-c", file, "--disable-update-check", "-l", "info")
		cmd.Stdout, cmd.Stderr = output, output
		if err := cmd.Start(); err != nil {
			_ = output.Close()
			cancel()
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); _ = output.Close(); close(done) }()
		stop := sync.OnceFunc(func() {
			cancel()
			<-done
			if mode == "server" {
				if usage, ok := cmd.ProcessState.SysUsage().(*syscall.Rusage); ok {
					t.Logf("%s RSS_KiB=%d CPU_ms=%.2f", label, usage.Maxrss, float64(usage.Utime.Nano()+usage.Stime.Nano())/1e6)
				}
			}
		})
		t.Cleanup(stop)
		return stop
	}
	type fixture struct {
		link  *relay
		hops  *hysteriaHop
		port  int
		cert  hysteriaTLS
		spec  Spec
		close func()
	}
	newFixture := func(label string, marker byte, mode string) fixture {
		t.Helper()
		child, cancel := context.WithCancel(ctx)
		target, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		go func() {
			for {
				conn, err := target.Accept()
				if err != nil {
					return
				}
				go func() {
					defer conn.Close()
					if _, err := conn.Write([]byte{marker}); err == nil {
						_, _ = io.Copy(conn, conn)
					}
				}()
			}
		}()
		spec := fixtureSpec(t)
		spec.ServerName, spec.HostIP = label+".fixture.invalid", "11.77.55.80"
		spec.Password, spec.PrivateCA, spec.Congestion = newSecret(), true, mode
		if mode == "brutal" {
			spec.SendMbps, spec.ReceiveMbps = 9, 8
		}
		link, err := newRelay(child, spec, filepath.Join(dir, label+"-traffic.json"))
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		link.target = target.Addr().String()
		var public []*net.UDPConn
		for i := 0; i < 20; i++ {
			spec.Port, spec.HopPorts = udpFixturePort(t), 4
			public, err = listenHysteriaPorts("127.0.0.1", spec.Port, spec.HopPorts)
			if err == nil {
				break
			}
		}
		if err != nil {
			t.Fatal(err)
		}
		backend := udpFixturePort(t)
		hops := startHysteriaHop(public, backend)
		stop := sync.OnceFunc(func() { cancel(); _ = target.Close(); hops.close(); <-link.closed })
		t.Cleanup(stop)
		trust, err := privateHysteriaTLS(filepath.Join(dir, label), spec.ServerName, spec.HostIP, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		stopServer := start(child, "server", label+"-server", deployedHysteriaProfile(spec, "127.0.0.1", backend, trust, link))
		return fixture{link, hops, spec.Port, trust, spec, func() { stopServer(); stop() }}
	}
	first, second := newFixture("first", '1', "bbr"), newFixture("second", '2', "bbr")
	if extra, err := listenHysteriaPorts("127.0.0.1", second.port+1, 2); err == nil {
		for _, socket := range extra {
			_ = socket.Close()
		}
		t.Fatal("overlapping UDP listeners accepted")
	}

	connect := func(rule fixture, label, ca, pin string, expected bool) net.Conn {
		t.Helper()
		port := freePort(t)
		pass := newSecret()
		config := hysteriaClientProfile(rule.port, "127.0.0.1", rule.spec.ServerName, rule.spec.Password, port, pass, ca)
		config["server"] = fmt.Sprintf("127.0.0.1:%d-%d", rule.port, rule.port+rule.spec.HopPorts-1)
		config["transport"] = object{"type": "udp", "udp": object{"hopInterval": "5s"}}
		if pin != "" {
			config["tls"].(object)["pinSHA256"] = pin
		}
		if expected {
			config["bandwidth"] = object{"up": "25 mbps", "down": "25 mbps"}
		}
		stop := start(ctx, "client", label, config)
		dialer, err := proxy.SOCKS5("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
			&proxy.Auth{User: "forwardmax", Password: pass}, &net.Dialer{})
		if err != nil {
			t.Fatal(err)
		}
		deadline, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		for deadline.Err() == nil {
			conn, err := dialer.(proxy.ContextDialer).DialContext(deadline, "tcp", rule.link.request)
			if err == nil {
				if !expected {
					_ = conn.Close()
					t.Fatal("client authenticated using bad certificate trust")
				}
				t.Cleanup(func() { _ = conn.Close() })
				return conn
			}
			time.Sleep(100 * time.Millisecond)
		}
		stop()
		if expected {
			t.Fatal("native client could not connect")
		}
		return nil
	}
	connect(first, "wrong-ca", second.cert.caPath, "", false)
	connect(first, "wrong-pin", first.cert.caPath, fmt.Sprintf("%064d", 0), false)
	for _, rule := range []fixture{first, second} {
		for i := range rule.spec.HopPorts {
			rule.hops.observed[i].Store(0)
		}
	}
	a, b := connect(first, "valid-a", first.cert.caPath, "", true), connect(second, "valid-b", second.cert.caPath, "", true)
	verify := func(conn net.Conn, payload []byte) {
		t.Helper()
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		if len(payload) > 1 {
			if _, err := conn.Write(payload); err != nil {
				t.Fatal(err)
			}
		}
		actual := make([]byte, len(payload))
		if _, err := io.ReadFull(conn, actual); err != nil || !bytes.Equal(actual, payload) {
			t.Fatalf("stream interrupted or crossed between rules: %v", err)
		}
	}
	verify(a, []byte{'1'})
	verify(b, []byte{'2'})
	var fixed net.Conn
	if gost := os.Getenv("FORWARDMAX_TEST_GOST"); gost != "" {
		port := freePort(t)
		address := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
		child, cancel := context.WithCancel(ctx)
		command := exec.CommandContext(child, gost, "-L", "tcp://"+address+"/"+first.link.target)
		if err := command.Start(); err != nil {
			cancel()
			t.Fatal(err)
		}
		t.Cleanup(func() { cancel(); _ = command.Wait() })
		for i := 0; i < 25; i++ {
			fixed, _ = net.DialTimeout("tcp4", address, time.Second)
			if fixed != nil {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if fixed == nil {
			t.Fatal("could not connect to the unaffected GOST rule")
		}
		t.Cleanup(func() { _ = fixed.Close() })
		verify(fixed, []byte{'1'})
	}
	passes := 0
	for until := time.Now().Add(22 * time.Second); time.Now().Before(until); time.Sleep(100 * time.Millisecond) {
		verify(a, bytes.Repeat([]byte{'A'}, 2048))
		verify(b, bytes.Repeat([]byte{'B'}, 1024))
		passes++
	}
	for _, rule := range []fixture{first, second} {
		var ports []int
		for i := range rule.spec.HopPorts {
			if rule.hops.observed[i].Load() > 3 {
				ports = append(ports, rule.port+i)
			}
		}
		if len(ports) < 2 || rule.link.snapshot(time.Now(), false).Connection != 1 {
			t.Fatalf("could not prove data on multiple UDP ports for an unchanged TCP connection: %v", ports)
		}
		t.Logf("rule=%s ports=%v traffic=%+v", rule.spec.ServerName, ports, rule.link.snapshot(time.Now(), false))
	}
	second.close()
	recovered, err := listenHysteriaPorts("127.0.0.1", second.port, second.spec.HopPorts)
	if err != nil {
		t.Fatal(err)
	}
	for _, socket := range recovered {
		_ = socket.Close()
	}
	verify(a, []byte("healthy first rule"))
	if fixed != nil {
		verify(fixed, []byte("healthy GOST rule"))
		t.Log("unrelated native GOST TCP stream remained intact")
	}
	for _, label := range []string{"valid-a", "valid-b"} {
		output, readErr := os.ReadFile(filepath.Join(dir, label+".log"))
		if readErr != nil || !bytes.Contains(output, []byte(`"tx": 0`)) && !bytes.Contains(output, []byte(`"tx":0`)) {
			t.Fatalf("expected adaptive mode after offering a client rate: %v\n%s", readErr, output)
		}
	}
	t.Log("both official clients requested 25 Mbps and negotiated adaptive upload (tx=0)")
	brutal := newFixture("capped", '3', "brutal")
	burst := connect(brutal, "capped-client", brutal.cert.caPath, "", true)
	verify(burst, []byte{'3'})
	output, err := os.ReadFile(filepath.Join(dir, "capped-client.log"))
	if err != nil || (!bytes.Contains(output, []byte(`"tx": 1000000`)) && !bytes.Contains(output, []byte(`"tx":1000000`))) {
		t.Fatalf("expected the advertised 8 Mbps receive ceiling: %v\n%s", err, output)
	}
	brutal.close()
	verify(a, []byte("healthy after separate capped rule"))
	t.Log("official client requesting 25 Mbps negotiated a server-capped 8 Mbps Brutal upload")
	if sing := os.Getenv("FORWARDMAX_TEST_SING_BOX"); sing != "" {
		clientPort := freePort(t)
		config := object{"inbounds": []object{{"type": "socks", "listen": "127.0.0.1", "listen_port": clientPort}},
			"outbounds": []object{{"type": "hysteria2", "tag": "hy2", "server": "127.0.0.1", "server_port": first.port,
				"password": first.spec.Password, "tls": object{"enabled": true, "server_name": first.spec.ServerName,
					"certificate_path": first.cert.caPath}}}, "route": object{"final": "hy2"}}
		payload, err := json.Marshal(config)
		if err != nil {
			t.Fatal(err)
		}
		configPath := filepath.Join(dir, "sing-box.json")
		if err := os.WriteFile(configPath, payload, 0600); err != nil {
			t.Fatal(err)
		}
		child, stop := context.WithCancel(ctx)
		command := exec.CommandContext(child, sing, "run", "-c", configPath)
		var output bytes.Buffer
		command.Stderr = &output
		if err := command.Start(); err != nil {
			stop()
			t.Fatal(err)
		}
		defer func() {
			stop()
			_ = command.Wait()
			if t.Failed() {
				t.Logf("sing-box client log:\n%s", output.Bytes())
			}
		}()
		dial, err := proxy.SOCKS5("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(clientPort)), nil, &net.Dialer{})
		if err != nil {
			t.Fatal(err)
		}
		deadline, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		for deadline.Err() == nil {
			conn, err := dial.(proxy.ContextDialer).DialContext(deadline, "tcp", first.link.request)
			if err == nil {
				defer conn.Close()
				verify(conn, []byte{'1'})
				verify(conn, []byte("sing-box trusted the resource CA"))
				t.Log("sing-box real IPv4 QUIC connection accepted the private CA")
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if deadline.Err() != nil {
			t.Fatal("sing-box did not establish a trusted connection")
		}
	}
	t.Logf("two ongoing TCP streams crossed UDP ports over %d exchanges; retained healthy rule and reclaimed stopped rule ports; firewall changes=0", passes)
}

func TestNativeGOSTUDPRegression(t *testing.T) {
	binary := os.Getenv("FORWARDMAX_TEST_GOST")
	if binary == "" {
		t.Skip("set FORWARDMAX_TEST_GOST")
	}
	echo, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		buf := make([]byte, 1024)
		for {
			n, peer, err := echo.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			_, _ = echo.WriteToUDPAddrPort(buf[:n], peer)
		}
	}()
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(udpFixturePort(t)))
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	cmd := exec.CommandContext(ctx, binary, "-L", "udp://"+address+"/"+echo.LocalAddr().String())
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	defer func() { cancel(); _ = cmd.Wait() }()
	conn, err := net.Dial("udp4", address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	want := []byte("forwardmax native GOST UDP regression")
	for ctx.Err() == nil {
		_ = conn.SetDeadline(time.Now().Add(150 * time.Millisecond))
		_, _ = conn.Write(want)
		buf := make([]byte, 128)
		if n, err := conn.Read(buf); err == nil && bytes.Equal(buf[:n], want) {
			t.Log("real IPv4 UDP datagram forwarded and echoed through native GOST")
			return
		}
	}
	t.Fatal("GOST UDP did not relay to the IPv4 fixture")
}

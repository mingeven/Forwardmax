package reality

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/poouo/Forwardx/agent/httpsproxy"
	"golang.org/x/net/proxy"
)

func (m *Manager) hysteriaCertificate(ctx context.Context, s Spec) (hysteriaTLS, error) {
	m.certMu.Lock()
	defer m.certMu.Unlock()
	path := filepath.Join(m.root, "certificates", s.ResourceKey)
	if s.PrivateCA {
		return privateHysteriaTLS(path, s.ServerName, s.HostIP, time.Now())
	}
	bundle, expiry, err := httpsproxy.ForwardingCertificate(ctx, path, s.ServerName, s.AllowHTTP, s.AllowTLS)
	return hysteriaTLS{bundle: bundle, trust: &certificateTrust{ExpiresAt: expiry.Unix()}}, err
}

func (m *Manager) serveHysteria(parent context.Context, rule *deployment, config string) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	s := rule.spec
	m.set(rule, "installing", "", nil)
	m.assetMu.Lock()
	binary, err := installHysteria(ctx, m.root, m.panel(), m.client)
	m.assetMu.Unlock()
	if err != nil {
		return err
	}
	listener := ingressIPv4(s.HostIP)
	if listener == "" {
		return errors.New("listener_address")
	}
	public, err := listenHysteriaPorts(listener, s.Port, max(1, s.HopPorts))
	if err != nil {
		return errors.New("listener_unavailable")
	}
	defer func() {
		for _, socket := range public {
			_ = socket.Close()
		}
	}()
	bindAddress, bindPort := listener, s.Port
	if s.HopPorts == 0 {
		_ = public[0].Close()
	}

	m.set(rule, "certificate", "", nil)
	certificate, err := m.hysteriaCertificate(ctx, s)
	if err != nil {
		return errors.New("certificate_failed")
	}
	m.set(rule, "applying", "", nil)
	link, err := newRelay(ctx, s, filepath.Join(filepath.Dir(config), "traffic.json"))
	if err != nil {
		return errors.New("relay_unavailable")
	}
	defer func() { cancel(); <-link.closed }()
	if s.HopPorts > 0 {
		local, err := listenHysteriaPorts("127.0.0.1", 0, 1)
		if err != nil {
			return errors.New("listener_unavailable")
		}
		bindAddress, bindPort = "127.0.0.1", local[0].LocalAddr().(*net.UDPAddr).Port
		_ = local[0].Close()
		hop := startHysteriaHop(public, bindPort)
		defer hop.close()
		m.mu.Lock()
		rule.hop = hop
		m.mu.Unlock()
	}
	if err := saveJSON(config, deployedHysteriaProfile(s, bindAddress, bindPort, certificate, link)); err != nil {
		return errors.New("state_storage")
	}

	cmd := hysteriaCommand(ctx, binary, "server", config)
	if err := cmd.Start(); err != nil {
		return errors.New("hysteria_start")
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); cancel(); close(exited) }()
	defer func() { cancel(); <-exited }()
	m.set(rule, "checking", "", nil)
	if err := probeHysteria(ctx, binary, filepath.Dir(config), listener, s, link, certificate.caPath); err != nil {
		return err
	}
	m.mu.Lock()
	rule.report.Trust = certificate.trust
	m.mu.Unlock()
	m.set(rule, "running", "", link)

	renew := time.NewTicker(6 * time.Hour)
	defer renew.Stop()
	for {
		select {
		case <-ctx.Done():
			return errors.New("hysteria_exit")
		case <-renew.C:
			// Hysteria reads renewed PEM bundles at handshake time. A
			// renewal failure does not terminate established connections.
			if next, err := m.hysteriaCertificate(ctx, s); err != nil {
				m.set(rule, "error", "certificate_failed", nil)
			} else {
				m.mu.Lock()
				rule.report.Trust = next.trust
				m.mu.Unlock()
				m.set(rule, "running", "", link)
			}
		}
	}
}

func hysteriaCommand(ctx context.Context, binary, mode, config string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, binary, mode, "-c", config, "--disable-update-check", "-l", "error")
	cmd.Dir = filepath.Dir(config)
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	return cmd
}

func probeHysteria(parent context.Context, binary, dir, address string, s Spec, link *relay, ca string) error {
	ctx, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	socket, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return errors.New("probe_listener")
	}
	port := socket.Addr().(*net.TCPAddr).Port
	_ = socket.Close()
	password := newSecret()
	file := filepath.Join(dir, "probe.json")
	defer os.Remove(file)
	if err := saveJSON(file, hysteriaClientProfile(s.Port, address, s.ServerName, s.Password, port, password, ca)); err != nil {
		return errors.New("state_storage")
	}
	cmd := hysteriaCommand(ctx, binary, "client", file)
	if err := cmd.Start(); err != nil {
		return errors.New("probe_listener")
	}
	defer func() { cancel(); _ = cmd.Wait() }()
	dialer, err := proxy.SOCKS5("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
		&proxy.Auth{User: "forwardmax", Password: password}, &net.Dialer{})
	if err != nil {
		return errors.New("probe_listener")
	}
	for {
		conn, err := dialer.(proxy.ContextDialer).DialContext(ctx, "tcp", link.request)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		select {
		case <-ctx.Done():
			return errors.New("protocol_or_target")
		case <-time.After(150 * time.Millisecond):
		}
	}
}

package reality

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/proxy"
)

type Report struct {
	ID               string            `json:"id"`
	Revision         int               `json:"revision"`
	Phase            string            `json:"phase"`
	Error            string            `json:"error,omitempty"`
	Usage            *Usage            `json:"usage,omitempty"`
	Trust            *certificateTrust `json:"trust,omitempty"`
	ObservedUDPPorts []int             `json:"observedUDPPorts,omitempty"`
	Runtime          *RuntimeEvidence  `json:"runtime,omitempty"`
}

type RuntimeEvidence struct {
	Protocol        string `json:"protocol"`
	Kernel          string `json:"kernel"`
	Version         string `json:"version"`
	Address         string `json:"address"`
	Port            int    `json:"port"`
	Configured      bool   `json:"configured"`
	Started         bool   `json:"started"`
	Listening       bool   `json:"listening"`
	Handshake       bool   `json:"handshake"`
	TargetConnected bool   `json:"targetConnected"`
}

type Instructions struct {
	Rules  []Spec       `json:"rules"`
	Forget []string     `json:"forget"`
	Checks []SetupCheck `json:"checks,omitempty"`
}

type deployment struct {
	spec   Spec
	report Report
	cancel context.CancelFunc
	done   chan struct{}
	relay  *relay
	hop    *hysteriaHop
}

type Manager struct {
	root         string
	panel        func() string
	client       *http.Client
	assetMu      sync.Mutex
	certMu       sync.Mutex
	mu           sync.Mutex
	rules        map[string]*deployment
	inbox        chan Instructions
	setupResults map[string]setupRecord
	setupLimit   chan struct{}
}

func NewManager(root string, panel func() string, client *http.Client) (*Manager, error) {
	if err := os.MkdirAll(filepath.Join(root, "rules"), 0700); err != nil {
		return nil, err
	}
	return &Manager{root: root, panel: panel, client: client, rules: map[string]*deployment{}, inbox: make(chan Instructions, 1), setupResults: map[string]setupRecord{}, setupLimit: make(chan struct{}, 8)}, nil
}

func (m *Manager) Enqueue(next Instructions) {
	select {
	case m.inbox <- next:
	default:
		// The next authenticated presence will deliver any unacknowledged revision.
	}
}

func (m *Manager) ruleDir(id string) string {
	return filepath.Join(m.root, "rules", id)
}

func (m *Manager) Run(ctx context.Context) {
	dirs, _ := os.ReadDir(filepath.Join(m.root, "rules"))
	for _, dir := range dirs {
		if !dir.IsDir() || !resourceID.MatchString(dir.Name()) {
			continue
		}
		data, err := os.ReadFile(filepath.Join(m.ruleDir(dir.Name()), "desired.json"))
		var spec Spec
		if err == nil && json.Unmarshal(data, &spec) == nil && spec.ID == dir.Name() {
			m.apply(ctx, spec)
		}
	}
	for {
		select {
		case <-ctx.Done():
			return
		case next := <-m.inbox:
			for index, check := range next.Checks {
				if index >= 32 {
					break
				}
				m.checkSetup(ctx, check)
			}
			for _, spec := range next.Rules {
				m.apply(ctx, spec)
			}
			for _, id := range next.Forget {
				m.forget(id)
			}
		}
	}
}

func (m *Manager) apply(parent context.Context, spec Spec) {
	if !resourceID.MatchString(spec.ID) || spec.Revision < 1 {
		return
	}
	m.mu.Lock()
	previous := m.rules[spec.ID]
	if (previous != nil && previous.spec.Revision >= spec.Revision) || (previous == nil && len(m.rules) >= MaxRules*2) {
		m.mu.Unlock()
		return
	}
	if !spec.valid() {
		m.mu.Unlock()
		return
	}
	path := m.ruleDir(spec.ID)
	persisted := spec
	if spec.State == "delete" || spec.State == "stopped" {
		persisted = Spec{ID: spec.ID, Revision: spec.Revision, State: spec.State}
	}
	if err := os.MkdirAll(path, 0700); err != nil || saveJSON(filepath.Join(path, "desired.json"), persisted) != nil {
		m.mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(parent)
	current := &deployment{spec: spec, report: Report{ID: spec.ID, Revision: spec.Revision, Phase: "applying"},
		cancel: cancel, done: make(chan struct{})}
	m.rules[spec.ID] = current
	m.mu.Unlock()
	if previous != nil {
		previous.cancel()
	}
	go func() {
		defer close(current.done)
		if previous != nil {
			<-previous.done
		}
		if ctx.Err() != nil {
			return
		}
		config := filepath.Join(path, "xray.json")
		if spec.State == "delete" {
			_ = os.Remove(config)
			_ = os.Remove(filepath.Join(path, "traffic.json"))
			m.set(current, "deleted", "", nil)
			return
		}
		if spec.State == "stopped" && spec.valid() {
			_ = os.Remove(config)
			m.set(current, "stopped", "", nil)
			return
		}
		if !spec.valid() {
			m.set(current, "error", "invalid_config", nil)
			return
		}
		for attempt := 0; attempt < 3 && ctx.Err() == nil; attempt++ {
			var err error
			if spec.Protocol == "hysteria" {
				err = m.serveHysteria(ctx, current, config)
			} else {
				err = m.serve(ctx, current, config)
			}
			if ctx.Err() != nil {
				return
			}
			m.set(current, "error", err.Error(), nil)
			if attempt < 2 {
				select {
				case <-ctx.Done():
					return
				case <-time.After(time.Duration(5*(attempt+1)) * time.Second):
				}
			}
		}
	}()
}

func (m *Manager) forget(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if current := m.rules[id]; current != nil && current.report.Phase == "deleted" {
		if err := os.RemoveAll(m.ruleDir(id)); err == nil {
			delete(m.rules, id)
		}
	}
}

func (m *Manager) set(rule *deployment, phase, reason string, relay *relay) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rule.report.Phase, rule.report.Error, rule.relay = phase, reason, relay
}

func (m *Manager) Snapshot() []Report {
	m.mu.Lock()
	defer m.mu.Unlock()
	reports := make([]Report, 0, len(m.rules))
	for _, rule := range m.rules {
		report := rule.report
		if rule.relay != nil && report.Phase == "running" {
			usage := rule.relay.snapshot(time.Now(), false)
			if usage.At > 0 {
				report.Usage = &usage
			}
		}
		if rule.hop != nil && report.Phase == "running" {
			for i := range rule.spec.HopPorts {
				if rule.hop.observed[i].Load() > 0 {
					report.ObservedUDPPorts = append(report.ObservedUDPPorts, rule.spec.Port+i)
				}
			}
		}
		reports = append(reports, report)
	}
	return reports
}

func (m *Manager) serve(parent context.Context, rule *deployment, config string) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	s := rule.spec
	evidence := RuntimeEvidence{Protocol: "vless-reality", Kernel: "Xray", Address: ingressIPv4(s.HostIP), Port: s.Port}
	publish := func() {
		snapshot := evidence
		m.mu.Lock()
		rule.report.Runtime = &snapshot
		m.mu.Unlock()
	}
	m.mu.Lock()
	rule.report.Runtime = nil
	m.mu.Unlock()
	m.set(rule, "installing", "", nil)
	m.assetMu.Lock()
	binary, err := installComponent(ctx, m.root, m.panel(), m.client)
	m.assetMu.Unlock()
	if err != nil {
		return err
	}
	m.set(rule, "applying", "", nil)
	cover := net.JoinHostPort(s.CoverIP, "443")
	if !verifyRealityCover(ctx, s.CoverIP, s.ServerName) {
		return errors.New("cover_tls")
	}
	listener := evidence.Address
	if listener == "" {
		return errors.New("listener_address")
	}
	port, err := net.Listen("tcp4", net.JoinHostPort(listener, strconv.Itoa(s.Port)))
	if err != nil {
		return errors.New("listener_unavailable")
	}
	_ = port.Close()
	link, err := newRelay(ctx, s, filepath.Join(filepath.Dir(config), "traffic.json"))
	if err != nil {
		return errors.New("relay_unavailable")
	}
	defer func() { cancel(); <-link.closed }()
	if err := saveJSON(config, serverProfile(s, listener, cover, link.listener.Addr().(*net.TCPAddr).Port, link.secret)); err != nil {
		return errors.New("state_storage")
	}
	checkCtx, stop := context.WithTimeout(ctx, 6*time.Second)
	err = exec.CommandContext(checkCtx, binary, "run", "-test", "-c", config).Run()
	stop()
	if err != nil {
		return errors.New("xray_config")
	}
	evidence.Version, evidence.Configured = XrayVersion, true
	publish()
	cmd := xrayCommand(ctx, binary, config)
	if err := cmd.Start(); err != nil {
		return errors.New("xray_start")
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); cancel(); close(exited) }()
	defer func() {
		cancel()
		<-exited
		evidence.Started, evidence.Listening = false, false
		publish()
	}()
	evidence.Started = true
	publish()
	m.set(rule, "checking", "", nil)
	address := listener
	if !waitTCPListener(ctx, net.JoinHostPort(address, strconv.Itoa(s.Port))) {
		return errors.New("probe_listener")
	}
	evidence.Listening = true
	publish()
	err = probe(ctx, binary, filepath.Dir(config), address, s, link)
	evidence.Handshake, evidence.TargetConnected = link.matched.Load(), err == nil
	publish()
	if err != nil {
		return err
	}
	m.set(rule, "running", "", link)
	<-exited
	return errors.New("xray_exit")
}

func waitTCPListener(parent context.Context, address string) bool {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		conn, err := (&net.Dialer{Timeout: 250 * time.Millisecond}).DialContext(ctx, "tcp4", address)
		if err == nil {
			_ = conn.Close()
			return true
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return false
		}
	}
}

func xrayCommand(ctx context.Context, binary, config string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, binary, "run", "-c", config)
	cmd.Dir = filepath.Dir(config)
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	return cmd
}

func probe(parent context.Context, binary, dir, listener string, s Spec, link *relay) error {
	ctx, cancel := context.WithTimeout(parent, 16*time.Second)
	defer cancel()
	port, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return errors.New("probe_listener")
	}
	socksPort := port.Addr().(*net.TCPAddr).Port
	_ = port.Close()
	config := filepath.Join(dir, "probe.json")
	defer os.Remove(config)
	secret := newSecret()
	if err := saveJSON(config, clientProfile(s, listener, socksPort, secret)); err != nil {
		return errors.New("state_storage")
	}
	cmd := xrayCommand(ctx, binary, config)
	if err := cmd.Start(); err != nil {
		return errors.New("probe_listener")
	}
	defer func() { cancel(); _ = cmd.Wait() }()
	dialer, err := proxy.SOCKS5("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(socksPort)),
		&proxy.Auth{User: "forwardmax", Password: secret}, &net.Dialer{})
	if err != nil {
		return errors.New("probe_listener")
	}
	for {
		conn, err := dialer.(proxy.ContextDialer).DialContext(ctx, "tcp", link.request)
		if err == nil {
			defer conn.Close()
			break
		}
		select {
		case <-ctx.Done():
			return errors.New("probe_listener")
		case <-time.After(100 * time.Millisecond):
		}
	}
	select {
	case <-link.opened:
		return nil
	case <-ctx.Done():
		return errors.New("protocol_or_target")
	}
}

func saveJSON(path string, value any) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".state-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = json.NewEncoder(file).Encode(value)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

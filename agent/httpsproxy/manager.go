package httpsproxy

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

const MaxResources = 8

type Preflight struct {
	ID        string `json:"id"`
	Port      int    `json:"port"`
	AllowHTTP bool   `json:"allowHttp"`
	AllowTLS  bool   `json:"allowTls"`
}
type PreflightResult struct {
	ID     string `json:"id"`
	Method string `json:"method,omitempty"`
	Error  string `json:"error,omitempty"`
}
type Instructions struct {
	Changes []Config   `json:"changes"`
	Check   *Preflight `json:"check,omitempty"`
}

type child struct {
	config   Config
	cmd      *exec.Cmd
	done     <-chan struct{}
	failures int
	retryAt  time.Time
}

type Manager struct {
	mu             sync.Mutex
	root           string
	executable     string
	children       map[string]*child
	reports        map[string]Report
	checkResult    *PreflightResult
	trafficDue     time.Time
	trafficReports []Traffic
	finalTraffic   map[string]Traffic
	queue          chan Instructions
}

func NewManager(root string) (*Manager, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return nil, errors.New("HTTPS proxy state directory must be private")
	}
	manager := &Manager{root: root, executable: exe, children: make(map[string]*child),
		reports: make(map[string]Report), finalTraffic: make(map[string]Traffic), queue: make(chan Instructions, 1)}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() || !validID(entry.Name()) || len(manager.children) >= MaxResources {
			continue
		}
		if cfg, err := readConfig(filepath.Join(root, entry.Name())); err == nil {
			manager.children[cfg.ID] = &child{config: cfg}
		}
	}
	return manager, nil
}

func (m *Manager) Enqueue(instructions Instructions) {
	// Every unacknowledged command is resent by the panel. No Agent presence
	// response waits for binding, disk writes or a subprocess.
	select {
	case m.queue <- instructions:
	default:
	}
}

func (m *Manager) Snapshot() ([]Report, *PreflightResult) {
	m.mu.Lock()
	defer m.mu.Unlock()
	reports := make([]Report, 0, len(m.reports))
	for _, report := range m.reports {
		reports = append(reports, report)
	}
	return reports, m.checkResult
}

// TrafficSnapshot piggybacks on the existing authenticated presence channel.
func (m *Manager) TrafficSnapshot() []Traffic {
	m.mu.Lock()
	defer m.mu.Unlock()
	reports := m.trafficReports
	m.trafficReports = nil
	return reports
}

func (m *Manager) collectTraffic(now time.Time) {
	if now.Before(m.trafficDue) {
		return
	}
	m.trafficDue = now.Add(time.Minute)
	reports := make([]Traffic, 0, len(m.children)+len(m.finalTraffic))
	for id := range m.children {
		if _, finalized := m.finalTraffic[id]; finalized {
			continue
		}
		if value, err := readTraffic(filepath.Join(m.root, id, "traffic.json")); err == nil && value.ID == id {
			reports = append(reports, value)
		}
	}
	for id, value := range m.finalTraffic {
		reports = append(reports, value)
		delete(m.finalTraffic, id)
	}
	m.mu.Lock()
	m.trafficReports = reports
	m.mu.Unlock()
}

func (m *Manager) Run(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	defer func() {
		for _, service := range m.children {
			stop(service)
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case update := <-m.queue:
			if len(update.Changes) <= MaxResources {
				for _, config := range update.Changes {
					m.apply(config)
				}
			}
			if check := update.Check; check != nil && validID(check.ID) && check.Port > 0 && check.Port <= 65535 {
				m.mu.Lock()
				alreadyChecked := m.checkResult != nil && m.checkResult.ID == check.ID
				m.mu.Unlock()
				if !alreadyChecked {
					method, problem := CheckPorts(check.Port, check.AllowHTTP, check.AllowTLS)
					m.mu.Lock()
					m.checkResult = &PreflightResult{check.ID, method, problem}
					m.mu.Unlock()
				}
			}
		case now := <-ticker.C:
			m.refresh()
			m.collectTraffic(now)
		}
	}
}

func stop(service *child) {
	if service.cmd != nil {
		_ = service.cmd.Process.Signal(syscall.SIGTERM)
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-service.done:
		case <-timer.C:
			_ = service.cmd.Process.Kill()
			<-service.done
		}
		timer.Stop()
		service.cmd = nil
	}
}

func (m *Manager) publish(report Report) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.reports) >= 2*MaxResources {
		for id, old := range m.reports {
			if old.Phase == "deleted" {
				delete(m.reports, id)
				break
			}
		}
	}
	m.reports[report.ID] = report
}

func (m *Manager) apply(config Config) {
	if !validID(config.ID) || config.Revision <= 0 {
		return
	}
	service := m.children[config.ID]
	if service != nil && config.Revision <= service.config.Revision {
		return
	}
	dir := filepath.Join(m.root, config.ID)
	report := Report{ID: config.ID, Revision: config.Revision, Phase: "config"}
	if config.State == "deleting" {
		if service != nil {
			stop(service)
		}
		if value, err := readTraffic(filepath.Join(dir, "traffic.json")); err == nil && value.ID == config.ID {
			m.finalTraffic[config.ID] = value
			m.trafficDue = time.Time{}
			m.collectTraffic(time.Now())
		}
		if err := os.RemoveAll(dir); err != nil {
			report.Phase, report.Error = "failed", "state_write_failed"
		} else {
			delete(m.children, config.ID)
			report.Phase = "deleted"
		}
		m.publish(report)
		return
	}
	if !config.Valid() || (service == nil && len(m.children) >= MaxResources) {
		report.Phase, report.Error = "failed", "invalid_config"
		m.publish(report)
		return
	}
	if err := os.MkdirAll(dir, 0700); err != nil || writeJSON(filepath.Join(dir, "config.json"), config) != nil {
		report.Phase, report.Error = "failed", "state_write_failed"
		m.publish(report)
		return
	}
	if service != nil {
		stop(service)
	}
	_ = os.Remove(filepath.Join(dir, "status.json"))
	m.children[config.ID] = &child{config: config}
	m.publish(report)
}

func (m *Manager) refresh() {
	for id, service := range m.children {
		dir := filepath.Join(m.root, id)
		report := Report{ID: id, Revision: service.config.Revision, Phase: "config"}
		if service.config.State == "stopped" {
			report.Phase = "stopped"
			m.publish(report)
			continue
		}
		if service.cmd != nil {
			select {
			case <-service.done:
				service.cmd = nil
				service.failures++
				service.retryAt = time.Now().Add(time.Duration(min(service.failures, 12)) * 10 * time.Second)
			default:
			}
		}
		if service.cmd == nil && time.Now().After(service.retryAt) {
			// Do not inherit command output. State reports contain only fixed
			// status/error values. The parent death signal prevents orphan ports.
			_ = os.Remove(filepath.Join(dir, "status.json"))
			cmd := exec.Command(m.executable, "--https-proxy-service", dir)
			cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}
			if err := cmd.Start(); err == nil {
				done := make(chan struct{})
				service.cmd, service.done = cmd, done
				go func() { _ = cmd.Wait(); close(done) }()
			} else {
				service.retryAt = time.Now().Add(time.Minute)
			}
		}
		if raw, err := os.ReadFile(filepath.Join(dir, "status.json")); err == nil {
			var reported Report
			if json.Unmarshal(raw, &reported) == nil && reported.ID == id && reported.Revision == report.Revision {
				report = reported
			}
		}
		if service.cmd == nil && report.Phase != "failed" {
			report.Phase, report.Error = "failed", "service_exited"
		}
		m.publish(report)
	}
}

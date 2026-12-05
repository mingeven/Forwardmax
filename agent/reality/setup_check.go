package reality

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"net"
	"net/netip"
	"strconv"
	"time"

	"github.com/poouo/Forwardx/agent/httpsproxy"
)

type SetupCheck struct {
	ID         string `json:"id"`
	Address    string `json:"address"`
	ServerName string `json:"serverName,omitempty"`
	Port       int    `json:"port,omitempty"`
	Count      int    `json:"count,omitempty"`
}

type SetupResult struct {
	ID string `json:"id"`
	OK bool   `json:"ok"`
}

func (m *Manager) SetupResults() []SetupResult {
	m.mu.Lock()
	defer m.mu.Unlock()
	results := make([]SetupResult, 0, len(m.setupResults))
	for id, record := range m.setupResults {
		if record.at.IsZero() {
			continue
		}
		if time.Since(record.at) > 30*time.Second {
			delete(m.setupResults, id)
		} else {
			results = append(results, SetupResult{id, record.ok})
		}
	}
	return results
}

type setupRecord struct {
	at time.Time
	ok bool
}

func (m *Manager) checkSetup(ctx context.Context, check SetupCheck) {
	if !resourceID.MatchString(check.ID) {
		return
	}
	m.mu.Lock()
	if _, exists := m.setupResults[check.ID]; exists || len(m.setupResults) >= 64 {
		m.mu.Unlock()
		return
	}
	m.setupResults[check.ID] = setupRecord{}
	m.mu.Unlock()

	go func() {
		select {
		case m.setupLimit <- struct{}{}:
		case <-ctx.Done():
			m.mu.Lock()
			delete(m.setupResults, check.ID)
			m.mu.Unlock()
			return
		}
		ok := runSetupCheck(ctx, check)
		<-m.setupLimit
		m.mu.Lock()
		m.setupResults[check.ID] = setupRecord{time.Now(), ok}
		m.mu.Unlock()
	}()
}

func runSetupCheck(ctx context.Context, check SetupCheck) bool {
	address, err := netip.ParseAddr(check.Address)
	if err != nil || !httpsproxy.IsPublicIPv4(address) {
		return false
	}
	if check.Count != 0 {
		if check.ServerName != "" || check.Port < 1 || check.Count < 1 || check.Count > MaxHysteriaHopPorts ||
			check.Port > 65536-check.Count {
			return false
		}
		ip := ingressIPv4(check.Address)
		if ip == "" {
			return false
		}
		ports, err := listenHysteriaPorts(ip, check.Port, check.Count)
		for _, socket := range ports {
			_ = socket.Close()
		}
		return err == nil
	}
	if !httpsproxy.Domain(check.ServerName) || check.Port != 0 {
		return false
	}
	// Avoid dialing a cover address assigned to the Agent itself.
	if interfaces, err := net.InterfaceAddrs(); err == nil {
		for _, local := range interfaces {
			if prefix, err := netip.ParsePrefix(local.String()); err == nil && prefix.Addr().Unmap() == address {
				return false
			}
		}
	}
	return verifyRealityCover(ctx, check.Address, check.ServerName)
}

func verifyRealityCover(ctx context.Context, address, serverName string) bool {
	return verifyIngressTLS(ctx, net.JoinHostPort(address, strconv.Itoa(443)), serverName, nil)
}

func verifyIngressTLS(ctx context.Context, address, serverName string, roots *x509.CertPool) bool {
	dialer := tls.Dialer{
		NetDialer: &net.Dialer{Timeout: 3 * time.Second},
		Config:    &tls.Config{MinVersion: tls.VersionTLS13, ServerName: serverName, RootCAs: roots, NextProtos: []string{"h2", "http/1.1"}},
	}
	timeout, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	conn, err := dialer.DialContext(timeout, "tcp4", address)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

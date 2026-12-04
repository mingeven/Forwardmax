// Package httpsproxy runs the HTTPS forward proxy independently of forwarding runtimes.
package httpsproxy

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var blockedNetworks = func() []netip.Prefix {
	ranges := []string{"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
		"172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
		"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "168.63.129.16/32"}
	out := make([]netip.Prefix, 0, len(ranges))
	for _, value := range ranges {
		out = append(out, netip.MustParsePrefix(value))
	}
	return out
}()

func publicIPv4(ip netip.Addr) bool {
	if !ip.Is4() {
		return false
	}
	for _, network := range blockedNetworks {
		if network.Contains(ip) {
			return false
		}
	}
	return true
}

func Domain(domain string) bool {
	if len(domain) > 253 || !strings.Contains(domain, ".") {
		return false
	}
	labels := strings.Split(domain, ".")
	for _, label := range labels {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, r := range label {
			if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-') {
				return false
			}
		}
	}
	last := labels[len(labels)-1]
	for _, r := range last {
		if r >= 'a' && r <= 'z' {
			return true
		}
	}
	return false
}

var ipv4Resolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
	host, _, err := net.SplitHostPort(address)
	ip, parseErr := netip.ParseAddr(host)
	if err != nil || parseErr != nil || !ip.Is4() {
		return nil, errors.New("IPv4 DNS server unavailable")
	}
	if strings.HasPrefix(network, "tcp") {
		network = "tcp4"
	} else {
		network = "udp4"
	}
	return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, network, address)
}}

func targetIPs(ctx context.Context, host string, lookup func(context.Context, string, string) ([]netip.Addr, error)) ([]netip.Addr, error) {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if ip, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{ip}, nil
	}
	if !Domain(host) || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") || strings.HasSuffix(host, ".home.arpa") {
		return nil, errors.New("restricted target")
	}
	return lookup(ctx, "ip4", host+".")
}

func targetDial(excluded netip.Addr) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, _ string, address string) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ips, err := targetIPs(ctx, host, ipv4Resolver.LookupNetIP)
		if err != nil || len(ips) == 0 {
			return nil, errors.New("target has no usable IPv4 address")
		}
		local, err := net.InterfaceAddrs()
		if err != nil {
			return nil, errors.New("failed to identify local IPv4 addresses")
		}
		for _, ip := range ips {
			if !publicIPv4(ip) || ip == excluded {
				return nil, errors.New("restricted IPv4 target")
			}
			for _, iface := range local {
				prefix, err := netip.ParsePrefix(iface.String())
				if err == nil && prefix.Addr() == ip {
					return nil, errors.New("restricted local target")
				}
			}
		}
		for _, ip := range ips {
			// Pass only the checked numeric address to the socket.
			conn, err := (&net.Dialer{Timeout: 4 * time.Second}).DialContext(ctx, "tcp4", net.JoinHostPort(ip.String(), port))
			if err == nil {
				return conn, nil
			}
		}
		return nil, errors.New("IPv4 target connection failed")
	}
}

func removeHopHeaders(headers http.Header) {
	for _, line := range headers.Values("Connection") {
		for _, name := range strings.Split(line, ",") {
			headers.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range []string{"Connection", "Proxy-Connection", "Proxy-Authenticate", "Proxy-Authorization", "Keep-Alive", "TE", "Trailer", "Transfer-Encoding", "Upgrade"} {
		headers.Del(name)
	}
}

func proxyHandler(digest [32]byte, dial func(context.Context, string, string) (net.Conn, error)) (http.Handler, func()) {
	return meteredProxyHandler(digest, dial, nil)
}

func meteredProxyHandler(digest [32]byte, dial func(context.Context, string, string) (net.Conn, error), meter *trafficMeter) (http.Handler, func()) {
	transport := &http.Transport{
		DialContext: dial, MaxIdleConns: 16, MaxIdleConnsPerHost: 2,
		IdleConnTimeout: 20 * time.Second, ResponseHeaderTimeout: 10 * time.Second,
		DisableCompression: true,
	}
	active := make(chan struct{}, 96)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scheme, value, _ := strings.Cut(r.Header.Get("Proxy-Authorization"), " ")
		auth, err := base64.StdEncoding.DecodeString(value)
		provided := sha256.Sum256(auth)
		if !strings.EqualFold(scheme, "Basic") || err != nil || subtle.ConstantTimeCompare(provided[:], digest[:]) != 1 {
			w.Header().Set("Proxy-Authenticate", `Basic realm="Forwardmax", charset="UTF-8"`)
			http.Error(w, "Proxy authentication required", http.StatusProxyAuthRequired)
			return
		}
		select {
		case active <- struct{}{}:
			defer func() { <-active }()
		default:
			http.Error(w, "Proxy busy", http.StatusServiceUnavailable)
			return
		}
		if r.Method == http.MethodConnect {
			connect(w, r, dial, meter)
			return
		}
		if !r.URL.IsAbs() || r.URL.Scheme != "http" || r.URL.User != nil || r.URL.Hostname() == "" || r.URL.Opaque != "" {
			http.Error(w, "Absolute HTTP proxy request required", http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
		defer cancel()
		out := r.Clone(ctx)
		if out.Body != nil && out.Body != http.NoBody && meter != nil {
			out.Body = meteredBody{out.Body, meter}
		}
		out.RequestURI = ""
		out.Host = r.URL.Host
		out.Header = r.Header.Clone()
		removeHopHeaders(out.Header)
		for _, name := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
			out.Header.Del(name)
		}
		res, err := transport.RoundTrip(out)
		if err != nil {
			http.Error(w, "Target unavailable or restricted", http.StatusBadGateway)
			return
		}
		defer res.Body.Close()
		removeHopHeaders(res.Header)
		for name, values := range res.Header {
			w.Header()[name] = values
		}
		w.WriteHeader(res.StatusCode)
		if _, err := io.Copy(meteredWriter{Writer: w, meter: meter}, res.Body); err != nil {
			panic(http.ErrAbortHandler)
		}
	})
	return handler, transport.CloseIdleConnections
}

func connect(w http.ResponseWriter, r *http.Request, dial func(context.Context, string, string) (net.Conn, error), meter *trafficMeter) {
	host, port, err := net.SplitHostPort(r.RequestURI)
	n, portErr := strconv.Atoi(port)
	if err != nil || portErr != nil || n < 1 || n > 65535 || host == "" || r.URL.User != nil ||
		strings.ContainsAny(host, "@/\\%") || r.ContentLength != 0 {
		http.Error(w, "CONNECT requires host:port", http.StatusBadRequest)
		return
	}
	if _, err := url.Parse("https://" + r.RequestURI); err != nil {
		http.Error(w, "Invalid CONNECT authority", http.StatusBadRequest)
		return
	}
	upstream, err := dial(r.Context(), "tcp4", net.JoinHostPort(host, port))
	if err != nil {
		http.Error(w, "Target unavailable or restricted", http.StatusBadGateway)
		return
	}
	defer upstream.Close()
	client, buffer, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return
	}
	defer client.Close()
	deadline := time.Now().Add(2 * time.Hour)
	_ = client.SetDeadline(deadline)
	_ = upstream.SetDeadline(deadline)
	if _, err = buffer.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil || buffer.Flush() != nil {
		return
	}
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(meteredWriter{Writer: upstream, meter: meter, in: true}, buffer)
		if conn, ok := upstream.(*net.TCPConn); ok {
			_ = conn.CloseWrite()
		}
		close(done)
	}()
	_, _ = io.Copy(meteredWriter{Writer: client, meter: meter}, upstream)
	_ = client.SetReadDeadline(time.Now())
	_ = upstream.SetWriteDeadline(time.Now())
	<-done
}

// IsPublicIPv4 applies the Forwardmax outbound address policy to a numeric IPv4 address.
func IsPublicIPv4(ip netip.Addr) bool { return publicIPv4(ip) }

package main

import (
	"context"
	"golang.org/x/net/dns/dnsmessage"
	"net"
	"testing"
	"time"
)

// Use a private resolver and IPv4 loopback listener. No public DNS or IPv6 traffic.
func TestQualityIPv4DNS(t *testing.T) {
	dns, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer dns.Close()
	go func() {
		buf := make([]byte, 1500)
		for {
			n, peer, e := dns.ReadFrom(buf)
			if e != nil {
				return
			}
			var msg dnsmessage.Message
			if msg.Unpack(buf[:n]) != nil || len(msg.Questions) != 1 {
				continue
			}
			q := msg.Questions[0]
			msg.Response = true
			msg.RecursionAvailable = true
			msg.Additionals = nil
			h := dnsmessage.ResourceHeader{Name: q.Name, Class: q.Class, Type: q.Type}
			name := q.Name.String()
			if q.Type == dnsmessage.TypeA && name != "v6.invalid." {
				msg.Answers = []dnsmessage.Resource{{Header: h, Body: &dnsmessage.AResource{A: [4]byte{127, 0, 0, 1}}}}
			}
			if q.Type == dnsmessage.TypeAAAA && name != "v4.invalid." {
				msg.Answers = []dnsmessage.Resource{{Header: h, Body: &dnsmessage.AAAAResource{AAAA: [16]byte{15: 1}}}}
			}
			if b, e := msg.Pack(); e == nil {
				_, _ = dns.WriteTo(b, peer)
			}
		}
	}()
	resolver := &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "udp4", dns.LocalAddr().String())
	}}
	orig, dial := lookupNetworkTargetIPs, dialNetworkTimeout
	defer func() { lookupNetworkTargetIPs = orig; dialNetworkTimeout = dial }()
	lookupNetworkTargetIPs = resolver.LookupIPAddr
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	for _, name := range []string{"v4.invalid", "both.invalid", "v6.invalid", "::1"} {
		want := name == "v4.invalid" || name == "both.invalid"
		calls := 0
		dialNetworkTimeout = func(network, addr string, d time.Duration) (net.Conn, error) {
			calls++
			if addr != l.Addr().String() || network != "tcp4" {
				t.Errorf("unsafe dial %s %s", network, addr)
				return nil, net.ErrClosed
			}
			return dial(network, addr, d)
		}
		if name != "::1" {
			answers, e := resolver.LookupIPAddr(context.Background(), name)
			if e != nil || len(answers) == 0 {
				t.Fatalf("DNS %v", e)
			}
			t.Log(name, answers)
		}
		_, ok, ip := tcpLatencyResolved(name, l.Addr().(*net.TCPAddr).Port, time.Second)
		t.Logf("host=%s ok=%t selected=%s calls=%d", name, ok, ip, calls)
		if ok != want || (want && (ip != "127.0.0.1" || calls != 1)) || (!want && calls != 0) {
			t.Error("wrong family or result")
		}
	}
}
func TestSpeedIPv4Only(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	s := &linkSpeedSession{ctx: ctx, cancel: cancel}
	defer s.close()
	if err := startSpeedUDPProxy(s, "127.0.0.1:0", "[::1]:9"); err == nil {
		t.Error("IPv6 speed target accepted")
	}
}

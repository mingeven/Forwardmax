package main

import (
	"net"
	"testing"
)

var benchmarkSessionKey string

func BenchmarkUDPHotKey(b *testing.B) {
	addr := &net.UDPAddr{IP: net.IP{10, 74, 1, 2}, Port: 24000}
	b.Run("client", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			benchmarkSessionKey = clientSessionKey(addr, [4]byte{10, 74, 1, 11})
		}
	})
	b.Run("exit", func(b *testing.B) {
		for i := 0; i < b.N; i++ {
			benchmarkSessionKey = udpRuleSessionKey(addr, 123, 12345678901234567890)
		}
	})
}
func TestUDPHotKeyIsolation(t *testing.T) {
	a := &net.UDPAddr{IP: net.IP{10, 74, 1, 2}, Port: 24000}
	local := [4]byte{10, 74, 1, 11}
	same := &net.UDPAddr{IP: net.ParseIP("10.74.1.2"), Port: a.Port}
	if clientSessionKey(a, local) != clientSessionKey(same, local) || udpRuleSessionKey(a, 17, 42) != udpRuleSessionKey(same, 17, 42) {
		t.Fatal("noncanonical IPv4")
	}
	for _, p := range []*net.UDPAddr{{IP: a.IP, Port: 24001}, {IP: net.IP{10, 74, 1, 3}, Port: a.Port}} {
		if clientSessionKey(a, local) == clientSessionKey(p, local) || udpRuleSessionKey(a, 17, 42) == udpRuleSessionKey(p, 17, 42) {
			t.Fatal("peer collision")
		}
	}
	if udpRuleSessionKey(a, 17, 42) == udpRuleSessionKey(a, 18, 42) || udpRuleSessionKey(a, 17, 42) == udpRuleSessionKey(a, 17, 43) {
		t.Fatal("tunnel session collision")
	}
}

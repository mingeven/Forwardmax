package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestNativeGOSTMultiIngressIPv4(t *testing.T) {
	binary := os.Getenv("FORWARDMAX_TEST_GOST")
	if binary == "" {
		t.Skip("set FORWARDMAX_TEST_GOST")
	}
	target, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer target.Close()
	go func() {
		for {
			conn, err := target.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}()
		}
	}()

	reservation, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	listenPort := reservation.Addr().(*net.TCPAddr).Port
	_ = reservation.Close()
	port := strconv.Itoa(listenPort)
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "-L", "tcp://0.0.0.0:"+port+"/"+target.Addr().String())
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { cancel(); _ = cmd.Wait() }()
	for {
		conn, err := net.DialTimeout("tcp4", "127.0.0.1:"+port, 100*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			break
		}
		if ctx.Err() != nil {
			t.Fatal("GOST IPv4 listener did not start")
		}
		time.Sleep(25 * time.Millisecond)
	}
	for _, ip := range []string{"127.0.0.1", "127.0.0.2", "127.0.0.3"} {
		addr := net.JoinHostPort(ip, port)
		conn, err := net.DialTimeout("tcp4", addr, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetDeadline(time.Now().Add(time.Second))
		if _, err = io.WriteString(conn, addr); err == nil {
			data := make([]byte, len(addr))
			_, err = io.ReadFull(conn, data)
			if err == nil && string(data) != addr {
				err = fmt.Errorf("echo mismatch: %q", data)
			}
		}
		_ = conn.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	// Check the actual kernel tables even on runners without an IPv6 route.
	endpoint := fmt.Sprintf("00000000:%04X", listenPort)
	sockets, err := os.ReadFile("/proc/net/tcp")
	if err != nil || strings.Count(string(sockets), " "+endpoint+" ") != 1 {
		t.Fatalf("expected one IPv4 wildcard listener at %s: %v", endpoint, err)
	}
	sockets6, err := os.ReadFile("/proc/net/tcp6")
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if strings.Contains(string(sockets6), endpoint[strings.IndexByte(endpoint, ':'):]+" ") {
		t.Fatal("unexpected IPv6 listener")
	}
	t.Log("three IPv4 aliases used one native listener and forwarded to the same echo target")
}

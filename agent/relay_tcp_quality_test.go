package main

import (
	"fmt"
	"io"
	"net"
	"testing"
	"time"
)

func TestRelayTCPHalfClose(t *testing.T) {
	for _, kind := range []string{"direct", "guard", "failover"} {
		t.Run(kind, func(t *testing.T) {
			sink, e := net.Listen("tcp4", "127.0.0.1:0")
			if e != nil {
				t.Fatal(e)
			}
			defer sink.Close()
			endpoint := sink.Addr().String()
			port := sink.Addr().(*net.TCPAddr).Port
			if kind != "direct" {
				inlet, e := net.Listen("tcp4", "127.0.0.1:0")
				if e != nil {
					t.Fatal(e)
				}
				defer inlet.Close()
				endpoint = inlet.Addr().String()
				s := newProtocolGuardServer(guardRule{RuleID: 1, TargetIP: "127.0.0.1", TargetPort: port})
				defer s.close()
				p := &failoverProxy{spec: failoverSpec{Targets: []failoverTarget{{TargetIP: "127.0.0.1", TargetPort: port}, {TargetIP: "127.0.0.1", TargetPort: port}}}}
				go func() {
					c, e := inlet.Accept()
					if e != nil {
						return
					}
					if kind == "guard" {
						s.handleConn(Config{}, c)
					} else {
						p.handleConn(c)
					}
				}()
			}
			received := make(chan string, 1)
			go func() {
				c, e := sink.Accept()
				if e != nil {
					return
				}
				defer c.Close()
				c.SetDeadline(time.Now().Add(2 * time.Second))
				b, err := io.ReadAll(c)
				received <- fmt.Sprintf("%s/%v", b, err)
				time.Sleep(30 * time.Millisecond)
				c.Write([]byte("response"))
			}()
			c, e := net.DialTimeout("tcp4", endpoint, time.Second)
			if e != nil {
				t.Fatal(e)
			}
			defer c.Close()
			c.SetDeadline(time.Now().Add(3 * time.Second))
			if _, e = c.Write([]byte("request")); e != nil {
				t.Fatal(e)
			}
			if e = c.(*net.TCPConn).CloseWrite(); e != nil {
				t.Fatal(e)
			}
			response, err := io.ReadAll(c)
			select {
			case r := <-received:
				t.Logf("server read=%s client read=%q err=%v", r, response, err)
			case <-time.After(3 * time.Second):
				t.Fatal("server timeout")
			}
			if string(response) != "response" {
				t.Error("missing response after CloseWrite")
			}
		})
	}
}

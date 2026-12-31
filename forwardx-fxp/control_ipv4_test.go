package main

import (
	"context"
	"net/http"
	"testing"
)

func TestControlIPv4Transport(t *testing.T) {
	tr, ok := trafficHTTPClient.Transport.(*http.Transport)
	if !ok || tr.DialContext == nil {
		t.Fatal("default transport may dial IPv6")
	}
	c, e := tr.DialContext(context.Background(), "tcp", "[::1]:443")
	if e == nil {
		c.Close()
		t.Fatal("accepted IPv6")
	}
	t.Log(e)
}

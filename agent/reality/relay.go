package reality

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/netip"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/time/rate"
)

type Usage struct {
	Epoch      int64   `json:"epoch"`
	At         int64   `json:"at"`
	Day        string  `json:"day"`
	Month      string  `json:"month"`
	In         uint64  `json:"in"`
	Out        uint64  `json:"out"`
	Today      uint64  `json:"today"`
	ThisMonth  uint64  `json:"thisMonth"`
	Peak       float64 `json:"peak"`
	Rx         float64 `json:"rx"`
	Tx         float64 `json:"tx"`
	Connection int64   `json:"connections"`
}

type relay struct {
	ctx      context.Context
	listener *net.TCPListener
	target   string
	request  string
	secret   string
	path     string
	inLimit  *rate.Limiter
	outLimit *rate.Limiter
	mu       sync.Mutex
	usage    Usage
	last     Usage
	count    atomic.Int64
	active   atomic.Int64
	matched  atomic.Bool
	opened   chan struct{}
	workers  sync.WaitGroup
	closed   chan struct{}
}

var billingZone = time.FixedZone("Asia/Shanghai", 8*3600)

func newRelay(ctx context.Context, s Spec, path string) (*relay, error) {
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		return nil, err
	}
	r := &relay{ctx: ctx, listener: ln, target: net.JoinHostPort(s.TargetIP, strconv.Itoa(s.TargetPort)), path: path,
		request: net.JoinHostPort(s.TargetIP, strconv.Itoa(s.TargetPort)), secret: newSecret(), opened: make(chan struct{}, 1), closed: make(chan struct{})}
	if data, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(data, &r.usage)
	}
	if r.usage.Epoch == 0 {
		r.usage.Epoch = time.Now().UnixMilli()
	}
	now := time.Now()
	r.cycle(now)
	r.usage.At = 0
	r.last = r.usage
	r.last.At = now.UnixMilli()
	if s.RateMbps > 0 {
		bytes := rate.Limit(s.RateMbps * 125000)
		burst := min(32768, max(1, int(bytes/10)))
		r.inLimit, r.outLimit = rate.NewLimiter(bytes, burst), rate.NewLimiter(bytes, burst)
	}
	go r.run()
	return r, nil
}

func (r *relay) cycle(now time.Time) {
	date := now.In(billingZone).Format("2006-01-02")
	if r.usage.Day != date {
		r.usage.Day, r.usage.Today = date, 0
	}
	if month := date[:7]; r.usage.Month != month {
		r.usage.Month, r.usage.ThisMonth = month, 0
	}
}

func (r *relay) record(inbound bool, n int) {
	if n == 0 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.cycle(time.Now())
	if inbound {
		r.usage.In += uint64(n)
	} else {
		r.usage.Out += uint64(n)
	}
	r.usage.Today += uint64(n)
	r.usage.ThisMonth += uint64(n)
}

func (r *relay) snapshot(now time.Time, persist bool) Usage {
	r.mu.Lock()
	r.cycle(now)
	interval := now.UnixMilli() - r.last.At
	if interval >= 1000 {
		r.usage.Rx = float64(r.usage.In-r.last.In) * 0.008 / float64(interval)
		r.usage.Tx = float64(r.usage.Out-r.last.Out) * 0.008 / float64(interval)
		r.usage.Peak = max(r.usage.Peak, r.usage.Rx, r.usage.Tx)
		r.usage.At = now.UnixMilli()
		r.last = r.usage
	}
	r.usage.Connection = r.active.Load()
	copy := r.usage
	r.mu.Unlock()
	if persist {
		_ = saveJSON(r.path, copy)
	}
	return copy
}

func (r *relay) run() {
	defer close(r.closed)
	finish := make(chan struct{})
	go func() {
		defer close(finish)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-r.ctx.Done():
				_ = r.listener.Close()
				return
			case now := <-ticker.C:
				r.snapshot(now, true)
			}
		}
	}()
	for {
		client, err := r.listener.AcceptTCP()
		if err != nil {
			break
		}
		if r.count.Add(1) > 256 {
			r.count.Add(-1)
			_ = client.Close()
			continue
		}
		r.workers.Add(1)
		go r.forward(client)
	}
	<-finish
	r.workers.Wait()
	r.snapshot(time.Now(), true)
}

func (r *relay) forward(client *net.TCPConn) {
	defer r.workers.Done()
	defer r.count.Add(-1)
	defer client.Close()
	if !r.authorize(client) {
		return
	}
	r.matched.Store(true)
	target, err := (&net.Dialer{Timeout: 8 * time.Second}).DialContext(r.ctx, "tcp4", r.target)
	if err != nil {
		_, _ = client.Write([]byte{5, 5, 0, 1, 0, 0, 0, 0, 0, 0})
		return
	}
	remote := target.(*net.TCPConn)
	r.active.Add(1)
	defer r.active.Add(-1)
	defer remote.Close()
	if _, err := client.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0}); err != nil {
		return
	}
	_ = client.SetDeadline(time.Time{})
	stop := context.AfterFunc(r.ctx, func() { client.Close(); remote.Close() })
	defer stop()
	select {
	case r.opened <- struct{}{}:
	default:
	}
	out := make(chan struct{})
	go func() {
		defer close(out)
		err := r.copy(remote, client, r.inLimit, true)
		if err != nil {
			_ = remote.SetDeadline(time.Now())
		}
		_ = remote.CloseWrite()
	}()
	if err := r.copy(client, remote, r.outLimit, false); err != nil {
		_ = client.SetDeadline(time.Now())
	}
	_ = client.CloseWrite()
	<-out
}

func (r *relay) copy(dst net.Conn, src net.Conn, limiter *rate.Limiter, inbound bool) error {
	size := 32768
	if limiter != nil {
		size = limiter.Burst()
	}
	buf := make([]byte, size)
	for {
		n, readErr := src.Read(buf)
		if n > 0 {
			if limiter != nil {
				if err := limiter.WaitN(r.ctx, n); err != nil {
					return err
				}
			}
			written, err := dst.Write(buf[:n])
			r.record(inbound, written)
			if err != nil {
				return err
			}
			if written != n {
				return io.ErrShortWrite
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				return nil
			}
			return readErr
		}
	}
}

func newSecret() string {
	var data [32]byte
	if _, err := rand.Read(data[:]); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(data[:])
}

func (r *relay) authorize(client net.Conn) bool {
	_ = client.SetDeadline(time.Now().Add(5 * time.Second))
	var packet [256]byte
	read := func(n int) bool {
		_, err := io.ReadFull(client, packet[:n])
		return err == nil
	}
	if !read(2) || packet[0] != 5 || packet[1] == 0 || !read(int(packet[1])) {
		return false
	}
	if _, err := client.Write([]byte{5, 2}); err != nil {
		return false
	}
	if !read(2) || packet[0] != 1 || packet[1] != 10 || !read(10) || string(packet[:10]) != "forwardmax" ||
		!read(1) || int(packet[0]) != len(r.secret) || !read(len(r.secret)) ||
		subtle.ConstantTimeCompare(packet[:len(r.secret)], []byte(r.secret)) != 1 {
		return false
	}
	if _, err := client.Write([]byte{1, 0}); err != nil {
		return false
	}
	if !read(10) || packet[0] != 5 || packet[1] != 1 || packet[2] != 0 || packet[3] != 1 {
		return false
	}
	address := netip.AddrFrom4([4]byte(packet[4:8]))
	port := binary.BigEndian.Uint16(packet[8:10])
	return netip.AddrPortFrom(address, port).String() == r.request
}

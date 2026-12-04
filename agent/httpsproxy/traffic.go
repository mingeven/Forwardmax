package httpsproxy

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type TrafficCount struct {
	In  uint64 `json:"in"`
	Out uint64 `json:"out"`
}

type Traffic struct {
	ID    string                  `json:"id"`
	Epoch string                  `json:"epoch"`
	Total TrafficCount            `json:"total"`
	Days  map[string]TrafficCount `json:"days"`
}

type trafficMeter struct {
	mu      sync.Mutex
	path    string
	value   Traffic
	dirty   bool
	closing bool
}

var billingZone = time.FixedZone("UTC+08", 8*60*60)

func readTraffic(path string) (Traffic, error) {
	var value Traffic
	raw, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(raw, &value)
	}
	return value, err
}

func initTraffic(dir, id string) (*trafficMeter, error) {
	path := filepath.Join(dir, "traffic.json")
	value, err := readTraffic(path)
	if err == nil && (value.ID != id || !validID(value.Epoch) || value.Days == nil) {
		return nil, os.ErrInvalid
	}
	if os.IsNotExist(err) {
		epoch := make([]byte, 16)
		if _, err = rand.Read(epoch); err != nil {
			return nil, err
		}
		value = Traffic{ID: id, Epoch: hex.EncodeToString(epoch), Days: map[string]TrafficCount{}}
		if err = writeJSON(path, value); err != nil {
			return nil, err
		}
	}
	if err != nil {
		return nil, err
	}
	return &trafficMeter{path: path, value: value}, nil
}

func (m *trafficMeter) add(now time.Time, incoming bool, n int) {
	if m == nil || n <= 0 {
		return
	}
	day := now.In(billingZone).Format("2006-01-02")
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closing {
		return
	}
	count := m.value.Days[day]
	if incoming {
		count.In += uint64(n)
		m.value.Total.In += uint64(n)
	} else {
		count.Out += uint64(n)
		m.value.Total.Out += uint64(n)
	}
	m.value.Days[day] = count
	m.dirty = true
}

func (m *trafficMeter) flush(now time.Time, closing bool) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closing = closing
	if !m.dirty {
		return
	}
	// Lifetime totals remain intact when days that cannot be in the current
	// billing month are removed from the node's bounded replay window.
	cutoff := now.In(billingZone).AddDate(0, 0, -61).Format("2006-01-02")
	for day := range m.value.Days {
		if day < cutoff {
			delete(m.value.Days, day)
		}
	}
	if writeJSON(m.path, m.value) == nil {
		m.dirty = false
	}
}

type meteredWriter struct {
	io.Writer
	meter *trafficMeter
	in    bool
}

func (w meteredWriter) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	w.meter.add(time.Now(), w.in, n)
	return n, err
}

type meteredBody struct {
	io.ReadCloser
	meter *trafficMeter
}

func (b meteredBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.meter.add(time.Now(), true, n)
	return n, err
}

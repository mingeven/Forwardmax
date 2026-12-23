package main

import (
	"sync/atomic"
)

type trafficCounter struct {
	in          atomic.Uint64
	out         atomic.Uint64
	connections atomic.Uint64
	monitor     *fxpEntryMonitor
	datagram    bool
}

type byteAccumulator interface{ Add(uint64) uint64 }
type byteAccumulatorFunc func(uint64) uint64

func (add byteAccumulatorFunc) Add(value uint64) uint64 { return add(value) }

func (counter *trafficCounter) addIn(value uint64) uint64 {
	if counter.monitor != nil {
		if counter.datagram {
			counter.monitor.udpIn.Add(value)
			counter.monitor.packetsIn.Add(1)
		} else {
			counter.monitor.in.Add(value)
		}
	}
	return counter.in.Add(value)
}

func (counter *trafficCounter) addOut(value uint64) uint64 {
	if counter.monitor != nil {
		if counter.datagram {
			counter.monitor.udpOut.Add(value)
			counter.monitor.packetsOut.Add(1)
		} else {
			counter.monitor.out.Add(value)
		}
	}
	return counter.out.Add(value)
}

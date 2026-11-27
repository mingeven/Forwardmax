package main

import (
	"sync/atomic"
)

type trafficCounter struct {
	in          atomic.Uint64
	out         atomic.Uint64
	connections atomic.Uint64
	monitor     *fxpEntryMonitor
}

type byteAccumulator interface{ Add(uint64) uint64 }
type byteAccumulatorFunc func(uint64) uint64

func (add byteAccumulatorFunc) Add(value uint64) uint64 { return add(value) }

func (counter *trafficCounter) addIn(value uint64) uint64 {
	if counter.monitor != nil {
		counter.monitor.in.Add(value)
	}
	return counter.in.Add(value)
}

func (counter *trafficCounter) addOut(value uint64) uint64 {
	if counter.monitor != nil {
		counter.monitor.out.Add(value)
	}
	return counter.out.Add(value)
}

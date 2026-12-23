package main

// A read-only sidecar to the existing batch. Preserve the billing collector's
// selected totals and reject a breakdown if chains or protocol markers overlap.
type kernelSplit map[string]map[string]*protocolCounter

func (split kernelSplit) add(id, protocol, direction string, bytes, packets uint64) {
	if split == nil || protocol == "" || (direction != "in" && direction != "out") {
		return
	}
	if split[id] == nil {
		split[id] = map[string]*protocolCounter{}
	}
	row := split[id][protocol]
	if row == nil {
		row = &protocolCounter{}
		split[id][protocol] = row
	}
	if direction == "in" {
		row.RX += bytes
		if row.PacketsIn == nil {
			row.PacketsIn = new(uint64)
		}
		*row.PacketsIn += packets
	} else {
		row.TX += bytes
		if row.PacketsOut == nil {
			row.PacketsOut = new(uint64)
		}
		*row.PacketsOut += packets
	}
}

func (split kernelSplit) attach(row *monitoringRule, id, protocol string) {
	var rx, tx uint64
	for _, name := range runtimeProtocols(protocol) {
		value := split[id][name]
		if value == nil || value.PacketsIn == nil || value.PacketsOut == nil {
			return
		}
		rx += value.RX
		tx += value.TX
	}
	if rx != row.RX || tx != row.TX || len(split[id]) != len(runtimeProtocols(protocol)) {
		return
	}
	row.TCP = split[id]["tcp"]
	row.UDP = split[id]["udp"]
}

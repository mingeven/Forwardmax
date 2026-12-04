package httpsproxy

import (
	"testing"
	"time"
)

func TestTrafficResumesWithoutResetAndUsesPanelDay(t *testing.T) {
	dir := t.TempDir()
	const id = "11111111111111111111111111111111"
	meter, err := initTraffic(dir, id)
	if err != nil {
		t.Fatal(err)
	}
	midnight := time.Date(2026, 12, 1, 0, 0, 0, 0, billingZone)
	meter.add(midnight.Add(-time.Second), true, 1024)
	meter.add(midnight, false, 256)
	meter.flush(midnight, true)

	resumed, err := initTraffic(dir, id)
	if err != nil {
		t.Fatal(err)
	}
	resumed.add(midnight, true, 128)
	resumed.flush(midnight, false)
	got, err := readTraffic(resumed.path)
	if err != nil || got.Total != (TrafficCount{In: 1152, Out: 256}) || got.Epoch != meter.value.Epoch {
		t.Fatalf("unexpected restored ledger: %+v %v", got, err)
	}
	if got.Days["2026-11-30"].In != 1024 || got.Days["2026-12-01"] != (TrafficCount{In: 128, Out: 256}) {
		t.Fatalf("incorrect billing day: %+v", got.Days)
	}
}

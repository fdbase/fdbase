package meetings

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestEnv32V1_GoldenVectorsAndEdgeCases(t *testing.T) {
	const zeroFP = "env32:v1:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"
	const fullFP = "env32:v1:255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255"

	if got := ComputeEnv32V1(nil); got != zeroFP {
		t.Fatalf("empty samples: got %q, want %q", got, zeroFP)
	}
	if got := ComputeEnv32V1(make([]float32, 32)); got != zeroFP {
		t.Fatalf("all zeros: got %q, want %q", got, zeroFP)
	}

	half := make([]float32, 32)
	for i := range half {
		half[i] = 0.5
	}
	if got := ComputeEnv32V1(half); got != fullFP {
		t.Fatalf("32x0.5: got %q, want %q", got, fullFP)
	}

	// 64 samples: first 32 = 0.5, last 32 = 0.25 -> first 16 bins = 255, last 16 bins = 128
	step64 := make([]float32, 64)
	for i := 0; i < 32; i++ {
		step64[i] = 0.5
	}
	for i := 32; i < 64; i++ {
		step64[i] = 0.25
	}
	wantStep := "env32:v1:255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,128,128,128,128,128,128,128,128,128,128,128,128,128,128,128,128"
	if got := ComputeEnv32V1(step64); got != wantStep {
		t.Fatalf("step64: got %q, want %q", got, wantStep)
	}

	// Cross-repo canonical ramp golden vector (#39/#40/#41/#42):
	// n=64 where each bin i (0..31) has 2 samples = float32(i)/31.0.
	ramp64 := make([]float32, 64)
	for i := 0; i < 32; i++ {
		v := float32(i) / 31.0
		ramp64[2*i] = v
		ramp64[2*i+1] = v
	}
	wantRamp := "env32:v1:0,8,16,25,33,41,49,58,66,74,82,90,99,107,115,123,132,140,148,156,165,173,181,189,197,206,214,222,230,239,247,255"
	if got := ComputeEnv32V1(ramp64); got != wantRamp {
		t.Fatalf("ramp64: got %q, want %q", got, wantRamp)
	}

	// Short input (0 < n < 32): 4 samples
	short := []float32{0.0, 0.5, 1.0, 0.5}
	gotShort := ComputeEnv32V1(short)
	if err := ValidateEnv32V1(gotShort); err != nil {
		t.Fatalf("short input invalid fingerprint %q: %v", gotShort, err)
	}
	bins, err := ParseEnv32V1(gotShort)
	if err != nil {
		t.Fatalf("ParseEnv32V1(short): %v", err)
	}
	if bins[0] != 0 || bins[16] != 255 {
		t.Fatalf("unexpected short bins: %v", bins)
	}

	// Non-finite samples treated as 0.0
	nonFinite := []float32{float32(math.NaN()), float32(math.Inf(1)), float32(math.Inf(-1))}
	if got := ComputeEnv32V1(nonFinite); got != zeroFP {
		t.Fatalf("non-finite samples: got %q, want %q", got, zeroFP)
	}

	// PCM16 LE mono + stereo downmix
	pcm := make([]byte, 64*2)
	for i := 0; i < 32; i++ {
		binary.LittleEndian.PutUint16(pcm[2*i:2*i+2], uint16(int16(16384))) // 0.5
	}
	for i := 32; i < 64; i++ {
		binary.LittleEndian.PutUint16(pcm[2*i:2*i+2], uint16(int16(8192))) // 0.25
	}
	if got := ComputeEnv32V1FromPCM16LE(pcm, 1); got != wantStep {
		t.Fatalf("PCM16 mono step64: got %q, want %q", got, wantStep)
	}
}

func TestEnv32V1_ParseValidateAndCosineSimilarity(t *testing.T) {
	validA := "env32:v1:255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"
	validB := "env32:v1:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255"
	zeroFP := "env32:v1:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"

	simSame, err := Env32V1CosineSimilarity(validA, validA)
	if err != nil || math.Abs(simSame-1.0) > 1e-9 {
		t.Fatalf("same similarity: got (%v, %v), want (1.0, nil)", simSame, err)
	}
	simOrth, err := Env32V1CosineSimilarity(validA, validB)
	if err != nil || math.Abs(simOrth) > 1e-9 {
		t.Fatalf("orthogonal similarity: got (%v, %v), want (0.0, nil)", simOrth, err)
	}
	simZero, err := Env32V1CosineSimilarity(validA, zeroFP)
	if err != nil || simZero != 0 {
		t.Fatalf("zero similarity: got (%v, %v), want (0.0, nil)", simZero, err)
	}

	badCases := []string{
		"",
		"env32:v2:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0",
		"env32:v1:0,1,2",
		"env32:v1:256,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0",
		"env32:v1:-1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0",
		"env32:v1:0, 1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0",
		"env32:v1:abc,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0",
	}
	for _, bad := range badCases {
		if err := ValidateEnv32V1(bad); err == nil {
			t.Errorf("expected ValidateEnv32V1(%q) to fail", bad)
		}
	}
}

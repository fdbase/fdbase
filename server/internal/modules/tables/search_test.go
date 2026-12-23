package tables

import "testing"

func TestBuildTableRecordFTSPrefixQuery(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"SKU-001", "sku:* & 001:*"},
		{"  invoice   2026  ", "invoice:* & 2026:*"},
		{"!!!---", ""},
		{"出口报价单 2026", "出口报价单:* & 2026:*"},
	}
	for _, tc := range cases {
		if got := BuildTableRecordFTSPrefixQuery(tc.in); got != tc.want {
			t.Errorf("BuildTableRecordFTSPrefixQuery(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

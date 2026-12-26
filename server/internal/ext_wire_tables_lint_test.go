package internal_test

func init() {
	// Register Layer 2 ext/wire HA cluster mesh & persistent approval ownership tables
	// introduced in 0017_ext_wire_cluster_leases.sql without colliding with sibling Wave 0 edits.
	knownDomainTables["ext_wire_leases"] = "internal/ext/wire"
	knownDomainTables["ext_wire_approval_owners"] = "internal/ext/wire"
}

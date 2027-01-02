use super::*;

#[test]
fn egress_domain_rejects_raw_octal_hex_and_shorthand_ip_literals() {
    for bad in [
        "1.1.1.1",
        "8.8.8.8",
        "127.0.0.1",
        "169.254.169.254",
        "::1",
        "0177.0.0.1",
        "0x7f.0.0.1",
        "127.1",
        "127.0.1",
        "169.254.43518",
        "127.0.0.0x1",
        "0x7f.0x0.0x0.0x1",
        "*.127.1",
        "*.0x7f.0.0.1",
    ] {
        assert!(
            validate_egress_domain(bad).is_err(),
            "expected raw or non-standard IP literal '{bad}' to be rejected"
        );
    }
    for ok in ["open.feishu.cn", "*.github.com", "example.xn--fiqs8s"] {
        assert!(
            validate_egress_domain(ok).is_ok(),
            "expected valid egress domain '{ok}' to pass"
        );
    }
}

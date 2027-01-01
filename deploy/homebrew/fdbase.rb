# Homebrew formula template for the fdbase/homebrew-fdbase tap.
# Release automation fills in the version and the four SHA-256 digests
# (darwin-arm64, darwin-amd64, linux-arm64, linux-amd64) on publish.
class Fdbase < Formula
  desc "Self-hosted Rust AI workspace microkernel backed by PostgreSQL 17"
  homepage "https://fdbase.com"
  version "1.0.0"
  # FDBase Open Source License (Apache-2.0 with Additional Conditions; see LICENSE)
  license :cannot_represent

  base = "https://fdbase.com/releases/v#{version}/fdbase-v#{version}"

  on_macos do
    on_arm do
      url "#{base}-darwin-arm64.tar.gz"
      sha256 "REPLACE_WITH_DARWIN_ARM64_SHA256"
    end
    on_intel do
      url "#{base}-darwin-amd64.tar.gz"
      sha256 "REPLACE_WITH_DARWIN_AMD64_SHA256"
    end
  end

  on_linux do
    on_arm do
      url "#{base}-linux-arm64.tar.gz"
      sha256 "REPLACE_WITH_LINUX_ARM64_SHA256"
    end
    on_intel do
      url "#{base}-linux-amd64.tar.gz"
      sha256 "REPLACE_WITH_LINUX_AMD64_SHA256"
    end
  end

  def install
    bin.install "fdbased"
    bin.install "fdbase-cli" if File.exist?("fdbase-cli")
    bin.install "fdbase-updater-bin" if File.exist?("fdbase-updater-bin")
  end

  service do
    run [opt_bin/"fdbased", "serve"]
    keep_alive true
    working_dir var/"fdbase"
    log_path var/"log/fdbased.log"
    error_log_path var/"log/fdbased.log"
  end

  def caveats
    <<~EOS
      Configure DATABASE_URL and FDBASE_PUBLIC_URL before starting fdbased:
        export DATABASE_URL="postgres://fdbase:<strong-password>@127.0.0.1:5432/fdbase"
        export FDBASE_PUBLIC_URL="http://127.0.0.1:8080"
        fdbased serve
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/fdbased --version")
  end
end

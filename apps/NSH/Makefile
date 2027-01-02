SHELL := /usr/bin/env bash

.PHONY: fast check-nsh test-nsh test-rust wire-parity dev build package bundle-macos install install-ui dmg sign-macos release-dmg

fast: check-nsh test-nsh test-rust wire-parity

check-nsh:
	nsh check

test-nsh:
	nsh test

test-rust:
	cargo fmt --all -- --check
	cargo clippy --workspace --all-targets -- -D warnings
	cargo test --workspace

wire-parity:
	bash scripts/check-wire-parity.sh --run-test

dev:
	nsh dev

build:
	nsh build --release

package:
	CARGO_PROFILE_RUNNER_OPT_LEVEL=s nsh package --target macos --arch arm64 --sign -

bundle-macos:
	@if [ ! -x build/pg17/bin/postgres ] || [ "$${FORCE_REBUILD:-0}" = "1" ]; then \
		node scripts/prepare-portable-pg.mjs --platform darwin --arch arm64; \
	fi
	@if [ ! -x ../../server/target/release/fdbase ] || [ "$${FORCE_REBUILD:-0}" = "1" ]; then \
		(cd ../../server && cargo build --release -p fdbased --bin fdbase --features embed-web); \
	fi
	CARGO_PROFILE_RUNNER_OPT_LEVEL=s nsh package --target macos --arch arm64 -o build/release
	@APP_BUNDLE="build/release/FDBase.app"; \
	if [ ! -d "$$APP_BUNDLE" ]; then echo "error: FDBase.app not found at $$APP_BUNDLE" >&2; exit 1; fi; \
	mkdir -p "$$APP_BUNDLE/Contents/Helpers" "$$APP_BUNDLE/Contents/Resources"; \
	cp ../../server/target/release/fdbase "$$APP_BUNDLE/Contents/Helpers/fdbase"; \
	chmod 0755 "$$APP_BUNDLE/Contents/Helpers/fdbase"; \
	rm -rf "$$APP_BUNDLE/Contents/Resources/pg17" && ditto build/pg17 "$$APP_BUNDLE/Contents/Resources/pg17"; \
	if [ -d "$(CURDIR)/assets/AppIcon.icon" ] && command -v xcrun >/dev/null 2>&1; then \
		xcrun actool "$(CURDIR)/assets/AppIcon.icon" --compile "$(CURDIR)/$$APP_BUNDLE/Contents/Resources" --output-format human-readable-text --notices --warnings --errors --output-partial-info-plist /tmp/fdbase-icon-info.plist --app-icon AppIcon --include-all-app-icons --enable-on-demand-resources NO --development-region en --target-device mac --minimum-deployment-target 14.0 --platform macosx >/dev/null; \
		/usr/libexec/PlistBuddy -c "Delete :CFBundleIconName" "$$APP_BUNDLE/Contents/Info.plist" 2>/dev/null || true; \
		/usr/libexec/PlistBuddy -c "Add :CFBundleIconName string AppIcon" "$$APP_BUNDLE/Contents/Info.plist"; \
		/usr/libexec/PlistBuddy -c "Set :CFBundleIconFile AppIcon" "$$APP_BUNDLE/Contents/Info.plist" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string AppIcon" "$$APP_BUNDLE/Contents/Info.plist"; \
		rm -f /tmp/fdbase-icon-info.plist; \
	fi; \
	if [ -d "$(CURDIR)/assets/fonts" ]; then \
		rm -rf "$$APP_BUNDLE/Contents/Resources/Fonts" && mkdir -p "$$APP_BUNDLE/Contents/Resources/Fonts"; \
		cp "$(CURDIR)/assets/fonts/"*.ttf "$$APP_BUNDLE/Contents/Resources/Fonts/"; \
		/usr/libexec/PlistBuddy -c "Set :ATSApplicationFontsPath Fonts" "$$APP_BUNDLE/Contents/Info.plist" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :ATSApplicationFontsPath string Fonts" "$$APP_BUNDLE/Contents/Info.plist"; \
	fi; \
	codesign --force --deep --entitlements entitlements/macos-hardened.entitlements --sign - "$$APP_BUNDLE"; \
	codesign --verify --deep --strict "$$APP_BUNDLE"

install: bundle-macos
	@APP_BUNDLE="build/release/FDBase.app"; \
	if pgrep -x FDBase >/dev/null 2>&1; then \
		osascript -e 'tell application "FDBase" to quit' 2>/dev/null || pkill -TERM -x FDBase 2>/dev/null || true; \
		for _ in 1 2 3 4 5 6; do pgrep -x FDBase >/dev/null 2>&1 || break; sleep 0.5; done; \
		pkill -KILL -x FDBase 2>/dev/null || true; \
	fi; \
	rm -rf /Applications/FDBase.app && ditto "$$APP_BUNDLE" /Applications/FDBase.app; \
	xattr -dr com.apple.quarantine /Applications/FDBase.app 2>/dev/null || true; \
	touch /Applications/FDBase.app; \
	/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/FDBase.app 2>/dev/null || true; \
	codesign --verify --deep --strict /Applications/FDBase.app; \
	echo "Installed /Applications/FDBase.app"

# Ultra-fast UI-only hot update (~1-3s): recompiles TS/assets bytecode via `nsh build --release`,
# updates `/Applications/FDBase.app/Contents/Resources/nsh/{bundle.nshc,assets}` (and Liquid Glass AppIcon if updated),
# re-signs, refreshes LaunchServices, and relaunches.
# Use `make install` whenever Rust crates (`fdbase-nshm` / `edge-core` / `server`) change.
install-ui:
	@if [ ! -x /Applications/FDBase.app/Contents/MacOS/FDBase ]; then \
		echo "error: /Applications/FDBase.app not installed yet; run 'make install' first" >&2; exit 1; \
	fi
	@rm -rf build/ui-hot
	nsh build --release -o build/ui-hot
	@if pgrep -x FDBase >/dev/null 2>&1; then \
		pkill -TERM -x FDBase 2>/dev/null || true; \
		for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -f '/Applications/FDBase\.app' >/dev/null 2>&1 || break; sleep 0.2; done; \
		pkill -KILL -x FDBase 2>/dev/null || true; \
	fi
	@cp build/ui-hot/bundle.nshc /Applications/FDBase.app/Contents/Resources/nsh/bundle.nshc; \
	rm -rf /Applications/FDBase.app/Contents/Resources/nsh/assets; \
	ditto build/ui-hot/assets /Applications/FDBase.app/Contents/Resources/nsh/assets; \
	rm -rf build/ui-hot; \
	if [ -d "$(CURDIR)/assets/AppIcon.icon" ] && command -v xcrun >/dev/null 2>&1; then \
		if [ ! -f /Applications/FDBase.app/Contents/Resources/Assets.car ] || [ "$(CURDIR)/assets/AppIcon.icon/icon.json" -nt /Applications/FDBase.app/Contents/Resources/Assets.car ]; then \
			xcrun actool "$(CURDIR)/assets/AppIcon.icon" --compile /Applications/FDBase.app/Contents/Resources --output-format human-readable-text --notices --warnings --errors --output-partial-info-plist /tmp/fdbase-icon-info.plist --app-icon AppIcon --include-all-app-icons --enable-on-demand-resources NO --development-region en --target-device mac --minimum-deployment-target 14.0 --platform macosx >/dev/null; \
			/usr/libexec/PlistBuddy -c "Delete :CFBundleIconName" /Applications/FDBase.app/Contents/Info.plist 2>/dev/null || true; \
			/usr/libexec/PlistBuddy -c "Add :CFBundleIconName string AppIcon" /Applications/FDBase.app/Contents/Info.plist; \
			/usr/libexec/PlistBuddy -c "Set :CFBundleIconFile AppIcon" /Applications/FDBase.app/Contents/Info.plist 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string AppIcon" /Applications/FDBase.app/Contents/Info.plist; \
			rm -f /tmp/fdbase-icon-info.plist; \
		fi; \
	fi; \
	if [ -d "$(CURDIR)/assets/fonts" ]; then \
		rm -rf /Applications/FDBase.app/Contents/Resources/Fonts && mkdir -p /Applications/FDBase.app/Contents/Resources/Fonts; \
		cp "$(CURDIR)/assets/fonts/"*.ttf /Applications/FDBase.app/Contents/Resources/Fonts/; \
		/usr/libexec/PlistBuddy -c "Set :ATSApplicationFontsPath Fonts" /Applications/FDBase.app/Contents/Info.plist 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :ATSApplicationFontsPath string Fonts" /Applications/FDBase.app/Contents/Info.plist; \
	fi; \
	codesign --force --entitlements entitlements/macos-hardened.entitlements --sign - /Applications/FDBase.app; \
	codesign --verify --deep --strict /Applications/FDBase.app; \
	touch /Applications/FDBase.app; \
	/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/FDBase.app 2>/dev/null || true; \
	if [ "$${LAUNCH:-1}" = "1" ]; then open /Applications/FDBase.app; fi; \
	echo "Hot-updated UI into /Applications/FDBase.app"

dmg: bundle-macos
	@rm -rf build/release/dmg-staging build/release/FDBase-arm64.dmg; \
	mkdir -p build/release/dmg-staging; \
	ditto build/release/FDBase.app build/release/dmg-staging/FDBase.app; \
	ln -s /Applications build/release/dmg-staging/Applications; \
	hdiutil create -volname "FDBase" -srcfolder build/release/dmg-staging -ov -format ULMO build/release/FDBase-arm64.dmg; \
	rm -rf build/release/dmg-staging; \
	ls -lh build/release/FDBase-arm64.dmg; \
	shasum -a 256 build/release/FDBase-arm64.dmg

sign-macos: bundle-macos
	bash scripts/sign-and-notarize-macos.sh --app build/release/FDBase.app $(if $(filter 1,$(DRY_RUN)),--dry-run,) $(if $(filter 1,$(SKIP_NOTARIZE)),--skip-notarize,)

release-dmg: bundle-macos
	bash scripts/sign-and-notarize-macos.sh --app build/release/FDBase.app --dmg build/release/FDBase-arm64.dmg --pack-dmg $(if $(filter 1,$(DRY_RUN)),--dry-run,) $(if $(filter 1,$(SKIP_NOTARIZE)),--skip-notarize,)
	@if [ "$${DRY_RUN:-0}" != "1" ]; then \
		ls -lh build/release/FDBase-arm64.dmg; \
		shasum -a 256 build/release/FDBase-arm64.dmg; \
	fi

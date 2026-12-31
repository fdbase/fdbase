import FDBCore
import SwiftUI
import ToneIR
import ToneUI

#if os(iOS)
import AVFoundation
import UIKit
import VisionKit
#endif

/// Camera permission and hardware availability state for the native in-app QR scanner.
public enum QRScannerCameraStatus: Sendable, Equatable, Hashable {
    case checking
    case authorized
    case denied
    case restricted
    case unavailable
}

/// Native in-app QR code scanner sheet for `fdb://pair` pairing URIs.
/// Uses `VisionKit.DataScannerViewController` when supported on iOS 18+, automatically
/// falls back to `AVFoundation` (`AVCaptureSession` + `AVCaptureMetadataOutput`) on
/// cameras without DataScanner support, and provides a calm Tone UI manual URI fallback
/// on Simulators or restricted devices.
public struct PairQRScannerSheet: View {
    @Environment(\.toneTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL

    let error: HumanError?
    let isProcessing: Bool
    let onClearError: () -> Void
    let onScannedPayload: (String) -> Void
    let onClose: () -> Void

    @State private var cameraStatus: QRScannerCameraStatus = .checking
    @State private var manualURIInput: String = ""
    @State private var showManualFallback: Bool = false
    @State private var scannerSessionNonce: Int = 0

    public init(
        error: HumanError?,
        isProcessing: Bool,
        onClearError: @escaping () -> Void,
        onScannedPayload: @escaping (String) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.error = error
        self.isProcessing = isProcessing
        self.onClearError = onClearError
        self.onScannedPayload = onScannedPayload
        self.onClose = onClose
    }

    public var body: some View {
        ToneSheet(title: "扫描配对二维码", onClose: onClose) {
            ScrollView {
                VStack(alignment: .leading, spacing: ToneTokens.Spacing.space4) {
                    if let error {
                        ToneHumanErrorView(error: error) {
                            onClearError()
                            scannerSessionNonce += 1
                        }
                    }

                    scannerStage

                    if showManualFallback || cameraStatus != .authorized {
                        manualFallbackSection
                    } else {
                        ToneButton(
                            "改为粘贴配对链接",
                            systemImage: "link",
                            variant: .ghost,
                            fullWidth: true,
                            accessibilityIdentifier: "qr_scanner_toggle_manual_btn"
                        ) {
                            showManualFallback = true
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .accessibilityIdentifier("qr_scanner_sheet")
        .task {
            await resolveCameraStatus()
        }
    }

    @ViewBuilder
    private var scannerStage: some View {
        switch cameraStatus {
        case .checking:
            VStack(spacing: ToneTokens.Spacing.space3) {
                ProgressView()
                    .tint(theme.colors.primary.color(for: colorScheme))
                Text("正在准备相机取景器…")
                    .toneFont(.sm, weight: .medium)
                    .foregroundStyle(theme.colors.inkSecondary.color(for: colorScheme))
            }
            .frame(maxWidth: .infinity)
            .frame(minHeight: 220)
            .background(theme.colors.bgSubtle.color(for: colorScheme))
            .toneClipped(.lg)
            .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.lg, lineWidth: 1.0)

        case .authorized:
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                ZStack {
                    #if os(iOS)
                    LiveQRScannerCameraView(
                        isPaused: isProcessing || error != nil,
                        sessionNonce: scannerSessionNonce,
                        onCodeDetected: { payload in
                            onScannedPayload(payload)
                        },
                        onUnavailable: {
                            cameraStatus = .unavailable
                        }
                    )
                    #endif

                    // Tone UI continuous-corner viewfinder reticle (solid hairline, zero glass/blur)
                    RoundedRectangle(cornerRadius: ToneTokens.Radii.md, style: .continuous)
                        .strokeBorder(
                            theme.colors.inkOnPrimary.color(for: colorScheme),
                            lineWidth: 2
                        )
                        .frame(width: 210, height: 210)
                        .accessibilityHidden(true)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 280)
                .background(theme.colors.bgRecessed.color(for: colorScheme))
                .toneClipped(.lg)
                .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.lg, lineWidth: 1.0)

                Text("将电脑端显示的配对二维码置于取景框内。扫码后系统会先展示工作区信息供您确认，不会自动登录。")
                    .toneFont(.caption, weight: .regular)
                    .foregroundStyle(theme.colors.inkMuted.color(for: colorScheme))
            }

        case .denied, .restricted:
            VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
                ToneEmptyState(
                    systemImage: "camera.fill",
                    title: cameraStatus == .denied ? "未开启相机权限" : "相机访问受限",
                    message: cameraStatus == .denied
                        ? "请在系统设置中允许 FDBase 使用相机，或直接粘贴电脑端提供的配对链接。"
                        : "当前设备限制了相机使用，可直接粘贴电脑端提供的配对链接。"
                )

                #if os(iOS)
                if cameraStatus == .denied, let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                    ToneButton(
                        "前往系统设置开启相机",
                        systemImage: "gearshape",
                        variant: .secondary,
                        fullWidth: true,
                        accessibilityIdentifier: "qr_scanner_open_settings_btn"
                    ) {
                        openURL(settingsURL)
                    }
                }
                #endif
            }
            .padding(ToneTokens.Spacing.space4)
            .background(theme.colors.bgSubtle.color(for: colorScheme))
            .toneClipped(.lg)
            .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.lg, lineWidth: 1.0)

        case .unavailable:
            ToneEmptyState(
                systemImage: "qrcode.viewfinder",
                title: "当前设备暂不支持相机扫码",
                message: "您可以直接粘贴电脑端生成的配对链接，同样会先核对工作区信息后再安全连接。"
            )
            .padding(ToneTokens.Spacing.space4)
            .background(theme.colors.bgSubtle.color(for: colorScheme))
            .toneClipped(.lg)
            .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.lg, lineWidth: 1.0)
        }
    }

    private var manualFallbackSection: some View {
        VStack(alignment: .leading, spacing: ToneTokens.Spacing.space3) {
            Text("粘贴配对链接")
                .toneFont(.sm, weight: .semibold)
                .foregroundStyle(theme.colors.ink.color(for: colorScheme))

            ToneTextField(
                label: "配对链接",
                placeholder: "粘贴完整的配对链接",
                text: $manualURIInput,
                accessibilityIdentifier: "qr_scanner_manual_uri_input"
            )
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .keyboardType(.URL)
            #endif

            ToneButton(
                "核对配对链接",
                variant: .primary,
                isLoading: isProcessing,
                isDisabled: manualURIInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                fullWidth: true,
                accessibilityIdentifier: "qr_scanner_manual_submit_btn"
            ) {
                onScannedPayload(manualURIInput)
            }
        }
        .padding(ToneTokens.Spacing.space4)
        .background(theme.colors.bgCard.color(for: colorScheme))
        .toneClipped(.md)
        .toneBorder(theme.colors.border.color(for: colorScheme), radius: ToneTokens.Radii.md, lineWidth: 1.0)
    }

    private func resolveCameraStatus() async {
        #if os(iOS)
        #if targetEnvironment(simulator)
        cameraStatus = .unavailable
        return
        #else
        guard AVCaptureDevice.default(for: .video) != nil else {
            cameraStatus = .unavailable
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            cameraStatus = .authorized
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            cameraStatus = granted ? .authorized : .denied
        case .denied:
            cameraStatus = .denied
        case .restricted:
            cameraStatus = .restricted
        @unknown default:
            cameraStatus = .unavailable
        }
        #endif
        #else
        cameraStatus = .unavailable
        #endif
    }
}

#if os(iOS)
/// Automatically selects Apple's `VisionKit.DataScannerViewController` when supported by
/// hardware and falls back cleanly to `AVFoundation` QR metadata capture otherwise.
private struct LiveQRScannerCameraView: View {
    let isPaused: Bool
    let sessionNonce: Int
    let onCodeDetected: (String) -> Void
    let onUnavailable: () -> Void

    var body: some View {
        if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
            DataScannerRepresentable(
                isPaused: isPaused,
                sessionNonce: sessionNonce,
                onCodeDetected: onCodeDetected,
                onUnavailable: onUnavailable
            )
        } else {
            AVFoundationQRScannerRepresentable(
                isPaused: isPaused,
                sessionNonce: sessionNonce,
                onCodeDetected: onCodeDetected,
                onUnavailable: onUnavailable
            )
        }
    }
}

private struct DataScannerRepresentable: UIViewControllerRepresentable {
    let isPaused: Bool
    let sessionNonce: Int
    let onCodeDetected: (String) -> Void
    let onUnavailable: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onCodeDetected: onCodeDetected)
    }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let controller = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .accurate,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isPinchToZoomEnabled: true,
            isGuidanceEnabled: false,
            isHighlightingEnabled: true
        )
        controller.delegate = context.coordinator
        context.coordinator.lastSessionNonce = sessionNonce
        if !isPaused {
            do {
                try controller.startScanning()
            } catch {
                Task { @MainActor in
                    onUnavailable()
                }
            }
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: DataScannerViewController, context: Context) {
        context.coordinator.onCodeDetected = onCodeDetected
        if context.coordinator.lastSessionNonce != sessionNonce {
            context.coordinator.lastSessionNonce = sessionNonce
            context.coordinator.resetCapture()
        }
        if isPaused {
            if uiViewController.isScanning {
                uiViewController.stopScanning()
            }
        } else if !uiViewController.isScanning {
            context.coordinator.resetCapture()
            do {
                try uiViewController.startScanning()
            } catch {
                Task { @MainActor in
                    onUnavailable()
                }
            }
        }
    }

    static func dismantleUIViewController(_ uiViewController: DataScannerViewController, coordinator: Coordinator) {
        if uiViewController.isScanning {
            uiViewController.stopScanning()
        }
        uiViewController.delegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var onCodeDetected: (String) -> Void
        var lastSessionNonce: Int = 0
        private var hasCaptured: Bool = false

        init(onCodeDetected: @escaping (String) -> Void) {
            self.onCodeDetected = onCodeDetected
        }

        func resetCapture() {
            hasCaptured = false
        }

        func dataScanner(
            _ dataScanner: DataScannerViewController,
            didAdd addedItems: [RecognizedItem],
            allItems: [RecognizedItem]
        ) {
            handleItems(addedItems, scanner: dataScanner)
        }

        func dataScanner(
            _ dataScanner: DataScannerViewController,
            didTapOn item: RecognizedItem
        ) {
            handleItems([item], scanner: dataScanner)
        }

        private func handleItems(_ items: [RecognizedItem], scanner: DataScannerViewController) {
            guard !hasCaptured else { return }
            for item in items {
                if case let .barcode(barcode) = item,
                   let payload = barcode.payloadStringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !payload.isEmpty {
                    hasCaptured = true
                    scanner.stopScanning()
                    onCodeDetected(payload)
                    return
                }
            }
        }
    }
}

private struct AVFoundationQRScannerRepresentable: UIViewControllerRepresentable {
    let isPaused: Bool
    let sessionNonce: Int
    let onCodeDetected: (String) -> Void
    let onUnavailable: () -> Void

    func makeUIViewController(context: Context) -> AVFoundationQRScannerController {
        let controller = AVFoundationQRScannerController(
            onCodeDetected: onCodeDetected,
            onUnavailable: onUnavailable
        )
        controller.configureCaptureIfNeeded()
        controller.setScanningPaused(isPaused, sessionNonce: sessionNonce)
        return controller
    }

    func updateUIViewController(_ uiViewController: AVFoundationQRScannerController, context: Context) {
        uiViewController.onCodeDetected = onCodeDetected
        uiViewController.setScanningPaused(isPaused, sessionNonce: sessionNonce)
    }

    static func dismantleUIViewController(_ uiViewController: AVFoundationQRScannerController, coordinator: ()) {
        uiViewController.stopSession()
    }
}

/// Dedicated serial runner encapsulating `AVCaptureSession` start/stop off the main thread
/// under Swift 6 strict concurrency.
// safety-audit: AVCaptureSession is started/stopped exclusively on `queue`; immutable reference.
private final class AVCaptureSessionRunner: @unchecked Sendable {
    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "com.fdbase.mobile.qr.capture", qos: .userInitiated)

    func start() {
        queue.async { [self] in
            if !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    func stop() {
        queue.async { [self] in
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }
}

@MainActor
private final class AVFoundationQRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCodeDetected: (String) -> Void
    private let onUnavailable: () -> Void

    private let runner = AVCaptureSessionRunner()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var isConfigured: Bool = false
    private var hasCaptured: Bool = false
    private var lastSessionNonce: Int = 0

    init(
        onCodeDetected: @escaping (String) -> Void,
        onUnavailable: @escaping () -> Void
    ) {
        self.onCodeDetected = onCodeDetected
        self.onUnavailable = onUnavailable
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        nil
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        runner.stop()
    }

    func configureCaptureIfNeeded() {
        guard !isConfigured else { return }
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              runner.session.canAddInput(input) else {
            onUnavailable()
            return
        }

        let output = AVCaptureMetadataOutput()
        guard runner.session.canAddOutput(output) else {
            onUnavailable()
            return
        }

        runner.session.beginConfiguration()
        runner.session.addInput(input)
        runner.session.addOutput(output)
        if output.availableMetadataObjectTypes.contains(.qr) {
            output.metadataObjectTypes = [.qr]
        } else {
            runner.session.commitConfiguration()
            onUnavailable()
            return
        }
        runner.session.commitConfiguration()

        output.setMetadataObjectsDelegate(self, queue: .main)

        let preview = AVCaptureVideoPreviewLayer(session: runner.session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        previewLayer = preview
        isConfigured = true
    }

    func setScanningPaused(_ paused: Bool, sessionNonce: Int) {
        if lastSessionNonce != sessionNonce {
            lastSessionNonce = sessionNonce
            hasCaptured = false
        }
        guard isConfigured else { return }
        if paused {
            runner.stop()
        } else {
            hasCaptured = false
            runner.start()
        }
    }

    func stopSession() {
        runner.stop()
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        let payload = metadataObjects
            .compactMap { $0 as? AVMetadataMachineReadableCodeObject }
            .first(where: { $0.type == .qr })?
            .stringValue?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard let payload, !payload.isEmpty else { return }

        Task { @MainActor [weak self] in
            guard let self, !self.hasCaptured else { return }
            self.hasCaptured = true
            self.runner.stop()
            self.onCodeDetected(payload)
        }
    }
}
#endif

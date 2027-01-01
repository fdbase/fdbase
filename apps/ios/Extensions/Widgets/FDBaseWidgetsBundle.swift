import SwiftUI
import WidgetKit

/// Entry point for the FDBase WidgetKit & Live Activity extension (`FDBaseWidgets.appex`).
/// Hosts zero-leak Voice Capture and HITL Approval Countdown Dynamic Island & Lock Screen views.
@main
struct FDBaseWidgetsBundle: WidgetBundle {
    var body: some Widget {
        FDBVoiceCaptureLiveActivityWidget()
        FDBApprovalCountdownLiveActivityWidget()
    }
}

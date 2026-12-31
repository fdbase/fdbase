import FDBCore
import SwiftUI
import ToneUI

/// Entry point placeholder for the L1 Tone IR native renderer (14 blocks + 9 charts).
/// Full validator, block renderers, chart renderers, and manifest slot degrader land in M1 (`ios-tone`).
public enum ToneIRModule: Sendable {
    public static let schemaVersion: String = ToneIRDocument.currentSchemaVersion
    public static let supportedBlockCount: Int = ToneIRBlockType.allCases.count
    public static let supportedChartCount: Int = ToneIRChartType.allCases.count
}

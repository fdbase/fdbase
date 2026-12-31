import FDBCore
import Testing
import ToneIR

@Suite("ToneIR Scaffold")
struct ToneIRModuleTests {
    @Test("Exposes canonical 14 blocks and 9 charts baseline")
    func exposesCanonicalCounts() {
        #expect(ToneIRModule.schemaVersion == "tone.blocks/v1")
        #expect(ToneIRModule.supportedBlockCount == 14)
        #expect(ToneIRModule.supportedChartCount == 9)
    }
}

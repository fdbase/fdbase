import FDBCore
import Testing
import ToneIR

@Suite("ToneIR Scaffold")
struct ToneIRModuleTests {
    @Test("Exposes canonical 18 blocks (14 v1 + 4 InquiryBlocks) and 9 charts baseline")
    func exposesCanonicalCounts() {
        #expect(ToneIRModule.schemaVersion == "tone.blocks/v1")
        #expect(ToneIRBlockType.v1CoreCases.count == 14)
        #expect(ToneIRBlockType.inquiryCases.count == 4)
        #expect(ToneIRModule.supportedBlockCount == 18)
        #expect(ToneIRModule.supportedChartCount == 9)
    }
}

import FDBCore
import FDBSecurity
import Testing

@Suite("FDBSecurity Scaffold")
struct FDBSecurityModuleTests {
    @Test("Module compiles with Swift 6 strict concurrency")
    func moduleCompiles() {
        #expect(FDBSecurityModule.moduleName == "FDBSecurity")
    }
}

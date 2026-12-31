import FDBCore
import FDBNetworking
import FDBSecurity
import Testing

@Suite("FDBNetworking Scaffold")
struct FDBNetworkingModuleTests {
    @Test("Module compiles with Swift 6 strict concurrency")
    func moduleCompiles() {
        #expect(FDBNetworkingModule.moduleName == "FDBNetworking")
    }
}

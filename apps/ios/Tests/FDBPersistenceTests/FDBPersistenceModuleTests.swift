import FDBCore
import FDBPersistence
import Testing

@Suite("FDBPersistence Scaffold")
struct FDBPersistenceModuleTests {
    @Test("Module compiles with Swift 6 strict concurrency")
    func moduleCompiles() {
        #expect(FDBPersistenceModule.moduleName == "FDBPersistence")
    }
}

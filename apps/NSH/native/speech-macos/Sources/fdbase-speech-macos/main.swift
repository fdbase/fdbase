import Foundation
import SpeechMacOSCore

@main
struct FDBaseSpeechMacOSMain {
    static func main() async {
        let emit: @Sendable (SpeechHelperEvent) -> Void = { event in
            if let line = event.encodeJSONLine() {
                FileHandle.standardOutput.write(Data((line + "\n").utf8))
            }
        }

        let engine = MacOSSpeechSessionEngine(emit: emit)
        emit(SpeechHelperEvent(type: "ready", backend: "macos_native", available: true))

        let decoder = JSONDecoder()
        while let line = readLine(strippingNewline: true) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty,
                  let data = trimmed.data(using: .utf8),
                  let command = try? decoder.decode(SpeechHelperCommand.self, from: data) else {
                continue
            }

            switch command.cmd {
            case "status":
                await engine.emitStatus()
            case "start":
                await engine.start(generation: command.generation ?? 1, requestedLocale: command.locale)
            case "stop":
                await engine.stop(generation: command.generation)
            case "cancel":
                await engine.cancel(generation: command.generation)
            case "quit":
                await engine.cancel(generation: command.generation)
                return
            default:
                emit(SpeechHelperEvent(
                    type: "error",
                    generation: command.generation,
                    code: "UNKNOWN_COMMAND",
                    message: "Unsupported speech helper command: \(command.cmd)"
                ))
            }
        }
        await engine.cancel(generation: nil)
    }
}

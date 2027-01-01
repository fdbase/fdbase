// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "fdbase-speech-macos",
    platforms: [
        .macOS(.v15),
    ],
    products: [
        .executable(name: "fdbase-speech-macos", targets: ["fdbase-speech-macos"]),
        .library(name: "SpeechMacOSCore", targets: ["SpeechMacOSCore"]),
    ],
    targets: [
        .target(
            name: "SpeechMacOSCore",
            dependencies: [],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .executableTarget(
            name: "fdbase-speech-macos",
            dependencies: ["SpeechMacOSCore"],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "SpeechMacOSCoreTests",
            dependencies: ["SpeechMacOSCore"],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)

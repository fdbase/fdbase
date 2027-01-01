// swift-tools-version: 6.0

import PackageDescription

let swift6Settings: [SwiftSetting] = [
    .swiftLanguageMode(.v6),
]

let package = Package(
    name: "FDBase",
    defaultLocalization: "zh-Hans",
    platforms: [
        .iOS(.v18),
        .macOS(.v15),
    ],
    products: [
        .library(name: "FDBCore", targets: ["FDBCore"]),
        .library(name: "ToneUI", targets: ["ToneUI"]),
        .library(name: "ToneIR", targets: ["ToneIR"]),
        .library(name: "FDBSecurity", targets: ["FDBSecurity"]),
        .library(name: "FDBNetworking", targets: ["FDBNetworking"]),
        .library(name: "FDBPersistence", targets: ["FDBPersistence"]),
        .library(name: "FDBDiagnostics", targets: ["FDBDiagnostics"]),
        .library(name: "FDBVoiceCapture", targets: ["FDBVoiceCapture"]),
        .library(name: "FDBSystemIntegrations", targets: ["FDBSystemIntegrations"]),
        .library(name: "FeatureOnboarding", targets: ["FeatureOnboarding"]),
        .library(name: "FeatureHub", targets: ["FeatureHub"]),
        .library(name: "FeatureChat", targets: ["FeatureChat"]),
        .library(name: "FeatureApprovals", targets: ["FeatureApprovals"]),
        .library(name: "FeatureSpaces", targets: ["FeatureSpaces"]),
        .library(name: "FeatureKB", targets: ["FeatureKB"]),
        .library(name: "FeatureTables", targets: ["FeatureTables"]),
        .library(name: "FeatureCalendar", targets: ["FeatureCalendar"]),
        .library(name: "FeatureOntology", targets: ["FeatureOntology"]),
        .library(name: "FeatureBots", targets: ["FeatureBots"]),
        .library(name: "FeatureMemory", targets: ["FeatureMemory"]),
        .library(name: "FeatureSettings", targets: ["FeatureSettings"]),
        .library(name: "FDBAppShell", targets: ["FDBAppShell"]),
    ],
    targets: [
        // Layer 0: Pure domain core (Foundation only; zero SwiftUI/UIKit imports)
        .target(
            name: "FDBCore",
            dependencies: [],
            swiftSettings: swift6Settings
        ),
        // Layer 0: Pure Tone UI v1.3 native design system (zero FDBCore/Networking/Persistence imports)
        .target(
            name: "ToneUI",
            dependencies: [],
            swiftSettings: swift6Settings
        ),

        // Layer 1: Security, Networking & Offline Persistence
        .target(
            name: "FDBSecurity",
            dependencies: ["FDBCore"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FDBNetworking",
            dependencies: ["FDBCore", "FDBSecurity"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FDBPersistence",
            dependencies: ["FDBCore"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FDBDiagnostics",
            dependencies: ["FDBCore"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FDBVoiceCapture",
            dependencies: ["FDBCore"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FDBSystemIntegrations",
            dependencies: ["FDBCore"],
            swiftSettings: swift6Settings
        ),

        // Layer 2: L1 Tone IR Native Renderer (14 blocks + 9 charts)
        .target(
            name: "ToneIR",
            dependencies: ["ToneUI", "FDBCore"],
            swiftSettings: swift6Settings
        ),

        // Layer 3: M1 Vertical Features (strictly isolated; zero cross-feature or infra imports)
        .target(
            name: "FeatureOnboarding",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureHub",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureChat",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureApprovals",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureSpaces",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        // Layer 3: M2 Expanded Workspace Features (strictly isolated; zero cross-feature or infra imports)
        .target(
            name: "FeatureKB",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureTables",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureCalendar",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureOntology",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureBots",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureMemory",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .target(
            name: "FeatureSettings",
            dependencies: ["FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),

        // Layer 4: Thin Composition Root hosting all features & infrastructure
        .target(
            name: "FDBAppShell",
            dependencies: [
                "FDBCore",
                "ToneUI",
                "ToneIR",
                "FDBSecurity",
                "FDBNetworking",
                "FDBPersistence",
                "FDBDiagnostics",
                "FDBVoiceCapture",
                "FDBSystemIntegrations",
                "FeatureOnboarding",
                "FeatureHub",
                "FeatureChat",
                "FeatureApprovals",
                "FeatureSpaces",
                "FeatureKB",
                "FeatureTables",
                "FeatureCalendar",
                "FeatureOntology",
                "FeatureBots",
                "FeatureMemory",
                "FeatureSettings",
            ],
            swiftSettings: swift6Settings
        ),

        // Test Targets (Swift Testing)
        .testTarget(
            name: "FDBCoreTests",
            dependencies: ["FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "ToneUITests",
            dependencies: ["ToneUI"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "ToneIRTests",
            dependencies: ["ToneIR", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FDBSecurityTests",
            dependencies: ["FDBSecurity", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FDBNetworkingTests",
            dependencies: ["FDBNetworking", "FDBCore", "FDBSecurity", "FDBPersistence"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FDBPersistenceTests",
            dependencies: ["FDBPersistence", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FDBDiagnosticsTests",
            dependencies: ["FDBDiagnostics", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FDBVoiceCaptureTests",
            dependencies: ["FDBVoiceCapture", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FDBSystemIntegrationsTests",
            dependencies: ["FDBSystemIntegrations", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureOnboardingTests",
            dependencies: ["FeatureOnboarding", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureHubTests",
            dependencies: ["FeatureHub", "FDBCore", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureChatTests",
            dependencies: ["FeatureChat", "FDBCore", "ToneIR", "ToneUI"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureApprovalsTests",
            dependencies: ["FeatureApprovals", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureSpacesTests",
            dependencies: ["FeatureSpaces", "FDBCore", "ToneIR", "ToneUI"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureKBTests",
            dependencies: ["FeatureKB", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureTablesTests",
            dependencies: ["FeatureTables", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureCalendarTests",
            dependencies: ["FeatureCalendar", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureOntologyTests",
            dependencies: ["FeatureOntology", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureBotsTests",
            dependencies: ["FeatureBots", "FDBCore", "ToneUI", "ToneIR"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureMemoryTests",
            dependencies: ["FeatureMemory", "FDBCore", "FDBNetworking"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FeatureSettingsTests",
            dependencies: ["FeatureSettings", "FDBCore"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "FDBAppShellTests",
            dependencies: ["FDBAppShell", "FDBCore", "FDBSecurity", "FDBNetworking", "FDBPersistence", "FDBSystemIntegrations", "FeatureOnboarding"],
            swiftSettings: swift6Settings
        ),
        .testTarget(
            name: "ToneSnapshotTests",
            dependencies: ["ToneUI", "ToneIR", "FDBCore"],
            exclude: ["__Snapshots__"],
            swiftSettings: swift6Settings
        ),
    ]
)

// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "KokoroReader",
    platforms: [.macOS(.v15)],
    dependencies: [
        .package(path: "../../../speech-swift/Packages/KokoroCoreML"),
    ],
    targets: [
        .executableTarget(
            name: "kokoro-reader",
            dependencies: [.product(name: "KokoroTTS", package: "KokoroCoreML")],
            path: "Sources"
        ),
    ]
)
